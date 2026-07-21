-- Purchase orders → goods receipt. Receiving a PO adds stock for tracked items
-- and records a supplier bill (input VAT), closing the loop from the low-stock
-- report through procurement to AP. Auto-reorder drafts a PO from low stock.
DO $$ BEGIN
  CREATE TYPE po_status AS ENUM ('draft','ordered','received','cancelled');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE TABLE IF NOT EXISTS purchase_orders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id),
  po_number varchar(50) NOT NULL,
  supplier_id uuid NOT NULL REFERENCES suppliers(id),
  supplier_snapshot jsonb NOT NULL,
  order_date date NOT NULL,
  expected_date date,
  status po_status NOT NULL DEFAULT 'ordered',
  subtotal numeric(18,2) NOT NULL DEFAULT 0 CHECK (subtotal >= 0),
  tax_rate numeric(7,4) NOT NULL DEFAULT 7.0000 CHECK (tax_rate BETWEEN 0 AND 100),
  tax_total numeric(18,2) NOT NULL DEFAULT 0 CHECK (tax_total >= 0),
  grand_total numeric(18,2) NOT NULL DEFAULT 0 CHECK (grand_total >= 0),
  note text,
  received_at timestamptz,
  bill_id uuid REFERENCES supplier_bills(id),
  version integer NOT NULL DEFAULT 1,
  created_by uuid REFERENCES users(id),
  updated_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, po_number)
);
CREATE INDEX IF NOT EXISTS purchase_orders_company_date_idx ON purchase_orders(company_id, order_date DESC);
CREATE INDEX IF NOT EXISTS purchase_orders_supplier_idx ON purchase_orders(supplier_id);
DROP TRIGGER IF EXISTS purchase_orders_updated_at ON purchase_orders;
CREATE TRIGGER purchase_orders_updated_at BEFORE UPDATE ON purchase_orders FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TABLE IF NOT EXISTS po_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  po_id uuid NOT NULL REFERENCES purchase_orders(id) ON DELETE CASCADE,
  line_no integer NOT NULL CHECK (line_no > 0),
  product_id uuid REFERENCES products(id),
  sku varchar(80),
  description varchar(1000) NOT NULL,
  quantity numeric(18,4) NOT NULL CHECK (quantity > 0),
  unit varchar(50) NOT NULL,
  unit_cost numeric(18,4) NOT NULL DEFAULT 0 CHECK (unit_cost >= 0),
  line_total numeric(18,2) GENERATED ALWAYS AS (round(quantity * unit_cost, 2)) STORED,
  UNIQUE (po_id, line_no)
);
CREATE INDEX IF NOT EXISTS po_items_po_idx ON po_items(po_id);
