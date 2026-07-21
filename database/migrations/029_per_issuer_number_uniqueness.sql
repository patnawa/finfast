-- Tax-document numbers are unique PER ISSUING LEGAL ENTITY, not per tenant.
-- Migration 027 gives each issuer its own running counter; two issuers sharing a
-- prefix therefore both legitimately produce e.g. INV-6807-0001. Scope the unique
-- indexes to (company, issuer, number) so those coexist, while still forbidding a
-- single issuer from reusing a number.
DROP INDEX IF EXISTS invoices_company_number_unique;
CREATE UNIQUE INDEX invoices_company_number_unique
  ON invoices(company_id, issuer_company_id, invoice_number) WHERE invoice_number IS NOT NULL;

DROP INDEX IF EXISTS receipts_company_number_unique;
CREATE UNIQUE INDEX receipts_company_number_unique
  ON receipts(company_id, issuer_company_id, receipt_number);

DROP INDEX IF EXISTS credit_debit_notes_company_number_unique;
CREATE UNIQUE INDEX credit_debit_notes_company_number_unique
  ON credit_debit_notes(company_id, issuer_company_id, note_number);
