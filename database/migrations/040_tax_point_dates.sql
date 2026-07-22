-- Tax point (จุดความรับผิดในการเสียภาษีมูลค่าเพิ่ม).
--
-- The document's issue date and its VAT tax point are not always the same month.
-- For services the tax point in Thai law is the receipt of payment; for goods it
-- is delivery/issue. The VAT sales report (ภ.พ.30) must be footed on the tax
-- point, not merely the print date, or the return lands in the wrong period.
--
-- We add an explicit tax_date to invoices and credit/debit notes. It defaults to
-- the document date (the safe majority case: goods sold and invoiced on the same
-- day) via a BEFORE trigger, so every existing writer keeps working unchanged and
-- historical rows are backfilled to their document date.

ALTER TABLE invoices ADD COLUMN IF NOT EXISTS tax_date date;
UPDATE invoices SET tax_date = invoice_date WHERE tax_date IS NULL;
ALTER TABLE invoices ALTER COLUMN tax_date SET NOT NULL;
CREATE INDEX IF NOT EXISTS invoices_company_tax_date_idx ON invoices(company_id, tax_date);

CREATE OR REPLACE FUNCTION default_invoice_tax_date()
RETURNS trigger AS $$
BEGIN
  IF NEW.tax_date IS NULL THEN NEW.tax_date := NEW.invoice_date; END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS invoices_tax_date_default ON invoices;
CREATE TRIGGER invoices_tax_date_default
  BEFORE INSERT OR UPDATE OF invoice_date, tax_date ON invoices
  FOR EACH ROW EXECUTE FUNCTION default_invoice_tax_date();

ALTER TABLE credit_debit_notes ADD COLUMN IF NOT EXISTS tax_date date;
UPDATE credit_debit_notes SET tax_date = note_date WHERE tax_date IS NULL;
ALTER TABLE credit_debit_notes ALTER COLUMN tax_date SET NOT NULL;
CREATE INDEX IF NOT EXISTS credit_debit_notes_company_tax_date_idx ON credit_debit_notes(company_id, tax_date);

CREATE OR REPLACE FUNCTION default_note_tax_date()
RETURNS trigger AS $$
BEGIN
  IF NEW.tax_date IS NULL THEN NEW.tax_date := NEW.note_date; END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS notes_tax_date_default ON credit_debit_notes;
CREATE TRIGGER notes_tax_date_default
  BEFORE INSERT OR UPDATE OF note_date, tax_date ON credit_debit_notes
  FOR EACH ROW EXECUTE FUNCTION default_note_tax_date();

COMMENT ON COLUMN invoices.tax_date IS
  'VAT tax point (จุดความรับผิด). Drives the ภ.พ.30 output-VAT period; defaults to invoice_date.';
COMMENT ON COLUMN credit_debit_notes.tax_date IS
  'VAT tax point for the note; drives its ภ.พ.30 period. Defaults to note_date.';
