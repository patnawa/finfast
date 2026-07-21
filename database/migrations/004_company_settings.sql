ALTER TABLE companies ADD COLUMN IF NOT EXISTS website varchar(255);
ALTER TABLE companies ADD COLUMN IF NOT EXISTS quotation_footer text;
ALTER TABLE companies ADD COLUMN IF NOT EXISTS version integer NOT NULL DEFAULT 1;

UPDATE companies
SET quotation_footer = COALESCE(quotation_footer, legal_name)
WHERE company_code = 'FINFAST';
