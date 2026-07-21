-- Financial integrity hardening.
-- The application rounds gross and discount independently at two decimals. The
-- database must persist those same components instead of recomputing line_total
-- from unrounded quantity * price.
ALTER TABLE quotations
  ADD COLUMN IF NOT EXISTS tax_inclusive boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS idempotency_key uuid,
  ADD COLUMN IF NOT EXISTS idempotency_request_hash varchar(64);

CREATE UNIQUE INDEX IF NOT EXISTS quotations_company_idempotency_unique
  ON quotations(company_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

ALTER TABLE quotation_items
  ADD COLUMN IF NOT EXISTS gross_amount numeric(18,2),
  ADD COLUMN IF NOT EXISTS discount_amount numeric(18,2),
  ADD COLUMN IF NOT EXISTS product_version integer,
  ADD COLUMN IF NOT EXISTS price_override_reason varchar(500);

UPDATE quotation_items
SET gross_amount = round(quantity * unit_price, 2),
    discount_amount = round(round(quantity * unit_price, 2) * discount_percent / 100, 2)
WHERE gross_amount IS NULL OR discount_amount IS NULL;

ALTER TABLE quotation_items DROP COLUMN IF EXISTS line_total;
ALTER TABLE quotation_items
  ADD COLUMN line_total numeric(18,2)
  GENERATED ALWAYS AS (round(gross_amount - discount_amount, 2)) STORED;

ALTER TABLE quotation_items
  DROP CONSTRAINT IF EXISTS quotation_items_gross_amount_nonnegative,
  DROP CONSTRAINT IF EXISTS quotation_items_discount_amount_nonnegative,
  ADD CONSTRAINT quotation_items_gross_amount_nonnegative CHECK (gross_amount >= 0),
  ADD CONSTRAINT quotation_items_discount_amount_nonnegative CHECK (discount_amount >= 0),
  ADD CONSTRAINT quotation_items_discount_not_above_gross CHECK (discount_amount <= gross_amount);

-- Keep legacy/import SQL writers safe while making the calculation explicit.
-- The application always supplies these values; this trigger only fills them
-- when an older integration inserts a line using the pre-hardening columns.
CREATE OR REPLACE FUNCTION populate_quotation_item_amounts()
RETURNS trigger AS $$
BEGIN
  IF NEW.gross_amount IS NULL THEN
    NEW.gross_amount := round(NEW.quantity * NEW.unit_price, 2);
  END IF;
  IF NEW.discount_amount IS NULL THEN
    NEW.discount_amount := round(NEW.gross_amount * NEW.discount_percent / 100, 2);
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS quotation_item_amounts_before_write ON quotation_items;
CREATE TRIGGER quotation_item_amounts_before_write
  BEFORE INSERT OR UPDATE OF quantity,unit_price,discount_percent,gross_amount,discount_amount
  ON quotation_items
  FOR EACH ROW EXECUTE FUNCTION populate_quotation_item_amounts();

CREATE OR REPLACE FUNCTION assert_quotation_totals(p_quotation_id uuid)
RETURNS void AS $$
DECLARE
  q record;
  item_count integer;
  expected_subtotal numeric(18,2);
  expected_discount numeric(18,2);
  amount numeric(18,2);
  expected_before_tax numeric(18,2);
  expected_tax numeric(18,2);
  expected_grand numeric(18,2);
BEGIN
  SELECT subtotal,discount_total,shipping_amount,tax_rate,tax_total,grand_total,tax_inclusive
  INTO q
  FROM quotations
  WHERE id = p_quotation_id;

  IF NOT FOUND THEN RETURN; END IF;

  SELECT count(*)::integer,
         coalesce(sum(gross_amount), 0),
         coalesce(sum(discount_amount), 0)
  INTO item_count, expected_subtotal, expected_discount
  FROM quotation_items
  WHERE quotation_id = p_quotation_id;

  IF item_count = 0 THEN
    RAISE EXCEPTION 'Quotation % must contain at least one item', p_quotation_id
      USING ERRCODE = '23514';
  END IF;

  amount := round(expected_subtotal - expected_discount + q.shipping_amount, 2);
  IF q.tax_inclusive THEN
    expected_before_tax := round(amount / (1 + q.tax_rate / 100), 2);
    expected_tax := round(amount - expected_before_tax, 2);
    expected_grand := amount;
  ELSE
    expected_before_tax := amount;
    expected_tax := round(expected_before_tax * q.tax_rate / 100, 2);
    expected_grand := round(expected_before_tax + expected_tax, 2);
  END IF;

  IF q.subtotal <> expected_subtotal
     OR q.discount_total <> expected_discount
     OR q.tax_total <> expected_tax
     OR q.grand_total <> expected_grand THEN
    RAISE EXCEPTION 'Quotation % totals do not reconcile with its items', p_quotation_id
      USING ERRCODE = '23514';
  END IF;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION quotation_header_totals_constraint()
RETURNS trigger AS $$
BEGIN
  PERFORM assert_quotation_totals(CASE WHEN TG_OP = 'DELETE' THEN OLD.id ELSE NEW.id END);
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION quotation_item_totals_constraint()
RETURNS trigger AS $$
BEGIN
  PERFORM assert_quotation_totals(CASE WHEN TG_OP = 'DELETE' THEN OLD.quotation_id ELSE NEW.quotation_id END);
  IF TG_OP = 'UPDATE' AND OLD.quotation_id <> NEW.quotation_id THEN
    PERFORM assert_quotation_totals(OLD.quotation_id);
  END IF;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS quotations_totals_match ON quotations;
CREATE CONSTRAINT TRIGGER quotations_totals_match
  AFTER UPDATE OF subtotal,discount_total,shipping_amount,tax_rate,tax_total,grand_total,tax_inclusive
  ON quotations
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION quotation_header_totals_constraint();

DROP TRIGGER IF EXISTS quotation_items_totals_match ON quotation_items;
CREATE CONSTRAINT TRIGGER quotation_items_totals_match
  AFTER INSERT OR UPDATE OR DELETE ON quotation_items
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION quotation_item_totals_constraint();

COMMENT ON COLUMN quotations.tax_inclusive IS
  'When true, customer-facing totals include VAT and VAT is extracted rather than added.';

COMMENT ON COLUMN quotations.idempotency_key IS
  'Client-generated key preventing duplicate quotation creation on retries.';
