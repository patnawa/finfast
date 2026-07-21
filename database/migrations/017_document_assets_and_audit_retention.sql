CREATE TABLE IF NOT EXISTS document_assets (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  kind varchar(50) NOT NULL CHECK (kind IN ('issuer_logo')),
  content_type varchar(100) NOT NULL,
  content_hash char(64) NOT NULL,
  data text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(company_id, kind, content_hash)
);

CREATE INDEX IF NOT EXISTS idx_document_assets_company_kind
  ON document_assets(company_id, kind);

ALTER TABLE issuer_companies
  ADD COLUMN IF NOT EXISTS logo_asset_id uuid REFERENCES document_assets(id) ON DELETE SET NULL;

-- Backfill legacy logos once, then let every quotation snapshot reference the
-- immutable asset. md5 is used only to deduplicate legacy rows during migration;
-- new uploads use SHA-256 in the application.
INSERT INTO document_assets(company_id,kind,content_type,content_hash,data)
SELECT tenant_company_id,'issuer_logo',
  COALESCE(substring(logo_data FROM '^data:([^;]+);'), 'image/png'),
  md5(logo_data) || md5('spp:' || logo_data),logo_data
FROM issuer_companies
WHERE logo_data IS NOT NULL AND logo_data <> ''
ON CONFLICT(company_id,kind,content_hash) DO NOTHING;

UPDATE issuer_companies i
SET logo_asset_id=a.id
FROM document_assets a
WHERE i.tenant_company_id=a.company_id
  AND a.kind='issuer_logo'
  AND a.content_hash=md5(i.logo_data) || md5('spp:' || i.logo_data)
  AND i.logo_data IS NOT NULL;

INSERT INTO document_assets(company_id,kind,content_type,content_hash,data)
SELECT DISTINCT company_id,'issuer_logo',
  COALESCE(substring(issuer_snapshot->>'logoData' FROM '^data:([^;]+);'), 'image/png'),
  md5(issuer_snapshot->>'logoData') || md5('spp:' || (issuer_snapshot->>'logoData')),
  issuer_snapshot->>'logoData'
FROM quotations
WHERE COALESCE(issuer_snapshot->>'logoData','') <> ''
ON CONFLICT(company_id,kind,content_hash) DO NOTHING;

UPDATE quotations q
SET issuer_snapshot=(q.issuer_snapshot - 'logoData') || jsonb_build_object('logoAssetId',a.id)
FROM document_assets a
WHERE q.company_id=a.company_id
  AND a.kind='issuer_logo'
  AND a.content_hash=md5(q.issuer_snapshot->>'logoData') || md5('spp:' || (q.issuer_snapshot->>'logoData'))
  AND COALESCE(q.issuer_snapshot->>'logoData','') <> '';

-- Remove historical copies from audit payloads. The audit event and all
-- business fields remain intact; only binary/base64 logo material is discarded.
UPDATE audit_logs
SET before_data=((before_data - 'logo_data' - 'logoData' - 'resolved_logo_data') #- '{issuer_snapshot,logoData}')
WHERE before_data IS NOT NULL;

UPDATE audit_logs
SET after_data=((after_data - 'logo_data' - 'logoData' - 'resolved_logo_data') #- '{issuer_snapshot,logoData}')
WHERE after_data IS NOT NULL;

UPDATE issuer_companies SET logo_data=NULL WHERE logo_asset_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_audit_logs_created_at ON audit_logs(created_at);
