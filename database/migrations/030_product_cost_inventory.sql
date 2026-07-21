-- Product cost, gross-margin visibility, and basic inventory.
--
-- `cost` powers margin analytics and a below-cost quoting guardrail (enforced in
-- the app, same right as an off-catalog price override). Inventory is opt-in per
-- product via `track_stock`; stock_on_hand is the running balance and every
-- change is journalled in stock_movements (append-only) with the balance it
-- produced, so the ledger always reconciles with the product row.

ALTER TABLE products
  ADD COLUMN IF NOT EXISTS cost numeric(18,4),
  ADD COLUMN IF NOT EXISTS track_stock boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS stock_on_hand numeric(18,4) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS reorder_point numeric(18,4) NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS stock_movements (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id),
  product_id uuid NOT NULL REFERENCES products(id),
  movement_type varchar(20) NOT NULL CHECK (movement_type IN ('receive','issue','adjust')),
  quantity numeric(18,4) NOT NULL,          -- signed: positive adds, negative removes
  balance_after numeric(18,4) NOT NULL,
  reason varchar(500),
  reference_type varchar(40),
  reference_id uuid,
  created_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS stock_movements_product_idx ON stock_movements(company_id, product_id, created_at DESC);
CREATE INDEX IF NOT EXISTS stock_movements_reference_idx ON stock_movements(reference_type, reference_id);

COMMENT ON COLUMN products.cost IS 'Latest unit cost, used for margin analytics and the below-cost quoting guardrail.';
COMMENT ON COLUMN products.track_stock IS 'When true, stock_on_hand is maintained and delivery notes deduct from it.';
