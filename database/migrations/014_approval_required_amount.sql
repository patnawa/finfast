ALTER TABLE approval_settings
  ADD COLUMN IF NOT EXISTS approval_required_from numeric(18,2) NOT NULL DEFAULT 0;

ALTER TABLE approval_settings DROP CONSTRAINT IF EXISTS approval_settings_required_from_check;
ALTER TABLE approval_settings ADD CONSTRAINT approval_settings_required_from_check
  CHECK (approval_required_from >= 0);

COMMENT ON COLUMN approval_settings.approval_required_from IS
  'Quotation grand total at or above which approval is required. Lower totals are approved automatically on submission.';
