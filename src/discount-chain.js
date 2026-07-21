// Tiered ("cascading") line discounts — e.g. 50% then 3% then 3%.
//
// Each step applies to what is left after the previous one, so the chain is a
// product of complements rather than a sum:
//
//   fraction = 1 - (1 - s1/100)(1 - s2/100)...(1 - sn/100)
//
// Money is rounded EXACTLY ONCE, on the discount amount:
//
//   discountAmount = round(grossAmount * fraction, 2)
//   lineTotal      = grossAmount - discountAmount
//
// Rounding the discount rather than the net is deliberate. For a single-step
// chain it reduces to round(gross * pct / 100, 2) — bit-for-bit the formula
// every existing row was stored with — so historical quotations keep their
// stored amounts. Rounding the net instead diverges by one satang on ~2.6% of
// single-step rows, which would break the financial-footing constraints.
//
// `lineTotal = gross - discount` also means the existing
// `quotation_items_amounts_foot_check` invariant holds by construction.

export const MAX_DISCOUNT_STEPS = 5;

/** Percent steps as stored/entered: no step may be negative or exceed 100. */
export const isValidDiscountStep = (step) =>
  Number.isFinite(Number(step)) && Number(step) >= 0 && Number(step) <= 100;

/**
 * Coerce any legacy or user-supplied shape into a plain array of percent steps.
 * A bare number is treated as a one-step chain, which is how every pre-existing
 * line is represented.
 */
export const normalizeDiscountSteps = (value, fallbackPercent = 0) => {
  const raw = Array.isArray(value)
    ? value
    : value === null || value === undefined || value === ""
      ? [fallbackPercent]
      : [value];
  return raw
    .map((step) => (step === "" || step === null || step === undefined ? 0 : Number(step)))
    .filter((step) => Number.isFinite(step))
    .filter((step, index, all) => step !== 0 || all.length === 1);
};

/**
 * Display form for documents: "50%+3%+3%", or "-" when there is no discount.
 * Steps are shown as entered so the customer can reconcile each negotiated step.
 */
export const formatDiscountSteps = (steps) => {
  const chain = normalizeDiscountSteps(steps).filter((step) => step > 0);
  if (!chain.length) return "-";
  return chain.map((step) => `${Number(step).toLocaleString("th-TH")}%`).join("+");
};

/**
 * Number-based chain fraction for client-side preview only.
 *
 * The server recomputes every amount with decimal.js and is the sole authority;
 * this exists so the on-screen preview matches what will be saved.
 * `server/calculations.test.js` asserts the two agree to the satang.
 */
export const DISCOUNT_FRACTION_SCALE = 12;

export const discountChainFraction = (steps) => {
  const remaining = normalizeDiscountSteps(steps).reduce(
    (carry, step) => carry * (1 - Number(step) / 100),
    1,
  );
  // Matched to the 12-place rounding in server/calculations.js and the
  // discount_chain_fraction() SQL function.
  return Number((1 - remaining).toFixed(DISCOUNT_FRACTION_SCALE));
};

/** Effective single percent the chain is worth, for policy checks and SAP. */
export const effectiveDiscountPercent = (steps) =>
  discountChainFraction(steps) * 100;
