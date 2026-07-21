-- Per-issuer sequential document numbering.
--
-- Tax invoices, receipts and credit/debit notes must run on a gapless sequence
-- PER ISSUING LEGAL ENTITY. A tenant may issue under several issuer_companies,
-- and the Revenue Department treats each legal entity's tax-document numbering
-- independently. We encode the issuer id into document_sequences.document_type
-- ('invoice#<issuerId>') so each issuer keeps its own monthly counter without a
-- structural change to the sequence table. Quotations stay per-tenant (they are
-- not tax documents).

-- The encoded document_type ('invoice#<uuid>') exceeds the old 30-char width.
ALTER TABLE document_sequences ALTER COLUMN document_type TYPE varchar(80);

-- Per-issuer prefixes. Default to the same short codes used tenant-wide before.
ALTER TABLE issuer_companies
  ADD COLUMN IF NOT EXISTS invoice_prefix varchar(10) NOT NULL DEFAULT 'INV',
  ADD COLUMN IF NOT EXISTS receipt_prefix varchar(10) NOT NULL DEFAULT 'RE',
  ADD COLUMN IF NOT EXISTS credit_note_prefix varchar(10) NOT NULL DEFAULT 'CN',
  ADD COLUMN IF NOT EXISTS debit_note_prefix varchar(10) NOT NULL DEFAULT 'DN';

-- Generic per-issuer issuer. Reads the prefix column named by p_prefix_column
-- from the issuer, keys the sequence on 'p_type#issuer', and returns the same
-- PREFIX-YYMM-NNNN shape as issue_quotation_number.
CREATE OR REPLACE FUNCTION issue_issuer_document_number(
  p_company_id uuid,
  p_issuer_company_id uuid,
  p_type text,
  p_prefix_column text,
  p_document_date date
) RETURNS TABLE (
  document_number varchar,
  sequence_number integer,
  sequence_period varchar
) AS $$
DECLARE
  v_prefix varchar(10);
  v_type varchar(80);
  v_buddhist_year integer;
  v_month varchar(2);
  v_period varchar(10);
  v_display_period varchar(4);
  v_number integer;
BEGIN
  EXECUTE format('SELECT %I FROM issuer_companies WHERE id=$1 AND tenant_company_id=$2', p_prefix_column)
    INTO v_prefix USING p_issuer_company_id, p_company_id;
  IF v_prefix IS NULL THEN
    RAISE EXCEPTION 'Issuer % not found for company %', p_issuer_company_id, p_company_id;
  END IF;

  v_type := p_type || '#' || p_issuer_company_id::text;
  v_buddhist_year := EXTRACT(YEAR FROM p_document_date)::integer + 543;
  v_month := lpad(EXTRACT(MONTH FROM p_document_date)::integer::text, 2, '0');
  v_period := v_buddhist_year::text || '-' || v_month;
  v_display_period := right(v_buddhist_year::text, 2) || v_month;

  INSERT INTO document_sequences(company_id, document_type, period, next_number)
  VALUES (p_company_id, v_type, v_period, 2)
  ON CONFLICT(company_id, document_type, period)
  DO UPDATE SET next_number = document_sequences.next_number + 1, updated_at = now()
  RETURNING next_number - 1 INTO v_number;

  RETURN QUERY SELECT
    (v_prefix || '-' || v_display_period || '-' || lpad(v_number::text, 4, '0'))::varchar,
    v_number, v_period;
END;
$$ LANGUAGE plpgsql;

-- Replace the per-tenant invoice/receipt issuers with per-issuer variants.
-- Signatures gain the issuer id; every caller lives in server/app.js.
CREATE OR REPLACE FUNCTION issue_invoice_number(
  p_company_id uuid, p_issuer_company_id uuid, p_document_date date
) RETURNS TABLE (document_number varchar, sequence_number integer, sequence_period varchar) AS $$
  SELECT * FROM issue_issuer_document_number(p_company_id, p_issuer_company_id, 'invoice', 'invoice_prefix', p_document_date);
$$ LANGUAGE sql;

CREATE OR REPLACE FUNCTION issue_receipt_number(
  p_company_id uuid, p_issuer_company_id uuid, p_document_date date
) RETURNS TABLE (document_number varchar, sequence_number integer, sequence_period varchar) AS $$
  SELECT * FROM issue_issuer_document_number(p_company_id, p_issuer_company_id, 'receipt', 'receipt_prefix', p_document_date);
$$ LANGUAGE sql;

CREATE OR REPLACE FUNCTION issue_credit_note_number(
  p_company_id uuid, p_issuer_company_id uuid, p_document_date date
) RETURNS TABLE (document_number varchar, sequence_number integer, sequence_period varchar) AS $$
  SELECT * FROM issue_issuer_document_number(p_company_id, p_issuer_company_id, 'credit_note', 'credit_note_prefix', p_document_date);
$$ LANGUAGE sql;

CREATE OR REPLACE FUNCTION issue_debit_note_number(
  p_company_id uuid, p_issuer_company_id uuid, p_document_date date
) RETURNS TABLE (document_number varchar, sequence_number integer, sequence_period varchar) AS $$
  SELECT * FROM issue_issuer_document_number(p_company_id, p_issuer_company_id, 'debit_note', 'debit_note_prefix', p_document_date);
$$ LANGUAGE sql;

-- Drop the now-unused single-argument variants so no caller can accidentally
-- issue a tenant-wide (non per-issuer) tax number.
DROP FUNCTION IF EXISTS issue_invoice_number(uuid, date);
DROP FUNCTION IF EXISTS issue_receipt_number(uuid, date);
