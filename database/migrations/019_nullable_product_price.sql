-- A dash in the source price list means that the product exists but does not
-- yet have a quoted price. Keep that state distinct from a real zero-baht price.
ALTER TABLE products ALTER COLUMN price DROP NOT NULL;

COMMENT ON COLUMN products.price IS
  'Nullable when a catalog item exists but its source document does not specify a price.';
