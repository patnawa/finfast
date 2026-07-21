-- Delivery notes (ใบส่งของ · DELIVERY NOTE / packing slip).
--
-- Records goods physically leaving the warehouse. This is the single point where
-- tracked stock is deducted (invoices do NOT move stock, avoiding double counting).
-- A delivery note can reference an invoice or stand alone; voiding one returns the
-- stock. Numbered per issuer like the tax documents.

ALTER TABLE issuer_companies
  ADD COLUMN IF NOT EXISTS delivery_note_prefix varchar(10) NOT NULL DEFAULT 'DL';

DO $$ BEGIN
  CREATE TYPE delivery_status AS ENUM ('issued','delivered','void');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE TABLE IF NOT EXISTS delivery_notes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id),
  delivery_number varchar(50) NOT NULL,
  issuer_company_id uuid NOT NULL REFERENCES issuer_companies(id),
  issuer_snapshot jsonb NOT NULL,
  customer_id uuid NOT NULL REFERENCES customers(id),
  customer_snapshot jsonb,
  invoice_id uuid REFERENCES invoices(id),
  invoice_snapshot jsonb,
  delivery_date date NOT NULL,
  status delivery_status NOT NULL DEFAULT 'issued',
  recipient_name varchar(255),
  vehicle_note varchar(255),
  note text,
  sales_person_name varchar(255),
  sales_person_title varchar(255),
  delivered_at timestamptz,
  voided_at timestamptz,
  voided_by uuid REFERENCES users(id),
  void_reason varchar(500),
  idempotency_key uuid,
  idempotency_request_hash varchar(64),
  version integer NOT NULL DEFAULT 1,
  created_by uuid REFERENCES users(id),
  updated_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS delivery_notes_company_number_unique ON delivery_notes(company_id, issuer_company_id, delivery_number);
CREATE UNIQUE INDEX IF NOT EXISTS delivery_notes_company_idempotency_unique ON delivery_notes(company_id, idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS delivery_notes_company_date_idx ON delivery_notes(company_id, delivery_date DESC);
CREATE INDEX IF NOT EXISTS delivery_notes_invoice_idx ON delivery_notes(invoice_id) WHERE invoice_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS delivery_notes_customer_idx ON delivery_notes(customer_id);

DROP TRIGGER IF EXISTS delivery_notes_updated_at ON delivery_notes;
CREATE TRIGGER delivery_notes_updated_at BEFORE UPDATE ON delivery_notes
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TABLE IF NOT EXISTS delivery_note_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  delivery_note_id uuid NOT NULL REFERENCES delivery_notes(id) ON DELETE CASCADE,
  line_no integer NOT NULL CHECK (line_no > 0),
  product_id uuid REFERENCES products(id),
  sku varchar(80),
  description varchar(1000) NOT NULL,
  quantity numeric(18,4) NOT NULL CHECK (quantity > 0),
  unit varchar(50) NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (delivery_note_id, line_no)
);
CREATE INDEX IF NOT EXISTS delivery_note_items_note_idx ON delivery_note_items(delivery_note_id);

CREATE TABLE IF NOT EXISTS delivery_status_history (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  delivery_note_id uuid NOT NULL REFERENCES delivery_notes(id) ON DELETE CASCADE,
  from_status delivery_status,
  to_status delivery_status NOT NULL,
  note text,
  changed_by uuid REFERENCES users(id),
  changed_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS delivery_status_history_note_idx ON delivery_status_history(delivery_note_id, changed_at DESC);

CREATE OR REPLACE FUNCTION issue_delivery_note_number(
  p_company_id uuid, p_issuer_company_id uuid, p_document_date date
) RETURNS TABLE (document_number varchar, sequence_number integer, sequence_period varchar) AS $$
  SELECT * FROM issue_issuer_document_number(p_company_id, p_issuer_company_id, 'delivery_note', 'delivery_note_prefix', p_document_date);
$$ LANGUAGE sql;
