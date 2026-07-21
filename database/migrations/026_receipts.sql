-- Receipts (ใบเสร็จรับเงิน · RECEIPT).
--
-- A receipt records a payment settled against an issued invoice. For a goods
-- sale the invoice is the tax invoice (ใบกำกับภาษี); the receipt acknowledges
-- money received and references that tax-invoice number, so VAT is never issued
-- twice. Withholding tax (ภาษีหัก ณ ที่จ่าย) is supported for service billing:
--
--   net_amount (cash received) = applied_amount (settled vs invoice) - withholding_tax_amount
--
-- The full applied_amount reduces the invoice balance (the withheld portion is
-- remitted to the Revenue Department on the payer's behalf and still settles the
-- debt). Issuing a receipt raises invoices.paid_amount and moves the invoice to
-- 'partially_paid' or 'paid'; voiding it reverses both.

DO $$ BEGIN
  CREATE TYPE receipt_status AS ENUM ('issued','void');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE TABLE IF NOT EXISTS receipts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id),
  receipt_number varchar(50) NOT NULL,
  issuer_company_id uuid NOT NULL REFERENCES issuer_companies(id),
  issuer_snapshot jsonb NOT NULL,
  customer_id uuid NOT NULL REFERENCES customers(id),
  customer_snapshot jsonb,
  invoice_id uuid NOT NULL REFERENCES invoices(id),
  invoice_snapshot jsonb NOT NULL,
  receipt_date date NOT NULL,
  status receipt_status NOT NULL DEFAULT 'issued',
  currency_code char(3) NOT NULL DEFAULT 'THB',
  payment_method varchar(30) NOT NULL DEFAULT 'cash'
    CHECK (payment_method IN ('cash','transfer','cheque','credit_card','other')),
  payment_reference varchar(255),
  applied_amount numeric(18,2) NOT NULL CHECK (applied_amount > 0),
  withholding_tax_rate numeric(7,4) NOT NULL DEFAULT 0 CHECK (withholding_tax_rate BETWEEN 0 AND 100),
  withholding_tax_amount numeric(18,2) NOT NULL DEFAULT 0 CHECK (withholding_tax_amount >= 0),
  net_amount numeric(18,2) NOT NULL CHECK (net_amount >= 0),
  note text,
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
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT receipts_withholding_not_above_applied CHECK (withholding_tax_amount <= applied_amount),
  CONSTRAINT receipts_net_reconciles CHECK (net_amount = applied_amount - withholding_tax_amount)
);

CREATE UNIQUE INDEX IF NOT EXISTS receipts_company_number_unique
  ON receipts(company_id, receipt_number);
CREATE UNIQUE INDEX IF NOT EXISTS receipts_company_idempotency_unique
  ON receipts(company_id, idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS receipts_company_date_idx ON receipts(company_id, receipt_date DESC);
CREATE INDEX IF NOT EXISTS receipts_invoice_idx ON receipts(invoice_id);
CREATE INDEX IF NOT EXISTS receipts_customer_idx ON receipts(customer_id);

DROP TRIGGER IF EXISTS receipts_updated_at ON receipts;
CREATE TRIGGER receipts_updated_at BEFORE UPDATE ON receipts
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TABLE IF NOT EXISTS receipt_status_history (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  receipt_id uuid NOT NULL REFERENCES receipts(id) ON DELETE CASCADE,
  from_status receipt_status,
  to_status receipt_status NOT NULL,
  note text,
  changed_by uuid REFERENCES users(id),
  changed_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS receipt_status_history_receipt_idx
  ON receipt_status_history(receipt_id, changed_at DESC);

-- The only authority allowed to issue official receipt numbers. Same monthly
-- Buddhist-year scheme and row-lock concurrency safety as the other issuers,
-- keyed to document_type 'receipt' and companies.receipt_prefix.
CREATE OR REPLACE FUNCTION issue_receipt_number(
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
  SELECT receipt_prefix INTO v_prefix FROM companies WHERE id = p_company_id;
  IF v_prefix IS NULL THEN
    RAISE EXCEPTION 'Company % not found', p_company_id;
  END IF;

  v_buddhist_year := EXTRACT(YEAR FROM p_document_date)::integer + 543;
  v_month := lpad(EXTRACT(MONTH FROM p_document_date)::integer::text, 2, '0');
  v_period := v_buddhist_year::text || '-' || v_month;
  v_display_period := right(v_buddhist_year::text, 2) || v_month;

  INSERT INTO document_sequences(company_id, document_type, period, next_number)
  VALUES (p_company_id, 'receipt', v_period, 2)
  ON CONFLICT(company_id, document_type, period)
  DO UPDATE SET next_number = document_sequences.next_number + 1, updated_at = now()
  RETURNING next_number - 1 INTO v_number;

  RETURN QUERY SELECT
    (v_prefix || '-' || v_display_period || '-' || lpad(v_number::text, 4, '0'))::varchar,
    v_number, v_period;
END;
$$ LANGUAGE plpgsql;

COMMENT ON FUNCTION issue_receipt_number(uuid,date) IS
  'Atomically issues a company-wide monthly receipt number.';
COMMENT ON COLUMN receipts.applied_amount IS
  'Portion of the invoice grand total settled by this receipt (incl. any withheld tax).';
COMMENT ON COLUMN receipts.net_amount IS
  'Cash actually received: applied_amount minus withholding_tax_amount.';
