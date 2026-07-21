-- Accounts payable: suppliers, supplier bills (input VAT / ภาษีซื้อ), and the
-- withholding-tax certificate (หนังสือรับรองการหักภาษี ณ ที่จ่าย · 50 ทวิ) that
-- WE issue as the payer. Together with the AR output VAT this yields net VAT
-- payable (ภาษีขาย − ภาษีซื้อ). Bills are header-level (base + VAT + total);
-- that is enough for the input-VAT report and WHT certificates.

CREATE TABLE IF NOT EXISTS suppliers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id),
  supplier_code varchar(40) NOT NULL,
  name varchar(255) NOT NULL,
  tax_id varchar(20),
  branch_name varchar(255),
  address text,
  phone varchar(50),
  email varchar(255),
  contact_name varchar(255),
  active boolean NOT NULL DEFAULT true,
  version integer NOT NULL DEFAULT 1,
  created_by uuid REFERENCES users(id),
  updated_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, supplier_code)
);
CREATE INDEX IF NOT EXISTS suppliers_company_name_idx ON suppliers(company_id, name);
DROP TRIGGER IF EXISTS suppliers_updated_at ON suppliers;
CREATE TRIGGER suppliers_updated_at BEFORE UPDATE ON suppliers FOR EACH ROW EXECUTE FUNCTION set_updated_at();

DO $$ BEGIN
  CREATE TYPE ap_bill_status AS ENUM ('unpaid','partially_paid','paid','void');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE TABLE IF NOT EXISTS supplier_bills (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id),
  supplier_id uuid NOT NULL REFERENCES suppliers(id),
  supplier_snapshot jsonb NOT NULL,
  bill_number varchar(80) NOT NULL,          -- the supplier's own tax-invoice number
  bill_date date NOT NULL,
  due_date date,
  description varchar(1000),
  subtotal numeric(18,2) NOT NULL CHECK (subtotal >= 0),
  tax_rate numeric(7,4) NOT NULL DEFAULT 7.0000 CHECK (tax_rate BETWEEN 0 AND 100),
  tax_total numeric(18,2) NOT NULL CHECK (tax_total >= 0),
  grand_total numeric(18,2) NOT NULL CHECK (grand_total >= 0),
  paid_amount numeric(18,2) NOT NULL DEFAULT 0 CHECK (paid_amount >= 0),
  status ap_bill_status NOT NULL DEFAULT 'unpaid',
  note text,
  version integer NOT NULL DEFAULT 1,
  created_by uuid REFERENCES users(id),
  updated_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT supplier_bills_paid_not_above_grand CHECK (paid_amount <= grand_total),
  UNIQUE (company_id, supplier_id, bill_number)
);
CREATE INDEX IF NOT EXISTS supplier_bills_company_date_idx ON supplier_bills(company_id, bill_date DESC);
CREATE INDEX IF NOT EXISTS supplier_bills_supplier_idx ON supplier_bills(supplier_id);
DROP TRIGGER IF EXISTS supplier_bills_updated_at ON supplier_bills;
CREATE TRIGGER supplier_bills_updated_at BEFORE UPDATE ON supplier_bills FOR EACH ROW EXECUTE FUNCTION set_updated_at();

DO $$ BEGIN
  CREATE TYPE wht_status AS ENUM ('issued','void');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE TABLE IF NOT EXISTS wht_certificates (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id),
  supplier_id uuid NOT NULL REFERENCES suppliers(id),
  supplier_snapshot jsonb NOT NULL,
  bill_id uuid REFERENCES supplier_bills(id),
  cert_number varchar(50) NOT NULL,
  cert_date date NOT NULL,
  tax_form varchar(10) NOT NULL CHECK (tax_form IN ('pnd3','pnd53')),  -- individuals vs companies
  income_type varchar(255) NOT NULL,
  base_amount numeric(18,2) NOT NULL CHECK (base_amount >= 0),
  wht_rate numeric(7,4) NOT NULL CHECK (wht_rate BETWEEN 0 AND 100),
  wht_amount numeric(18,2) NOT NULL CHECK (wht_amount >= 0),
  status wht_status NOT NULL DEFAULT 'issued',
  note text,
  voided_at timestamptz,
  voided_by uuid REFERENCES users(id),
  void_reason varchar(500),
  version integer NOT NULL DEFAULT 1,
  created_by uuid REFERENCES users(id),
  updated_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT wht_amount_matches CHECK (wht_amount = round(base_amount * wht_rate / 100, 2)),
  UNIQUE (company_id, cert_number)
);
CREATE INDEX IF NOT EXISTS wht_certificates_company_date_idx ON wht_certificates(company_id, cert_date DESC);
CREATE INDEX IF NOT EXISTS wht_certificates_supplier_idx ON wht_certificates(supplier_id);
DROP TRIGGER IF EXISTS wht_certificates_updated_at ON wht_certificates;
CREATE TRIGGER wht_certificates_updated_at BEFORE UPDATE ON wht_certificates FOR EACH ROW EXECUTE FUNCTION set_updated_at();
