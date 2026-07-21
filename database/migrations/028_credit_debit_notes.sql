-- Credit notes (ใบลดหนี้ · CREDIT NOTE, ม.86/10) and debit notes
-- (ใบเพิ่มหนี้ · DEBIT NOTE, ม.86/9).
--
-- When an already-issued tax invoice must be corrected (returns, price cuts,
-- extra charges), the Revenue Code forbids editing or silently voiding it; the
-- seller issues a credit or debit note that references the original tax invoice,
-- states the reason, the original value and the corrected difference, and
-- carries its own sequential number. The note adjusts output VAT and the
-- customer's outstanding balance.
--
-- Model mirrors invoices: line items with the shared money engine and the same
-- deferred constraint-trigger footing. Notes are issued immediately (a
-- correction is not a draft), so note_number is assigned on creation.

DO $$ BEGIN
  CREATE TYPE note_status AS ENUM ('issued','void');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- Adjustments accumulated onto the invoice from its notes. Effective amount owed
-- = grand_total + debit_note_total - credit_note_total - paid_amount.
ALTER TABLE invoices
  ADD COLUMN IF NOT EXISTS credit_note_total numeric(18,2) NOT NULL DEFAULT 0 CHECK (credit_note_total >= 0),
  ADD COLUMN IF NOT EXISTS debit_note_total numeric(18,2) NOT NULL DEFAULT 0 CHECK (debit_note_total >= 0);

CREATE TABLE IF NOT EXISTS credit_debit_notes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id),
  note_number varchar(50) NOT NULL,
  note_type varchar(10) NOT NULL CHECK (note_type IN ('credit','debit')),
  issuer_company_id uuid NOT NULL REFERENCES issuer_companies(id),
  issuer_snapshot jsonb NOT NULL,
  customer_id uuid NOT NULL REFERENCES customers(id),
  customer_snapshot jsonb,
  invoice_id uuid NOT NULL REFERENCES invoices(id),
  invoice_snapshot jsonb NOT NULL,
  note_date date NOT NULL,
  reason varchar(500) NOT NULL,
  status note_status NOT NULL DEFAULT 'issued',
  currency_code char(3) NOT NULL DEFAULT 'THB',
  subtotal numeric(18,2) NOT NULL DEFAULT 0 CHECK (subtotal >= 0),
  discount_total numeric(18,2) NOT NULL DEFAULT 0 CHECK (discount_total >= 0),
  shipping_amount numeric(18,2) NOT NULL DEFAULT 0 CHECK (shipping_amount >= 0),
  tax_rate numeric(7,4) NOT NULL DEFAULT 7.0000 CHECK (tax_rate BETWEEN 0 AND 100),
  tax_total numeric(18,2) NOT NULL DEFAULT 0 CHECK (tax_total >= 0),
  grand_total numeric(18,2) NOT NULL DEFAULT 0 CHECK (grand_total >= 0),
  tax_inclusive boolean NOT NULL DEFAULT false,
  sales_person_name varchar(255),
  sales_person_title varchar(255),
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

CREATE UNIQUE INDEX IF NOT EXISTS credit_debit_notes_company_number_unique ON credit_debit_notes(company_id, note_number);
CREATE UNIQUE INDEX IF NOT EXISTS credit_debit_notes_company_idempotency_unique ON credit_debit_notes(company_id, idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS credit_debit_notes_company_date_idx ON credit_debit_notes(company_id, note_date DESC);
CREATE INDEX IF NOT EXISTS credit_debit_notes_invoice_idx ON credit_debit_notes(invoice_id);
CREATE INDEX IF NOT EXISTS credit_debit_notes_customer_idx ON credit_debit_notes(customer_id);

DROP TRIGGER IF EXISTS credit_debit_notes_updated_at ON credit_debit_notes;
CREATE TRIGGER credit_debit_notes_updated_at BEFORE UPDATE ON credit_debit_notes
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TABLE IF NOT EXISTS note_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  note_id uuid NOT NULL REFERENCES credit_debit_notes(id) ON DELETE CASCADE,
  line_no integer NOT NULL CHECK (line_no > 0),
  product_id uuid REFERENCES products(id),
  sku varchar(80),
  description varchar(1000) NOT NULL,
  quantity numeric(18,4) NOT NULL CHECK (quantity > 0),
  unit varchar(50) NOT NULL,
  unit_price numeric(18,4) NOT NULL CHECK (unit_price >= 0),
  discount_percent numeric(7,4) NOT NULL DEFAULT 0 CHECK (discount_percent BETWEEN 0 AND 100),
  discount_steps numeric(7,4)[] NOT NULL DEFAULT '{}',
  gross_amount numeric(18,2),
  discount_amount numeric(18,2),
  line_total numeric(18,2) GENERATED ALWAYS AS (round(gross_amount - discount_amount, 2)) STORED,
  tax_code varchar(30),
  product_version integer,
  price_override_reason varchar(500),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT note_items_gross_amount_nonnegative CHECK (gross_amount >= 0),
  CONSTRAINT note_items_discount_amount_nonnegative CHECK (discount_amount >= 0),
  CONSTRAINT note_items_discount_not_above_gross CHECK (discount_amount <= gross_amount),
  CONSTRAINT note_items_discount_steps_check CHECK (discount_steps_valid(discount_steps)),
  UNIQUE (note_id, line_no)
);

