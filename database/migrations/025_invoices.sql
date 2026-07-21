-- Invoices (ใบแจ้งหนี้ / ใบกำกับภาษี · INVOICE / TAX INVOICE).
--
-- Mirrors the quotation money model exactly (023_financial_integrity +
-- 024_tiered_line_discounts): each line stores gross_amount and discount_amount
-- rounded once at two decimals, line_total is a generated column, and header
-- totals are enforced by a deferred constraint trigger. Reuses the shared
-- discount_chain_fraction / discount_steps_valid functions from migration 024.
--
-- Accounting rules embedded here:
--   * Sequential tax-invoice numbers are gapless: invoice_number is NULL while a
--     document is a draft and is issued (once) by issue_invoice_number when the
--     document is finalised, so an abandoned draft never burns a number.
--   * An issued invoice is immutable (the application blocks edits once issued).
--   * paid_amount tracks settlement from receipts; it is never part of the
--     line/total reconciliation and its updates do not fire the totals trigger.

-- Per-document-type number prefixes. Only quote_prefix existed before.
ALTER TABLE companies
  ADD COLUMN IF NOT EXISTS invoice_prefix varchar(10) NOT NULL DEFAULT 'INV',
  ADD COLUMN IF NOT EXISTS receipt_prefix varchar(10) NOT NULL DEFAULT 'RE';

DO $$ BEGIN
  CREATE TYPE invoice_status AS ENUM ('draft','issued','partially_paid','paid','void');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE TABLE IF NOT EXISTS invoices (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id),
  invoice_number varchar(50),
  issuer_company_id uuid NOT NULL REFERENCES issuer_companies(id),
  issuer_snapshot jsonb NOT NULL,
  customer_id uuid NOT NULL REFERENCES customers(id),
  customer_snapshot jsonb,
  source_quotation_id uuid REFERENCES quotations(id),
  invoice_date date NOT NULL,
  due_date date NOT NULL,
  status invoice_status NOT NULL DEFAULT 'draft',
  currency_code char(3) NOT NULL DEFAULT 'THB',
  subtotal numeric(18,2) NOT NULL DEFAULT 0 CHECK (subtotal >= 0),
  discount_total numeric(18,2) NOT NULL DEFAULT 0 CHECK (discount_total >= 0),
  shipping_rate_id uuid REFERENCES shipping_rates(id) ON DELETE SET NULL,
  shipping_snapshot jsonb,
  shipping_amount numeric(18,2) NOT NULL DEFAULT 0 CHECK (shipping_amount >= 0),
  tax_rate numeric(7,4) NOT NULL DEFAULT 7.0000 CHECK (tax_rate BETWEEN 0 AND 100),
  tax_total numeric(18,2) NOT NULL DEFAULT 0 CHECK (tax_total >= 0),
  grand_total numeric(18,2) NOT NULL DEFAULT 0 CHECK (grand_total >= 0),
  tax_inclusive boolean NOT NULL DEFAULT false,
  paid_amount numeric(18,2) NOT NULL DEFAULT 0 CHECK (paid_amount >= 0),
  credit_terms text,
  delivery_terms text,
  notes text,
  sales_person_name varchar(255),
  sales_person_title varchar(255),
  issued_at timestamptz,
  issued_by uuid REFERENCES users(id),
  voided_at timestamptz,
  voided_by uuid REFERENCES users(id),
  void_reason varchar(500),
  idempotency_key uuid,
  idempotency_request_hash varchar(64),
  version integer NOT NULL DEFAULT 1,
  created_by uuid REFERENCES users(id),
  updated_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT invoices_paid_not_above_grand CHECK (paid_amount <= grand_total)
);

