-- Fiscal period lock / period close (ปิดงวดบัญชี).
--
-- After a monthly VAT return (ภ.พ.30) or withholding return (ภ.ง.ด.) is filed,
-- the underlying tax documents for that month must stop changing, or the filed
-- figures no longer reconcile to the database. A closed period rejects:
--   * creating a tax document dated inside it,
--   * altering the taxable content of, or voiding, a document dated inside it,
--   * moving a document's date into it.
--
-- Settlement flows are deliberately NOT blocked: recording a July receipt against
-- a June invoice updates only paid_amount/status (columns absent from the guard's
-- UPDATE OF list), so cash can still be collected against a closed period. The
-- correct way to change a closed sale is a credit/debit note in an open period.

CREATE TABLE IF NOT EXISTS accounting_periods (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id),
  period_year integer NOT NULL CHECK (period_year BETWEEN 2000 AND 3000),
  period_month integer NOT NULL CHECK (period_month BETWEEN 1 AND 12),
  status varchar(10) NOT NULL DEFAULT 'closed' CHECK (status IN ('open','closed')),
  note varchar(500),
  closed_at timestamptz NOT NULL DEFAULT now(),
  closed_by uuid REFERENCES users(id),
  reopened_at timestamptz,
  reopened_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, period_year, period_month)
);

DROP TRIGGER IF EXISTS accounting_periods_updated_at ON accounting_periods;
CREATE TRIGGER accounting_periods_updated_at BEFORE UPDATE ON accounting_periods
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- True when the calendar month containing p_date is closed for this company.
CREATE OR REPLACE FUNCTION is_accounting_period_locked(p_company_id uuid, p_date date)
RETURNS boolean AS $$
  SELECT EXISTS (
    SELECT 1 FROM accounting_periods
    WHERE company_id = p_company_id
      AND period_year = EXTRACT(YEAR FROM p_date)::integer
      AND period_month = EXTRACT(MONTH FROM p_date)::integer
      AND status = 'closed'
  );
$$ LANGUAGE sql STABLE;

-- Shared guard. The document's business date column name is passed as the
-- trigger argument (TG_ARGV[0]) and read via to_jsonb(row)->>col, which resolves
-- dynamically regardless of the table's row type — a plain CASE over NEW.<col>
-- would fail to plan because PL/pgSQL type-checks every branch against the
-- concrete row type. company_id exists on all guarded tables and is read
-- directly. Both OLD and NEW dates are checked on UPDATE so a document can be
-- neither altered while in a closed period nor moved into one.
CREATE OR REPLACE FUNCTION guard_accounting_period()
RETURNS trigger AS $$
DECLARE
  v_col text := TG_ARGV[0];
  v_locked_date date;
  v_candidate date;
BEGIN
  IF TG_OP <> 'INSERT' THEN
    v_candidate := (to_jsonb(OLD) ->> v_col)::date;
    IF is_accounting_period_locked(OLD.company_id, v_candidate) THEN
      v_locked_date := v_candidate;
    END IF;
  END IF;

  IF TG_OP <> 'DELETE' AND v_locked_date IS NULL THEN
    v_candidate := (to_jsonb(NEW) ->> v_col)::date;
    IF is_accounting_period_locked(NEW.company_id, v_candidate) THEN
      v_locked_date := v_candidate;
    END IF;
  END IF;

  IF v_locked_date IS NOT NULL THEN
    RAISE EXCEPTION 'งวดบัญชี % ถูกปิดแล้ว ไม่สามารถสร้าง แก้ไข หรือยกเลิกเอกสารลงวันที่ % ได้',
      to_char(v_locked_date, 'YYYY-MM'), v_locked_date
      USING ERRCODE = 'P0010';
  END IF;

  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END;
$$ LANGUAGE plpgsql;

-- Attach to every tax document. The UPDATE guard watches only the taxable
-- columns plus the void sentinel, leaving settlement (paid_amount/status)
-- untouched so payments against closed periods still post.
DROP TRIGGER IF EXISTS invoices_period_guard_ins ON invoices;
CREATE TRIGGER invoices_period_guard_ins BEFORE INSERT OR DELETE ON invoices
  FOR EACH ROW EXECUTE FUNCTION guard_accounting_period('invoice_date');
DROP TRIGGER IF EXISTS invoices_period_guard_upd ON invoices;
CREATE TRIGGER invoices_period_guard_upd
  BEFORE UPDATE OF invoice_date, tax_date, subtotal, discount_total, shipping_amount,
    tax_rate, tax_total, grand_total, tax_inclusive, voided_at ON invoices
  FOR EACH ROW EXECUTE FUNCTION guard_accounting_period('invoice_date');

DROP TRIGGER IF EXISTS receipts_period_guard_ins ON receipts;
CREATE TRIGGER receipts_period_guard_ins BEFORE INSERT OR DELETE ON receipts
  FOR EACH ROW EXECUTE FUNCTION guard_accounting_period('receipt_date');
DROP TRIGGER IF EXISTS receipts_period_guard_upd ON receipts;
CREATE TRIGGER receipts_period_guard_upd
  BEFORE UPDATE OF receipt_date, applied_amount, withholding_tax_amount, net_amount, voided_at ON receipts
  FOR EACH ROW EXECUTE FUNCTION guard_accounting_period('receipt_date');

DROP TRIGGER IF EXISTS notes_period_guard_ins ON credit_debit_notes;
CREATE TRIGGER notes_period_guard_ins BEFORE INSERT OR DELETE ON credit_debit_notes
  FOR EACH ROW EXECUTE FUNCTION guard_accounting_period('note_date');
DROP TRIGGER IF EXISTS notes_period_guard_upd ON credit_debit_notes;
CREATE TRIGGER notes_period_guard_upd
  BEFORE UPDATE OF note_date, tax_date, subtotal, discount_total, shipping_amount,
    tax_rate, tax_total, grand_total, tax_inclusive, voided_at ON credit_debit_notes
  FOR EACH ROW EXECUTE FUNCTION guard_accounting_period('note_date');

DROP TRIGGER IF EXISTS wht_period_guard_ins ON wht_certificates;
CREATE TRIGGER wht_period_guard_ins BEFORE INSERT OR DELETE ON wht_certificates
  FOR EACH ROW EXECUTE FUNCTION guard_accounting_period('cert_date');
DROP TRIGGER IF EXISTS wht_period_guard_upd ON wht_certificates;
CREATE TRIGGER wht_period_guard_upd
  BEFORE UPDATE OF cert_date, base_amount, wht_rate, wht_amount, voided_at ON wht_certificates
  FOR EACH ROW EXECUTE FUNCTION guard_accounting_period('cert_date');

DROP TRIGGER IF EXISTS supplier_bills_period_guard_ins ON supplier_bills;
CREATE TRIGGER supplier_bills_period_guard_ins BEFORE INSERT OR DELETE ON supplier_bills
  FOR EACH ROW EXECUTE FUNCTION guard_accounting_period('bill_date');
DROP TRIGGER IF EXISTS supplier_bills_period_guard_upd ON supplier_bills;
CREATE TRIGGER supplier_bills_period_guard_upd
  BEFORE UPDATE OF bill_date, subtotal, tax_rate, tax_total, grand_total ON supplier_bills
  FOR EACH ROW EXECUTE FUNCTION guard_accounting_period('bill_date');

COMMENT ON TABLE accounting_periods IS
  'Per-company monthly close. A closed row freezes the taxable content of every document dated in that month.';
