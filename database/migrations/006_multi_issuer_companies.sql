CREATE TABLE IF NOT EXISTS issuer_companies (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  company_code varchar(30) NOT NULL,
  legal_name varchar(255) NOT NULL,
  branch_name varchar(255),
  tax_id varchar(20),
  address text,
  phone varchar(50),
  email varchar(255),
  website varchar(255),
  logo_data text,
  quotation_footer text,
  currency_code char(3) NOT NULL DEFAULT 'THB',
  default_tax_rate numeric(7,4) NOT NULL DEFAULT 7.0000 CHECK (default_tax_rate BETWEEN 0 AND 100),
  is_default boolean NOT NULL DEFAULT false,
  active boolean NOT NULL DEFAULT true,
  version integer NOT NULL DEFAULT 1,
  created_by uuid REFERENCES users(id),
  updated_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_company_id, company_code)
);

CREATE UNIQUE INDEX IF NOT EXISTS issuer_companies_one_default
  ON issuer_companies(tenant_company_id) WHERE is_default = true AND active = true;
CREATE INDEX IF NOT EXISTS issuer_companies_tenant_active
  ON issuer_companies(tenant_company_id, active, legal_name);

DROP TRIGGER IF EXISTS issuer_companies_updated_at ON issuer_companies;
CREATE TRIGGER issuer_companies_updated_at
  BEFORE UPDATE ON issuer_companies
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

INSERT INTO issuer_companies (
  tenant_company_id, company_code, legal_name, tax_id, address, phone, email,
  website, quotation_footer, currency_code, default_tax_rate, is_default
)
SELECT
  id, company_code, legal_name, tax_id, address, phone, email, website,
  quotation_footer, currency_code, default_tax_rate, true
FROM companies
ON CONFLICT (tenant_company_id, company_code) DO NOTHING;

ALTER TABLE quotations ADD COLUMN IF NOT EXISTS issuer_company_id uuid REFERENCES issuer_companies(id);
ALTER TABLE quotations ADD COLUMN IF NOT EXISTS issuer_snapshot jsonb;

UPDATE quotations q
SET
  issuer_company_id = i.id,
  issuer_snapshot = jsonb_build_object(
    'id', i.id,
    'code', i.company_code,
    'legalName', i.legal_name,
    'branchName', i.branch_name,
    'taxId', i.tax_id,
    'address', i.address,
    'phone', i.phone,
    'email', i.email,
    'website', i.website,
    'logoData', i.logo_data,
    'quotationFooter', i.quotation_footer,
    'currencyCode', i.currency_code,
    'defaultTaxRate', i.default_tax_rate
  )
FROM issuer_companies i
WHERE q.company_id = i.tenant_company_id
  AND i.is_default = true
  AND q.issuer_company_id IS NULL;

ALTER TABLE quotations ALTER COLUMN issuer_company_id SET NOT NULL;
ALTER TABLE quotations ALTER COLUMN issuer_snapshot SET NOT NULL;

COMMENT ON TABLE issuer_companies IS
  'Legal entities and document brands selectable as quotation issuers within one tenant.';
COMMENT ON COLUMN quotations.issuer_snapshot IS
  'Immutable issuer details captured when the quotation is created.';
