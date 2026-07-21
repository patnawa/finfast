-- Tiered ("cascading") line discounts: 50% then 3% then 3%, applied in sequence.
--
-- Builds on 023_financial_integrity.sql. That migration keeps the line formula
-- in populate_quotation_item_amounts() rather than a CHECK constraint, so this
-- one updates the trigger and adds the chain column beside it.
--
-- Rounding policy, mirrored exactly in server/calculations.js:
--   fraction = round(1 - PRODUCT(1 - step/100), 12)
--   discount_amount = round(gross_amount * fraction, 2)   -- rounded once
--   line_total      = gross_amount - discount_amount      -- generated column
--
-- For a one-step chain this reduces to round(gross * pct/100, 2), which is
-- bit-for-bit the formula every existing row was stored with, so the backfill
-- below leaves historical amounts untouched.

BEGIN;

-- Exact numeric arithmetic only: no ln()/exp(), which are double precision and
-- would make this disagree with decimal.js on the last satang.
CREATE OR REPLACE FUNCTION discount_chain_fraction(steps numeric[])
RETURNS numeric
LANGUAGE plpgsql
IMMUTABLE
AS $$
DECLARE
  remaining numeric := 1;
  step numeric;
BEGIN
  IF steps IS NULL THEN
    RETURN 0;
  END IF;
  FOREACH step IN ARRAY steps LOOP
    remaining := remaining * (1 - step / 100);
  END LOOP;
  RETURN round(1 - remaining, 12);
END $$;

CREATE OR REPLACE FUNCTION discount_steps_valid(steps numeric[])
RETURNS boolean
LANGUAGE plpgsql
IMMUTABLE
AS $$
DECLARE
  step numeric;
BEGIN
  IF steps IS NULL THEN
    RETURN false;
  END IF;
  IF coalesce(array_length(steps, 1), 0) > 5 THEN
    RETURN false;
  END IF;
  FOREACH step IN ARRAY steps LOOP
    IF step < 0 OR step > 100 THEN
      RETURN false;
    END IF;
  END LOOP;
  RETURN true;
END $$;

COMMENT ON FUNCTION discount_chain_fraction(numeric[]) IS
  'Effective discount fraction of a tiered chain: 1 - PRODUCT(1 - step/100), exact numeric.';

ALTER TABLE quotation_items
  ADD COLUMN IF NOT EXISTS discount_steps numeric(7,4)[] NOT NULL DEFAULT '{}';

-- Backfill: an existing scalar discount is a one-step chain. A zero discount
-- becomes an empty chain so "no discount" stays distinguishable from "0% step".
UPDATE quotation_items
   SET discount_steps = CASE WHEN discount_percent = 0 THEN '{}'::numeric(7,4)[]
                             ELSE ARRAY[discount_percent]::numeric(7,4)[] END
 WHERE discount_steps = '{}';

-- The backfill above queues deferred financial-footing trigger events, and
-- Postgres refuses to ALTER a table that has pending trigger events. Firing them
-- now both clears the queue and proves the backfill kept every document footing.
SET CONSTRAINTS ALL IMMEDIATE;

-- Refuse to proceed if the chain formula would restate any historical amount.
DO $$
DECLARE
  drifted bigint;
BEGIN
  SELECT count(*) INTO drifted
    FROM quotation_items
   WHERE discount_amount IS NOT NULL
     AND discount_amount
         <> round(gross_amount * discount_chain_fraction(discount_steps), 2);
  IF drifted > 0 THEN
    RAISE EXCEPTION
      'Tiered discount migration stopped: % quotation line(s) would be restated by the chain formula',
      drifted;
  END IF;
END $$;

ALTER TABLE quotation_items
  DROP CONSTRAINT IF EXISTS quotation_items_discount_steps_check;
ALTER TABLE quotation_items
  ADD CONSTRAINT quotation_items_discount_steps_check
    CHECK (discount_steps_valid(discount_steps));

-- The amount trigger now derives from the chain. discount_percent is demoted to
-- the chain's effective summary and is recomputed here rather than trusted, so a
-- caller that only knows the legacy scalar still lands on a consistent row.
CREATE OR REPLACE FUNCTION populate_quotation_item_amounts()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.gross_amount IS NULL THEN
    NEW.gross_amount := round(NEW.quantity * NEW.unit_price, 2);
  END IF;

  -- A row supplying only the legacy scalar is treated as a one-step chain.
  IF coalesce(array_length(NEW.discount_steps, 1), 0) = 0
     AND coalesce(NEW.discount_percent, 0) <> 0 THEN
    NEW.discount_steps := ARRAY[NEW.discount_percent]::numeric(7,4)[];
  END IF;

  NEW.discount_percent :=
    round(discount_chain_fraction(NEW.discount_steps) * 100, 4);

  IF NEW.discount_amount IS NULL THEN
    NEW.discount_amount :=
      round(NEW.gross_amount * discount_chain_fraction(NEW.discount_steps), 2);
  END IF;

  RETURN NEW;
END $$;

-- Recreated so the trigger also fires when only discount_steps changes; the
-- name matches 023 so this replaces that trigger instead of stacking a second.
DROP TRIGGER IF EXISTS quotation_item_amounts_before_write ON quotation_items;
CREATE TRIGGER quotation_item_amounts_before_write
  BEFORE INSERT OR UPDATE OF quantity,unit_price,discount_percent,discount_steps,gross_amount,discount_amount
  ON quotation_items
  FOR EACH ROW EXECUTE FUNCTION populate_quotation_item_amounts();

COMMENT ON COLUMN quotation_items.discount_steps IS
  'Ordered tiered discount percentages. Authoritative; discount_percent is its effective summary.';
COMMENT ON COLUMN quotation_items.discount_percent IS
  'Effective percent of discount_steps. Informational: no amount is derived from it.';

COMMIT;