CREATE UNIQUE INDEX IF NOT EXISTS invoices_company_number_unique
  ON invoices(company_id, invoice_number) WHERE invoice_number IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS invoices_company_idempotency_unique
  ON invoices(company_id, idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS invoices_company_date_idx ON invoices(company_id, invoice_date DESC);
CREATE INDEX IF NOT EXISTS invoices_customer_idx ON invoices(customer_id);
CREATE INDEX IF NOT EXISTS invoices_status_idx ON invoices(company_id, status);
CREATE INDEX IF NOT EXISTS invoices_source_quotation_idx ON invoices(source_quotation_id) WHERE source_quotation_id IS NOT NULL;

DROP TRIGGER IF EXISTS invoices_updated_at ON invoices;
CREATE TRIGGER invoices_updated_at BEFORE UPDATE ON invoices
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TABLE IF NOT EXISTS invoice_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  invoice_id uuid NOT NULL REFERENCES invoices(id) ON DELETE CASCADE,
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
  CONSTRAINT invoice_items_gross_amount_nonnegative CHECK (gross_amount >= 0),
  CONSTRAINT invoice_items_discount_amount_nonnegative CHECK (discount_amount >= 0),
  CONSTRAINT invoice_items_discount_not_above_gross CHECK (discount_amount <= gross_amount),
  CONSTRAINT invoice_items_discount_steps_check CHECK (discount_steps_valid(discount_steps)),
  UNIQUE (invoice_id, line_no)
);

CREATE INDEX IF NOT EXISTS invoice_items_invoice_idx ON invoice_items(invoice_id);

-- Same populator as quotation_items: fill the money components for any writer
-- that supplies only the legacy scalar discount; the application always supplies
-- gross_amount/discount_amount explicitly.
CREATE OR REPLACE FUNCTION populate_invoice_item_amounts()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.gross_amount IS NULL THEN
    NEW.gross_amount := round(NEW.quantity * NEW.unit_price, 2);
  END IF;
  IF coalesce(array_length(NEW.discount_steps, 1), 0) = 0
     AND coalesce(NEW.discount_percent, 0) <> 0 THEN
    NEW.discount_steps := ARRAY[NEW.discount_percent]::numeric(7,4)[];
  END IF;
  NEW.discount_percent := round(discount_chain_fraction(NEW.discount_steps) * 100, 4);
  IF NEW.discount_amount IS NULL THEN
    NEW.discount_amount := round(NEW.gross_amount * discount_chain_fraction(NEW.discount_steps), 2);
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS invoice_item_amounts_before_write ON invoice_items;
CREATE TRIGGER invoice_item_amounts_before_write
  BEFORE INSERT OR UPDATE OF quantity,unit_price,discount_percent,discount_steps,gross_amount,discount_amount
  ON invoice_items
  FOR EACH ROW EXECUTE FUNCTION populate_invoice_item_amounts();

-- Header footing check, identical policy to assert_quotation_totals.
CREATE OR REPLACE FUNCTION assert_invoice_totals(p_invoice_id uuid)
RETURNS void AS $$
DECLARE
  q record;
  item_count integer;
  expected_subtotal numeric(18,2);
  expected_discount numeric(18,2);
  amount numeric(18,2);
  expected_before_tax numeric(18,2);
  expected_tax numeric(18,2);
  expected_grand numeric(18,2);
BEGIN
  SELECT subtotal,discount_total,shipping_amount,tax_rate,tax_total,grand_total,tax_inclusive
  INTO q FROM invoices WHERE id = p_invoice_id;
  IF NOT FOUND THEN RETURN; END IF;

  SELECT count(*)::integer, coalesce(sum(gross_amount),0), coalesce(sum(discount_amount),0)
  INTO item_count, expected_subtotal, expected_discount
  FROM invoice_items WHERE invoice_id = p_invoice_id;

  IF item_count = 0 THEN
    RAISE EXCEPTION 'Invoice % must contain at least one item', p_invoice_id USING ERRCODE = '23514';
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

  IF q.subtotal <> expected_subtotal
     OR q.discount_total <> expected_discount
     OR q.tax_total <> expected_tax
     OR q.grand_total <> expected_grand THEN
    RAISE EXCEPTION 'Invoice % totals do not reconcile with its items', p_invoice_id USING ERRCODE = '23514';
  END IF;