CREATE INDEX IF NOT EXISTS note_items_note_idx ON note_items(note_id);

CREATE OR REPLACE FUNCTION populate_note_item_amounts()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.gross_amount IS NULL THEN NEW.gross_amount := round(NEW.quantity * NEW.unit_price, 2); END IF;
  IF coalesce(array_length(NEW.discount_steps, 1), 0) = 0 AND coalesce(NEW.discount_percent, 0) <> 0 THEN
    NEW.discount_steps := ARRAY[NEW.discount_percent]::numeric(7,4)[];
  END IF;
  NEW.discount_percent := round(discount_chain_fraction(NEW.discount_steps) * 100, 4);
  IF NEW.discount_amount IS NULL THEN
    NEW.discount_amount := round(NEW.gross_amount * discount_chain_fraction(NEW.discount_steps), 2);
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS note_item_amounts_before_write ON note_items;
CREATE TRIGGER note_item_amounts_before_write
  BEFORE INSERT OR UPDATE OF quantity,unit_price,discount_percent,discount_steps,gross_amount,discount_amount
  ON note_items FOR EACH ROW EXECUTE FUNCTION populate_note_item_amounts();

CREATE OR REPLACE FUNCTION assert_note_totals(p_note_id uuid)
RETURNS void AS $$
DECLARE
  q record; item_count integer;
  expected_subtotal numeric(18,2); expected_discount numeric(18,2); amount numeric(18,2);
  expected_before_tax numeric(18,2); expected_tax numeric(18,2); expected_grand numeric(18,2);
BEGIN
  SELECT subtotal,discount_total,shipping_amount,tax_rate,tax_total,grand_total,tax_inclusive
  INTO q FROM credit_debit_notes WHERE id = p_note_id;
  IF NOT FOUND THEN RETURN; END IF;

  SELECT count(*)::integer, coalesce(sum(gross_amount),0), coalesce(sum(discount_amount),0)
  INTO item_count, expected_subtotal, expected_discount
  FROM note_items WHERE note_id = p_note_id;

  IF item_count = 0 THEN
    RAISE EXCEPTION 'Note % must contain at least one item', p_note_id USING ERRCODE = '23514';
  END IF;

  amount := round(expected_subtotal - expected_discount + q.shipping_amount, 2);
  IF q.tax_inclusive THEN
    expected_before_tax := round(amount / (1 + q.tax_rate / 100), 2);
    expected_tax := round(amount - expected_before_tax, 2);
    expected_grand := amount;
  ELSE
    expected_before_tax := amount;
    expected_tax := round(expected_before_tax * q.tax_rate / 100, 2);
    expected_grand := round(expected_before_tax + expected_tax, 2);
  END IF;

  IF q.subtotal <> expected_subtotal OR q.discount_total <> expected_discount
     OR q.tax_total <> expected_tax OR q.grand_total <> expected_grand THEN
    RAISE EXCEPTION 'Note % totals do not reconcile with its items', p_note_id USING ERRCODE = '23514';
  END IF;
END $$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION note_header_totals_constraint()
RETURNS trigger AS $$
BEGIN
  PERFORM assert_note_totals(CASE WHEN TG_OP = 'DELETE' THEN OLD.id ELSE NEW.id END);
  RETURN NULL;
END $$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION note_item_totals_constraint()
RETURNS trigger AS $$
BEGIN
  PERFORM assert_note_totals(CASE WHEN TG_OP = 'DELETE' THEN OLD.note_id ELSE NEW.note_id END);
  IF TG_OP = 'UPDATE' AND OLD.note_id <> NEW.note_id THEN
    PERFORM assert_note_totals(OLD.note_id);
  END IF;
  RETURN NULL;
END $$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS notes_totals_match ON credit_debit_notes;
CREATE CONSTRAINT TRIGGER notes_totals_match
  AFTER UPDATE OF subtotal,discount_total,shipping_amount,tax_rate,tax_total,grand_total,tax_inclusive
  ON credit_debit_notes DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION note_header_totals_constraint();

DROP TRIGGER IF EXISTS note_items_totals_match ON note_items;
CREATE CONSTRAINT TRIGGER note_items_totals_match
  AFTER INSERT OR UPDATE OR DELETE ON note_items DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION note_item_totals_constraint();

CREATE TABLE IF NOT EXISTS note_status_history (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  note_id uuid NOT NULL REFERENCES credit_debit_notes(id) ON DELETE CASCADE,
  from_status note_status,
  to_status note_status NOT NULL,
  note text,
  changed_by uuid REFERENCES users(id),
  changed_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS note_status_history_note_idx ON note_status_history(note_id, changed_at DESC);
