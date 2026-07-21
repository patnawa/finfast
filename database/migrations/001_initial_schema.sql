CREATE EXTENSION IF NOT EXISTS pgcrypto;

DO $$ BEGIN
  CREATE TYPE quotation_status AS ENUM ('draft', 'sent', 'approved', 'rejected', 'expired', 'cancelled');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE TYPE sync_status AS ENUM ('not_queued', 'pending', 'processing', 'synced', 'failed');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE TYPE outbox_status AS ENUM ('pending', 'processing', 'completed', 'failed', 'dead_letter');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE TABLE IF NOT EXISTS companies (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_code varchar(30) NOT NULL UNIQUE,
  legal_name varchar(255) NOT NULL,
  tax_id varchar(20),
  address text,
  phone varchar(50),
  email varchar(255),
  currency_code char(3) NOT NULL DEFAULT 'THB',
  default_tax_rate numeric(7,4) NOT NULL DEFAULT 7.0000 CHECK (default_tax_rate BETWEEN 0 AND 100),
  quote_prefix varchar(10) NOT NULL DEFAULT 'QT',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id),
  email varchar(255) NOT NULL,
  display_name varchar(255) NOT NULL,
  role varchar(30) NOT NULL DEFAULT 'sales' CHECK (role IN ('admin', 'manager', 'sales', 'viewer', 'integration')),
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, email)
);

CREATE TABLE IF NOT EXISTS customers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id),
  customer_code varchar(40) NOT NULL,
  sap_card_code varchar(50),
  name varchar(255) NOT NULL,
  branch_name varchar(255),
  tax_id varchar(20),
  phone varchar(50),
  email varchar(255),
  contact_name varchar(255),
  address text,
  subdistrict varchar(120),
  district varchar(120),
  province varchar(120),
  postal_code varchar(10),
  payment_terms_days integer NOT NULL DEFAULT 0 CHECK (payment_terms_days >= 0),
  currency_code char(3) NOT NULL DEFAULT 'THB',
  source varchar(30) NOT NULL DEFAULT 'quotation_app',
  active boolean NOT NULL DEFAULT true,
  sap_sync_status sync_status NOT NULL DEFAULT 'not_queued',
  sap_last_synced_at timestamptz,
  version integer NOT NULL DEFAULT 1,
  created_by uuid REFERENCES users(id),
  updated_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, customer_code),
  UNIQUE (company_id, sap_card_code)
);

CREATE UNIQUE INDEX IF NOT EXISTS customers_company_tax_id_unique
  ON customers(company_id, tax_id) WHERE tax_id IS NOT NULL AND tax_id <> '';
CREATE INDEX IF NOT EXISTS customers_company_name_idx ON customers(company_id, lower(name));

CREATE TABLE IF NOT EXISTS products (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id),
  sku varchar(80) NOT NULL,
  sap_item_code varchar(50),
  name varchar(500) NOT NULL,
  family varchar(255),
  category varchar(255),
  size varchar(80),
  pn varchar(80),
  thickness varchar(80),
  unit varchar(50) NOT NULL,
  price numeric(18,4) NOT NULL CHECK (price >= 0),
  currency_code char(3) NOT NULL DEFAULT 'THB',
  source_document varchar(255),
  source_page integer,
  image_path varchar(500),
  active boolean NOT NULL DEFAULT true,
  sap_sync_status sync_status NOT NULL DEFAULT 'not_queued',
  sap_last_synced_at timestamptz,
  version integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, sku),
  UNIQUE (company_id, sap_item_code)
);

CREATE INDEX IF NOT EXISTS products_company_search_idx ON products(company_id, lower(name));
CREATE INDEX IF NOT EXISTS products_company_family_idx ON products(company_id, family, category);

CREATE TABLE IF NOT EXISTS document_sequences (
  company_id uuid NOT NULL REFERENCES companies(id),
  document_type varchar(30) NOT NULL,
  period varchar(10) NOT NULL,
  next_number integer NOT NULL DEFAULT 1 CHECK (next_number > 0),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, document_type, period)
);

