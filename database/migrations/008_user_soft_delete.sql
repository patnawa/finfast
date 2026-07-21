ALTER TABLE users ADD COLUMN IF NOT EXISTS deleted_at timestamptz;

ALTER TABLE users DROP CONSTRAINT IF EXISTS users_company_id_email_key;

CREATE UNIQUE INDEX IF NOT EXISTS users_company_email_active_unique
  ON users(company_id, email)
  WHERE deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS users_company_not_deleted_idx
  ON users(company_id, display_name)
  WHERE deleted_at IS NULL;

COMMENT ON COLUMN users.deleted_at IS
  'Soft-delete timestamp. Historical quotation and audit references remain intact.';
