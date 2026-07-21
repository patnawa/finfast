ALTER TABLE users
  ADD COLUMN IF NOT EXISTS can_bypass_quotation_approval boolean NOT NULL DEFAULT false;

COMMENT ON COLUMN users.can_bypass_quotation_approval IS
  'Admin-managed permission allowing a user who can create quotations to bypass the approval queue for an individual quotation.';
