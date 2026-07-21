ALTER TABLE quotations
  ADD COLUMN IF NOT EXISTS approval_bypass boolean NOT NULL DEFAULT false;

COMMENT ON COLUMN quotations.approval_bypass IS
  'When true, the quotation creator chose to approve this individual document on submission without placing it in the approval queue.';
