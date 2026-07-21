-- Customer self-service portal: a customer signs in with their customer code +
-- a PIN (set by staff) to view their own invoices/statement, get the PromptPay
-- QR, and submit a payment claim (they paid — here's the reference/slip). Staff
-- approve a claim, which creates the receipt. No bank API needed.

ALTER TABLE customers
  ADD COLUMN IF NOT EXISTS portal_enabled boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS portal_pin_hash text,
  ADD COLUMN IF NOT EXISTS portal_pin_salt text;

CREATE TABLE IF NOT EXISTS portal_sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id uuid NOT NULL REFERENCES customers(id),
  company_id uuid NOT NULL REFERENCES companies(id),
  token_hash text NOT NULL,
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS portal_sessions_token_idx ON portal_sessions(token_hash);

DO $$ BEGIN
  CREATE TYPE payment_claim_status AS ENUM ('pending','approved','rejected');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE TABLE IF NOT EXISTS payment_claims (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id),
  customer_id uuid NOT NULL REFERENCES customers(id),
  invoice_id uuid NOT NULL REFERENCES invoices(id),
  amount numeric(18,2) NOT NULL CHECK (amount > 0),
  claim_date date NOT NULL,
  reference varchar(255),
  slip_note text,
  status payment_claim_status NOT NULL DEFAULT 'pending',
  receipt_id uuid REFERENCES receipts(id),
  reviewed_by uuid REFERENCES users(id),
  reviewed_at timestamptz,
  review_note varchar(500),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS payment_claims_company_status_idx ON payment_claims(company_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS payment_claims_invoice_idx ON payment_claims(invoice_id);
