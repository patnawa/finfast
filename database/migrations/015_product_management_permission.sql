-- Catalog is shared master data. Admin and manager may manage products by role.
-- This per-user grant lets a trusted salesperson add catalog products as well,
-- mirroring how can_approve_quotations delegates approval authority.
ALTER TABLE users ADD COLUMN IF NOT EXISTS can_manage_products boolean NOT NULL DEFAULT false;

COMMENT ON COLUMN users.can_manage_products IS
  'Grants a sales user the right to add products to the shared catalog. Admin and manager may always manage products by role; this flag is only consulted for the sales role.';