END $$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION invoice_header_totals_constraint()
RETURNS trigger AS $$
BEGIN
  PERFORM assert_invoice_totals(CASE WHEN TG_OP = 'DELETE' THEN OLD.id ELSE NEW.id END);
  RETURN NULL;
END $$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION invoice_item_totals_constraint()
RETURNS trigger AS $$
BEGIN
  PERFORM assert_invoice_totals(CASE WHEN TG_OP = 'DELETE' THEN OLD.invoice_id ELSE NEW.invoice_id END);
  IF TG_OP = 'UPDATE' AND OLD.invoice_id <> NEW.invoice_id THEN
    PERFORM assert_invoice_totals(OLD.invoice_id);
  END IF;
  RETURN NULL;
END $$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS invoices_totals_match ON invoices;
CREATE CONSTRAINT TRIGGER invoices_totals_match
  AFTER UPDATE OF subtotal,discount_total,shipping_amount,tax_rate,tax_total,grand_total,tax_inclusive
  ON invoices
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION invoice_header_totals_constraint();

DROP TRIGGER IF EXISTS invoice_items_totals_match ON invoice_items;
CREATE CONSTRAINT TRIGGER invoice_items_totals_match
  AFTER INSERT OR UPDATE OR DELETE ON invoice_items
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION invoice_item_totals_constraint();

CREATE TABLE IF NOT EXISTS invoice_status_history (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  invoice_id uuid NOT NULL REFERENCES invoices(id) ON DELETE CASCADE,
  from_status invoice_status,
  to_status invoice_status NOT NULL,
  note text,
  changed_by uuid REFERENCES users(id),
  changed_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS invoice_status_history_invoice_idx
  ON invoice_status_history(invoice_id, changed_at DESC);

-- The only authority allowed to issue official invoice/tax-invoice numbers.
-- Same monthly Buddhist-year scheme and row-lock concurrency safety as
-- issue_quotation_number, keyed to document_type 'invoice' and invoice_prefix.
CREATE OR REPLACE FUNCTION issue_invoice_number(
  p_company_id uuid,
  p_document_date date
) RETURNS TABLE (
  document_number varchar,
  sequence_number integer,
  sequence_period varchar
) AS $$
DECLARE
  v_prefix varchar(10);
  v_buddhist_year integer;
  v_month varchar(2);
  v_period varchar(10);
  v_display_period varchar(4);
  v_number integer;
BEGIN
  SELECT invoice_prefix INTO v_prefix FROM companies WHERE id = p_company_id;
  IF v_prefix IS NULL THEN
    RAISE EXCEPTION 'Company % not found', p_company_id;
  END IF;

  v_buddhist_year := EXTRACT(YEAR FROM p_document_date)::integer + 543;
  v_month := lpad(EXTRACT(MONTH FROM p_document_date)::integer::text, 2, '0');
  v_period := v_buddhist_year::text || '-' || v_month;
  v_display_period := right(v_buddhist_year::text, 2) || v_month;

  INSERT INTO document_sequences(company_id, document_type, period, next_number)
  VALUES (p_company_id, 'invoice', v_period, 2)
  ON CONFLICT(company_id, document_type, period)
  DO UPDATE SET next_number = document_sequences.next_number + 1, updated_at = now()
  RETURNING next_number - 1 INTO v_number;

  RETURN QUERY SELECT
    (v_prefix || '-' || v_display_period || '-' || lpad(v_number::text, 4, '0'))::varchar,
    v_number, v_period;
END;
$$ LANGUAGE plpgsql;

COMMENT ON FUNCTION issue_invoice_number(uuid,date) IS
  'Atomically issues a company-wide monthly invoice/tax-invoice number.';
COMMENT ON COLUMN invoices.paid_amount IS
  'Settled amount accumulated from issued receipts; not part of totals footing.';
