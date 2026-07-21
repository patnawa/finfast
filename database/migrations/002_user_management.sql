ALTER TABLE users ADD COLUMN IF NOT EXISTS job_title varchar(120);
ALTER TABLE users ADD COLUMN IF NOT EXISTS phone varchar(50);
ALTER TABLE users ADD COLUMN IF NOT EXISTS sap_employee_id integer;
ALTER TABLE users ADD COLUMN IF NOT EXISTS last_login_at timestamptz;
ALTER TABLE users ADD COLUMN IF NOT EXISTS version integer NOT NULL DEFAULT 1;

CREATE UNIQUE INDEX IF NOT EXISTS users_company_sap_employee_unique
  ON users(company_id, sap_employee_id) WHERE sap_employee_id IS NOT NULL;

UPDATE users SET role='admin' WHERE email='sales@finfast.local' AND display_name='ฝ่ายขาย';
