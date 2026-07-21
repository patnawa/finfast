ALTER TABLE customers ADD COLUMN IF NOT EXISTS archived_at timestamptz;
ALTER TABLE customers ADD COLUMN IF NOT EXISTS archived_by uuid REFERENCES users(id);
ALTER TABLE customers ADD COLUMN IF NOT EXISTS archive_reason varchar(500);

ALTER TABLE quotations ADD COLUMN IF NOT EXISTS customer_snapshot jsonb;

UPDATE quotations q
SET customer_snapshot = jsonb_build_object(
  'id', c.id,
  'code', c.customer_code,
  'sapCardCode', c.sap_card_code,
  'name', c.name,
  'taxId', c.tax_id,
  'phone', c.phone,
  'email', c.email,
  'contact', c.contact_name,
  'address', c.address,
  'paymentTermsDays', c.payment_terms_days
)
FROM customers c
WHERE q.customer_id = c.id AND q.customer_snapshot IS NULL;

CREATE INDEX IF NOT EXISTS customers_company_active_name_idx
  ON customers(company_id, active, lower(name));

COMMENT ON COLUMN quotations.customer_snapshot IS
  'Immutable customer details captured when the quotation is created.';
COMMENT ON COLUMN customers.archived_at IS
  'Soft-delete timestamp. Archived customers remain available to historical documents.';