CREATE TABLE IF NOT EXISTS quotations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id),
  quote_number varchar(50) NOT NULL,
  customer_id uuid NOT NULL REFERENCES customers(id),
  quote_date date NOT NULL,
  valid_until date NOT NULL,
  status quotation_status NOT NULL DEFAULT 'draft',
  currency_code char(3) NOT NULL DEFAULT 'THB',
  subtotal numeric(18,2) NOT NULL DEFAULT 0 CHECK (subtotal >= 0),
  discount_total numeric(18,2) NOT NULL DEFAULT 0 CHECK (discount_total >= 0),
  tax_rate numeric(7,4) NOT NULL DEFAULT 7.0000 CHECK (tax_rate BETWEEN 0 AND 100),
  tax_total numeric(18,2) NOT NULL DEFAULT 0 CHECK (tax_total >= 0),
  grand_total numeric(18,2) NOT NULL DEFAULT 0 CHECK (grand_total >= 0),
  credit_terms text,
  delivery_terms text,
  notes text,
  sales_person_name varchar(255),
  sap_doc_entry integer,
  sap_doc_num integer,
  sap_sync_status sync_status NOT NULL DEFAULT 'not_queued',
  sap_last_synced_at timestamptz,
  sap_error text,
  version integer NOT NULL DEFAULT 1,
  created_by uuid REFERENCES users(id),
  updated_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, quote_number),
  UNIQUE (company_id, sap_doc_entry)
);

CREATE INDEX IF NOT EXISTS quotations_company_date_idx ON quotations(company_id, quote_date DESC);
CREATE INDEX IF NOT EXISTS quotations_customer_idx ON quotations(customer_id, created_at DESC);
CREATE INDEX IF NOT EXISTS quotations_sync_idx ON quotations(sap_sync_status) WHERE sap_sync_status IN ('pending', 'failed');

CREATE TABLE IF NOT EXISTS quotation_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  quotation_id uuid NOT NULL REFERENCES quotations(id) ON DELETE CASCADE,
  line_no integer NOT NULL CHECK (line_no > 0),
  product_id uuid REFERENCES products(id),
  sku varchar(80),
  description varchar(1000) NOT NULL,
  quantity numeric(18,4) NOT NULL CHECK (quantity > 0),
  unit varchar(50) NOT NULL,
  unit_price numeric(18,4) NOT NULL CHECK (unit_price >= 0),
  discount_percent numeric(7,4) NOT NULL DEFAULT 0 CHECK (discount_percent BETWEEN 0 AND 100),
  line_total numeric(18,2) GENERATED ALWAYS AS (round(quantity * unit_price * (1 - discount_percent / 100), 2)) STORED,
  tax_code varchar(30),
  sap_line_num integer,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (quotation_id, line_no)
);

CREATE TABLE IF NOT EXISTS quotation_status_history (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  quotation_id uuid NOT NULL REFERENCES quotations(id) ON DELETE CASCADE,
  from_status quotation_status,
  to_status quotation_status NOT NULL,
  note text,
  changed_by uuid REFERENCES users(id),
  changed_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS integration_outbox (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id),
  aggregate_type varchar(50) NOT NULL,
  aggregate_id uuid NOT NULL,
  event_type varchar(100) NOT NULL,
  payload jsonb NOT NULL,
  status outbox_status NOT NULL DEFAULT 'pending',
  attempt_count integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  locked_at timestamptz,
  locked_by varchar(255),
  processed_at timestamptz,
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS integration_outbox_pending_idx
  ON integration_outbox(status, next_attempt_at, created_at)
  WHERE status IN ('pending', 'failed');

CREATE TABLE IF NOT EXISTS audit_logs (
  id bigserial PRIMARY KEY,
  company_id uuid NOT NULL REFERENCES companies(id),
  user_id uuid REFERENCES users(id),
  action varchar(100) NOT NULL,
  entity_type varchar(80) NOT NULL,
  entity_id uuid,
  before_data jsonb,
  after_data jsonb,
  ip_address inet,
  user_agent text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS audit_logs_entity_idx ON audit_logs(entity_type, entity_id, created_at DESC);

CREATE OR REPLACE FUNCTION set_updated_at() RETURNS trigger AS $$
BEGIN
  NEW.updated_at = now();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DO $$
DECLARE table_name text;
BEGIN
  FOREACH table_name IN ARRAY ARRAY['companies','users','customers','products','quotations','integration_outbox']
  LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS %I_updated_at ON %I', table_name, table_name);
    EXECUTE format('CREATE TRIGGER %I_updated_at BEFORE UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION set_updated_at()', table_name, table_name);
  END LOOP;
END $$;

INSERT INTO companies (company_code, legal_name, address, phone, currency_code, default_tax_rate, quote_prefix)
VALUES ('FINFAST', 'บริษัท ฟินฟาสต์ จำกัด', '', '', 'THB', 7, 'QT')
ON CONFLICT (company_code) DO UPDATE SET legal_name = EXCLUDED.legal_name, address = EXCLUDED.address, phone = EXCLUDED.phone;

INSERT INTO users (company_id, email, display_name, role)
SELECT id, 'sales@finfast.local', 'ฝ่ายขาย', 'sales' FROM companies WHERE company_code = 'FINFAST'
ON CONFLICT (company_id, email) DO UPDATE SET display_name = EXCLUDED.display_name, active = true;
