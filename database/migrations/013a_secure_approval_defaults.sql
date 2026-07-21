-- 012 was briefly deployed with a permissive default for existing managers.
-- Reset manager authority so every approval limit must be explicitly granted by an administrator.
UPDATE users
SET can_approve_quotations=false, quotation_approval_limit=NULL, version=version+1
WHERE role='manager' AND deleted_at IS NULL;
