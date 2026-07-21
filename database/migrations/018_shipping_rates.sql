CREATE TABLE IF NOT EXISTS shipping_rates (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  code varchar(40) NOT NULL,
  name varchar(255) NOT NULL,
  description text,
  amount numeric(18,2) NOT NULL CHECK (amount >= 0),
  active boolean NOT NULL DEFAULT true,
  version integer NOT NULL DEFAULT 1,
  created_by uuid REFERENCES users(id),
  updated_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(company_id, code)
);

CREATE INDEX IF NOT EXISTS shipping_rates_company_active_idx
  ON shipping_rates(company_id, active, name);

DROP TRIGGER IF EXISTS shipping_rates_updated_at ON shipping_rates;
CREATE TRIGGER shipping_rates_updated_at
  BEFORE UPDATE ON shipping_rates
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

ALTER TABLE quotations
  ADD COLUMN IF NOT EXISTS shipping_rate_id uuid REFERENCES shipping_rates(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS shipping_snapshot jsonb,
  ADD COLUMN IF NOT EXISTS shipping_amount numeric(18,2) NOT NULL DEFAULT 0 CHECK (shipping_amount >= 0);

