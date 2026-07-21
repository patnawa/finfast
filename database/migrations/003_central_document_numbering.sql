-- A single database function is the only authority allowed to issue official
-- quotation numbers. The UPSERT takes a row-level lock, so concurrent users
-- always receive different, consecutive numbers within the same month.
CREATE OR REPLACE FUNCTION issue_quotation_number(
  p_company_id uuid,
  p_document_date date
) RETURNS TABLE (
  document_number varchar,
  sequence_number integer,
  sequence_period varchar
) AS $$
DECLARE
  v_prefix varchar(10);
  v_buddhist_year integer;
  v_month varchar(2);
  v_period varchar(10);
  v_display_period varchar(4);
  v_number integer;
BEGIN
  SELECT quote_prefix INTO v_prefix
  FROM companies
  WHERE id = p_company_id;

  IF v_prefix IS NULL THEN
    RAISE EXCEPTION 'Company % not found', p_company_id;
  END IF;

  v_buddhist_year := EXTRACT(YEAR FROM p_document_date)::integer + 543;
  v_month := lpad(EXTRACT(MONTH FROM p_document_date)::integer::text, 2, '0');
  v_period := v_buddhist_year::text || '-' || v_month;
  v_display_period := right(v_buddhist_year::text, 2) || v_month;

  INSERT INTO document_sequences(company_id, document_type, period, next_number)
  VALUES (p_company_id, 'quotation', v_period, 2)
  ON CONFLICT(company_id, document_type, period)
  DO UPDATE SET
    next_number = document_sequences.next_number + 1,
    updated_at = now()
  RETURNING next_number - 1 INTO v_number;

  RETURN QUERY SELECT
    (v_prefix || '-' || v_display_period || '-' || lpad(v_number::text, 4, '0'))::varchar,
    v_number,
    v_period;
END;
$$ LANGUAGE plpgsql;

COMMENT ON FUNCTION issue_quotation_number(uuid,date) IS
  'Atomically issues a company-wide monthly quotation number shared by every user.';
