-- Customer-specific (contract) pricing, and a shareable quotation-accept link.
-- A contract price becomes the customer's effective catalog price, so quoting it
-- needs no price-override right. The accept link lets a buyer confirm a quote
-- online; staff then convert it to an invoice.
CREATE TABLE IF NOT EXISTS customer_prices (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id),
  customer_id uuid NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
  product_id uuid NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  price numeric(18,4) NOT NULL CHECK (price >= 0),
  created_by uuid REFERENCES users(id),
  updated_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, customer_id, product_id)
);
CREATE INDEX IF NOT EXISTS customer_prices_customer_idx ON customer_prices(company_id, customer_id);
DROP TRIGGER IF EXISTS customer_prices_updated_at ON customer_prices;
CREATE TRIGGER customer_prices_updated_at BEFORE UPDATE ON customer_prices FOR EACH ROW EXECUTE FUNCTION set_updated_at();

ALTER TABLE quotations
  ADD COLUMN IF NOT EXISTS accept_token uuid,
  ADD COLUMN IF NOT EXISTS accepted_at timestamptz,
  ADD COLUMN IF NOT EXISTS accepted_via varchar(20);
CREATE UNIQUE INDEX IF NOT EXISTS quotations_accept_token_uidx ON quotations(accept_token) WHERE accept_token IS NOT NULL;
