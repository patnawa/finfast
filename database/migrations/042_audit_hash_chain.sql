-- Tamper-evident audit trail (append-only hash chain).
--
-- audit_logs already records who did what. This makes it provably unaltered:
-- every row carries row_hash = md5(prev_hash || canonical payload), so each entry
-- commits to the entire history before it. Any edit, deletion, or reordering
-- breaks the chain from that point and is detectable by verify_audit_chain().
--
-- md5 is used (not sha256) because the test engine loads the schema without the
-- pgcrypto extension; the tamper-evidence comes from the append-only chain, and
-- the digest can be upgraded where pgcrypto is guaranteed. UPDATE is always
-- rejected; DELETE is rejected unless the retention job opts in for that
-- transaction (SET LOCAL finfast.allow_audit_purge='on'), which only prunes the
-- oldest rows and leaves the surviving chain internally consistent.

ALTER TABLE audit_logs
  ADD COLUMN IF NOT EXISTS prev_hash char(32),
  ADD COLUMN IF NOT EXISTS row_hash char(32);

-- Canonical fingerprint shared by the writer trigger and the verifier so both
-- agree byte-for-byte. created_at is rendered in UTC to be timezone-stable.
CREATE OR REPLACE FUNCTION audit_row_fingerprint(
  p_prev char(32), p_id bigint, p_company uuid, p_user uuid,
  p_action varchar, p_entity_type varchar, p_entity_id uuid,
  p_before jsonb, p_after jsonb, p_created timestamptz
) RETURNS char(32) AS $$
  SELECT md5(
    coalesce(p_prev, repeat('0', 32)) || '|' ||
    p_id::text || '|' ||
    coalesce(p_company::text, '') || '|' ||
    coalesce(p_user::text, '') || '|' ||
    coalesce(p_action, '') || '|' ||
    coalesce(p_entity_type, '') || '|' ||
    coalesce(p_entity_id::text, '') || '|' ||
    coalesce(p_before::text, '') || '|' ||
    coalesce(p_after::text, '') || '|' ||
    to_char(p_created AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US')
  );
$$ LANGUAGE sql IMMUTABLE;

CREATE OR REPLACE FUNCTION audit_logs_chain()
RETURNS trigger AS $$
DECLARE
  v_prev char(32);
BEGIN
  -- Serialize per company so the "latest row" read below cannot race two writers
  -- into a fork. Released at transaction end.
  PERFORM pg_advisory_xact_lock(hashtext('finfast_audit_chain'), hashtext(NEW.company_id::text));
  SELECT row_hash INTO v_prev FROM audit_logs
    WHERE company_id = NEW.company_id ORDER BY id DESC LIMIT 1;
  NEW.prev_hash := coalesce(v_prev, repeat('0', 32));
  NEW.row_hash := audit_row_fingerprint(
    NEW.prev_hash, NEW.id, NEW.company_id, NEW.user_id,
    NEW.action, NEW.entity_type, NEW.entity_id,
    NEW.before_data, NEW.after_data, NEW.created_at);
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS audit_logs_chain_write ON audit_logs;
CREATE TRIGGER audit_logs_chain_write BEFORE INSERT ON audit_logs
  FOR EACH ROW EXECUTE FUNCTION audit_logs_chain();

-- Backfill existing rows into a valid chain BEFORE the immutability guards are
-- installed (they would otherwise reject these UPDATEs). Ordered by id within
-- each company. The BEFORE INSERT trigger above only affects new writes.
DO $$
DECLARE
  r record;
  v_prev char(32);
  v_company uuid := NULL;
BEGIN
  FOR r IN SELECT * FROM audit_logs ORDER BY company_id, id LOOP
    IF v_company IS DISTINCT FROM r.company_id THEN
      v_company := r.company_id;
      v_prev := repeat('0', 32);
    END IF;
    UPDATE audit_logs SET
      prev_hash = v_prev,
      row_hash = audit_row_fingerprint(v_prev, r.id, r.company_id, r.user_id,
        r.action, r.entity_type, r.entity_id, r.before_data, r.after_data, r.created_at)
    WHERE id = r.id;
    v_prev := audit_row_fingerprint(v_prev, r.id, r.company_id, r.user_id,
      r.action, r.entity_type, r.entity_id, r.before_data, r.after_data, r.created_at);
  END LOOP;
END $$;

CREATE OR REPLACE FUNCTION audit_logs_no_update()
RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'audit_logs rows are immutable and cannot be updated'
    USING ERRCODE = '42501';
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS audit_logs_block_update ON audit_logs;
CREATE TRIGGER audit_logs_block_update BEFORE UPDATE ON audit_logs
  FOR EACH ROW EXECUTE FUNCTION audit_logs_no_update();

CREATE OR REPLACE FUNCTION audit_logs_guard_delete()
RETURNS trigger AS $$
BEGIN
  IF coalesce(current_setting('finfast.allow_audit_purge', true), '') <> 'on' THEN
    RAISE EXCEPTION 'audit_logs rows cannot be deleted outside the retention purge'
      USING ERRCODE = '42501';
  END IF;
  RETURN OLD;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS audit_logs_block_delete ON audit_logs;
CREATE TRIGGER audit_logs_block_delete BEFORE DELETE ON audit_logs
  FOR EACH ROW EXECUTE FUNCTION audit_logs_guard_delete();

-- Walk each company's history and report the first row whose stored prev_hash or
-- row_hash disagrees with a clean recomputation. The earliest surviving row per
-- company is exempt from the prev_hash check (its predecessor may have been
-- pruned by retention). An empty result means the chain is intact.
CREATE OR REPLACE FUNCTION verify_audit_chain(p_company_id uuid)
RETURNS TABLE (broken_id bigint, reason text) AS $$
  WITH ordered AS (
    SELECT id, company_id, user_id, action, entity_type, entity_id,
           before_data, after_data, created_at, prev_hash, row_hash,
           lag(row_hash) OVER (PARTITION BY company_id ORDER BY id) AS prior_row_hash
    FROM audit_logs
    WHERE company_id = p_company_id
  )
  SELECT id,
         CASE
           WHEN prior_row_hash IS NOT NULL AND prev_hash <> prior_row_hash THEN 'prev_hash mismatch'
           ELSE 'row_hash mismatch'
         END
  FROM ordered
  WHERE (prior_row_hash IS NOT NULL AND prev_hash <> prior_row_hash)
     OR row_hash <> audit_row_fingerprint(prev_hash, id, company_id, user_id,
          action, entity_type, entity_id, before_data, after_data, created_at)
  ORDER BY id;
$$ LANGUAGE sql STABLE;

COMMENT ON COLUMN audit_logs.row_hash IS
  'md5(prev_hash || canonical payload). Chains every entry to the full prior history for tamper-evidence.';
