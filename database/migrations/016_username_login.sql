-- Authentication moves from email to a dedicated username. Email is kept only for
-- historical reference and is no longer required or used for login.
ALTER TABLE users ADD COLUMN IF NOT EXISTS username varchar(50);

-- Backfill username from the email local-part (text before "@"), lowercased.
UPDATE users SET username = lower(split_part(email, '@', 1))
  WHERE username IS NULL AND email IS NOT NULL AND email <> '';

-- Any row without a derivable username gets a stable fallback from its id.
UPDATE users SET username = 'user_' || left(replace(id::text, '-', ''), 8)
  WHERE username IS NULL OR username = '';

-- Ensure case-insensitive uniqueness within a company by suffixing duplicates.
WITH ranked AS (
  SELECT id, row_number() OVER (
    PARTITION BY company_id, lower(username) ORDER BY created_at, id
  ) AS rn
  FROM users
)
UPDATE users u SET username = u.username || (r.rn - 1)::text
  FROM ranked r WHERE u.id = r.id AND r.rn > 1;

ALTER TABLE users ALTER COLUMN username SET NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS users_company_username_active_unique
  ON users(company_id, lower(username))
  WHERE deleted_at IS NULL;

-- Email is now optional; login and user management no longer depend on it.
ALTER TABLE users ALTER COLUMN email DROP NOT NULL;

COMMENT ON COLUMN users.username IS 'Login identifier, unique per company (case-insensitive). Replaces email for authentication.';
