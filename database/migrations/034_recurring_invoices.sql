-- Recurring invoice templates (contract / subscription billing).
-- A template holds the customer, issuer and line items plus a cadence and the
-- next run date. Generating produces a normal invoice DRAFT (so someone still
-- reviews and issues it) and advances next_run_date. A scheduler can call the
-- run-due endpoint; nothing here issues tax numbers automatically.

DO $$ BEGIN
  CREATE TYPE recurrence_interval AS ENUM ('monthly','quarterly','yearly');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE TABLE IF NOT EXISTS recurring_invoice_templates (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id),
  name varchar(255) NOT NULL,
  issuer_company_id uuid NOT NULL REFERENCES issuer_companies(id),
  customer_id uuid NOT NULL REFERENCES customers(id),
  lines jsonb NOT NULL,
  tax_rate numeric(7,4) NOT NULL DEFAULT 7.0000 CHECK (tax_rate BETWEEN 0 AND 100),
  tax_inclusive boolean NOT NULL DEFAULT false,
  due_days integer NOT NULL DEFAULT 30 CHECK (due_days >= 0),
  interval recurrence_interval NOT NULL DEFAULT 'monthly',
  next_run_date date NOT NULL,
  active boolean NOT NULL DEFAULT true,
  last_generated_at timestamptz,
  generated_count integer NOT NULL DEFAULT 0,
  version integer NOT NULL DEFAULT 1,
  created_by uuid REFERENCES users(id),
  updated_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS recurring_templates_due_idx ON recurring_invoice_templates(company_id, next_run_date) WHERE active = true;
DROP TRIGGER IF EXISTS recurring_templates_updated_at ON recurring_invoice_templates;
CREATE TRIGGER recurring_templates_updated_at BEFORE UPDATE ON recurring_invoice_templates FOR EACH ROW EXECUTE FUNCTION set_updated_at();
