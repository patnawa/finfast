ALTER TABLE users ADD COLUMN IF NOT EXISTS can_approve_quotations boolean NOT NULL DEFAULT false;
ALTER TABLE users ADD COLUMN IF NOT EXISTS quotation_approval_limit numeric(18,2);
ALTER TABLE users DROP CONSTRAINT IF EXISTS users_quotation_approval_limit_check;
ALTER TABLE users ADD CONSTRAINT users_quotation_approval_limit_check CHECK (quotation_approval_limit IS NULL OR quotation_approval_limit >= 0);

UPDATE users SET can_approve_quotations=true,quotation_approval_limit=NULL
WHERE role='admin' AND deleted_at IS NULL;

CREATE TABLE IF NOT EXISTS approval_settings (
  company_id uuid PRIMARY KEY REFERENCES companies(id) ON DELETE CASCADE,
  enabled boolean NOT NULL DEFAULT true,
  allow_self_approval boolean NOT NULL DEFAULT false,
  require_rejection_note boolean NOT NULL DEFAULT true,
  version integer NOT NULL DEFAULT 1,
  updated_by uuid REFERENCES users(id),
  updated_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO approval_settings(company_id) SELECT id FROM companies ON CONFLICT(company_id) DO NOTHING;

ALTER TABLE quotations ADD COLUMN IF NOT EXISTS submitted_at timestamptz;
ALTER TABLE quotations ADD COLUMN IF NOT EXISTS submitted_by uuid REFERENCES users(id);
ALTER TABLE quotations ADD COLUMN IF NOT EXISTS approved_at timestamptz;
ALTER TABLE quotations ADD COLUMN IF NOT EXISTS approved_by uuid REFERENCES users(id);

CREATE TABLE IF NOT EXISTS quotation_approval_decisions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  quotation_id uuid NOT NULL REFERENCES quotations(id) ON DELETE CASCADE,
  decision varchar(20) NOT NULL CHECK (decision IN ('approved','rejected')),
  quotation_total numeric(18,2) NOT NULL CHECK (quotation_total >= 0),
  approver_limit numeric(18,2),
  note text,
  decided_by uuid NOT NULL REFERENCES users(id),
  decided_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS quotation_approval_pending_idx ON quotations(company_id,submitted_at DESC) WHERE status='pending_approval';
CREATE INDEX IF NOT EXISTS quotation_approval_decisions_quote_idx ON quotation_approval_decisions(quotation_id,decided_at DESC);
COMMENT ON COLUMN users.quotation_approval_limit IS 'Maximum quotation grand total this user may approve. NULL means unlimited and is restricted to administrators.';
COMMENT ON TABLE quotation_approval_decisions IS 'Immutable maker-checker trail capturing quotation total and approver limit at decision time.';
