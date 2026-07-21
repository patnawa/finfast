-- Customer credit control: a credit limit and a manual hold. When a customer is
-- on hold, or a new invoice would push their open receivables past the limit,
-- invoice creation is blocked (admin/manager can override the limit case).
ALTER TABLE customers
  ADD COLUMN IF NOT EXISTS credit_limit numeric(18,2),   -- NULL = unlimited
  ADD COLUMN IF NOT EXISTS credit_hold boolean NOT NULL DEFAULT false;
COMMENT ON COLUMN customers.credit_limit IS 'Max open receivables allowed; NULL = unlimited.';
COMMENT ON COLUMN customers.credit_hold IS 'Manual block on new invoices for this customer.';
