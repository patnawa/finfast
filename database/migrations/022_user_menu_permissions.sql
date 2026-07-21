ALTER TABLE users
  ADD COLUMN IF NOT EXISTS menu_permissions text[];

COMMENT ON COLUMN users.menu_permissions IS
  'Optional Admin-managed subset of sidebar menu ids allowed for this user. NULL uses the defaults for the user role; Admin always receives every menu.';
