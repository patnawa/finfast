ALTER TABLE quotations ADD COLUMN IF NOT EXISTS sales_person_title varchar(255);

UPDATE quotations
SET sales_person_title = 'ฝ่ายขาย'
WHERE sales_person_title IS NULL AND sales_person_name IS NOT NULL;

COMMENT ON COLUMN quotations.sales_person_name IS
  'Display name snapshot of the authenticated user who created the quotation.';
COMMENT ON COLUMN quotations.sales_person_title IS
  'Job title or role snapshot of the authenticated user who created the quotation.';
