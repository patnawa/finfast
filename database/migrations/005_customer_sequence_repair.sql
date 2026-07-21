-- Align the central customer sequence with customer codes that already exist
-- (including customers inserted by seed/import before the sequence was used).
INSERT INTO document_sequences(company_id, document_type, period, next_number)
SELECT
  company_id,
  'customer',
  'ALL',
  COALESCE(MAX(NULLIF(regexp_replace(customer_code, '[^0-9]', '', 'g'), '')::integer), 0) + 1
FROM customers
GROUP BY company_id
ON CONFLICT(company_id, document_type, period)
DO UPDATE SET
  next_number = GREATEST(document_sequences.next_number, EXCLUDED.next_number),
  updated_at = now();
