ALTER TABLE quotations ADD COLUMN IF NOT EXISTS base_quote_number varchar(50);
ALTER TABLE quotations ADD COLUMN IF NOT EXISTS revision_no integer NOT NULL DEFAULT 0;
ALTER TABLE quotations ADD COLUMN IF NOT EXISTS revised_from_id uuid REFERENCES quotations(id);

UPDATE quotations SET base_quote_number=quote_number WHERE base_quote_number IS NULL;
ALTER TABLE quotations ALTER COLUMN base_quote_number SET NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS quotations_company_base_revision_uidx ON quotations(company_id,base_quote_number,revision_no);
