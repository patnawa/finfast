import Decimal from 'decimal.js'

// All financial arithmetic is performed with Decimal.  The public legacy
// wrapper still returns Numbers for the existing UI/tests, but the API uses the
// exact string-returning function below when values cross the database boundary.
Decimal.set({ precision: 50, rounding: Decimal.ROUND_HALF_UP })

const DECIMAL_TEXT = /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/
const ROUNDING = Decimal.ROUND_HALF_UP

const decimalInput = (value, name, { scale, min = null, max = null } = {}) => {
  if (value === null || value === undefined || value === '' || typeof value === 'boolean') {
    throw new Error(`${name} must be a finite decimal value`)
  }

  const text = typeof value === 'number' ? (Number.isFinite(value) ? String(value) : '') : String(value).trim()
  if (!DECIMAL_TEXT.test(text)) throw new Error(`${name} must be a finite decimal value`)

  const result = new Decimal(text)
  if (!result.isFinite()) throw new Error(`${name} must be a finite decimal value`)
  if (scale !== undefined && result.decimalPlaces() > scale) throw new Error(`${name} supports at most ${scale} decimal places`)
  if (min !== null && result.lt(min)) throw new Error(`${name} is below the allowed minimum`)
  if (max !== null && result.gt(max)) throw new Error(`${name} is above the allowed maximum`)
  return result
}

const moneyDecimal = value => new Decimal(value).toDecimalPlaces(2, ROUNDING)
const output = value => moneyDecimal(value).toFixed(2)

// Tiered ("cascading") line discounts: 50% then 3% then 3%, each applied to what
// the previous step left.  The chain composes as a product of complements and is
// rounded EXACTLY ONCE, on the discount amount:
//
//   fraction = round(1 - PRODUCT(1 - step/100), 12)
//   discount = round(gross * fraction, 2)
//   net      = gross - discount
//
// Rounding the discount rather than the net makes a one-step chain reduce to the
// legacy round(gross * pct/100, 2), so historical rows keep their stored figures.
// The 12-place fraction matches discount_chain_fraction() in the database.
export const MAX_DISCOUNT_STEPS = 5

const readDiscountSteps = (line, index) => {
  const raw = Array.isArray(line.discountSteps)
    ? line.discountSteps
    : [line.discountPercent ?? 0]
  if (raw.length > MAX_DISCOUNT_STEPS) {
    throw new Error(`Line ${index + 1} discount supports at most ${MAX_DISCOUNT_STEPS} steps`)
  }
  const steps = raw.map((step, stepIndex) =>
    decimalInput(step ?? 0, `Line ${index + 1} discount step ${stepIndex + 1}`, {
      scale: 4,
      min: 0,
      max: 100,
    }),
  )
  return steps.length ? steps : [new Decimal(0)]
}

const discountChainFraction = steps =>
  new Decimal(1).minus(
    steps.reduce(
      (remaining, step) => remaining.mul(new Decimal(1).minus(step.div(100))),
      new Decimal(1),
    ),
  ).toDecimalPlaces(12, ROUNDING)

const exactTotals = (lines, taxRate, shippingAmount = 0, { taxInclusive = false } = {}) => {
  const rate = decimalInput(taxRate, 'taxRate', { scale: 4, min: 0, max: 100 })
  const shipping = moneyDecimal(decimalInput(shippingAmount, 'shippingAmount', { scale: 2, min: 0, max: '1000000000000' }))
  let subtotal = new Decimal(0)
  let discountTotal = new Decimal(0)

  const calculatedLines = lines.map((line, index) => {
    const quantity = decimalInput(line.quantity, `Line ${index + 1} quantity`, { scale: 4, min: '0.0001', max: '1000000' })
    const unitPrice = decimalInput(line.unitPrice, `Line ${index + 1} unit price`, { scale: 4, min: 0, max: '1000000' })
    const discountSteps = readDiscountSteps(line, index)
    const discountFraction = discountChainFraction(discountSteps)

    // This is the single rounding policy used by the API and the database:
    // round gross once, round the whole discount chain from that gross once,
    // then subtract.  The net is never rounded independently.
    const gross = moneyDecimal(quantity.mul(unitPrice))
    const discount = moneyDecimal(gross.mul(discountFraction))
    const net = gross.minus(discount)
    subtotal = subtotal.plus(gross)
    discountTotal = discountTotal.plus(discount)

    return {
      ...line,
      quantity: quantity.toFixed(4),
      unitPrice: unitPrice.toFixed(4),
      // The chain is authoritative; the percent is its effective summary, kept
      // for the approval policy ceiling and any single-scalar consumer.
      discountSteps: discountSteps.map(step => step.toFixed(4)),
      discountPercent: discountFraction.mul(100).toDecimalPlaces(4, ROUNDING).toFixed(4),
      lineNo: index + 1,
      grossAmount: output(gross),
      discountAmount: output(discount),
      lineTotal: output(net),
    }
  })

  const amount = moneyDecimal(subtotal.minus(discountTotal).plus(shipping))
  let beforeTax
  let taxTotal
  let grandTotal

  if (taxInclusive) {
    // For an inclusive quotation, `amount` is the customer-facing total and
    // VAT is extracted as amount * rate / (100 + rate), never added again.
    beforeTax = moneyDecimal(amount.div(new Decimal(1).plus(rate.div(100))))
    taxTotal = moneyDecimal(amount.minus(beforeTax))
    grandTotal = amount
  } else {
    beforeTax = amount
    taxTotal = moneyDecimal(beforeTax.mul(rate).div(100))
    grandTotal = moneyDecimal(beforeTax.plus(taxTotal))
  }

  return {
    lines: calculatedLines,
    subtotal: output(subtotal),
    discountTotal: output(discountTotal),
    shippingAmount: output(shipping),
    beforeTax: output(beforeTax),
    taxTotal: output(taxTotal),
    grandTotal: output(grandTotal),
  }
}

export function calculateQuoteTotalsExact(lines, taxRate, shippingAmount = 0, options = {}) {
  return exactTotals(lines, taxRate, shippingAmount, options)
}

// Backwards-compatible helper for the browser-facing tests/components.  The
// server route uses calculateQuoteTotalsExact and therefore never stores a
// rounded JavaScript Number as an authoritative amount.
export function calculateQuoteTotals(lines, taxRate, shippingAmount = 0, options = {}) {
  const exact = exactTotals(lines, taxRate, shippingAmount, options)
  const number = value => {
    const result = Number(value)
    const cents = Number(value) * 100
    if (!Number.isSafeInteger(Math.round(cents))) throw new Error('Financial amount exceeds safe client precision')
    return result
  }
  return {
    ...exact,
    subtotal: number(exact.subtotal),
    discountTotal: number(exact.discountTotal),
    shippingAmount: number(exact.shippingAmount),
    beforeTax: number(exact.beforeTax),
    taxTotal: number(exact.taxTotal),
    grandTotal: number(exact.grandTotal),
    lines: exact.lines.map(line => ({
      ...line,
      quantity: number(new Decimal(line.quantity).toString()),
      unitPrice: number(new Decimal(line.unitPrice).toString()),
      discountPercent: number(new Decimal(line.discountPercent).toString()),
      discountSteps: (line.discountSteps || []).map(step => Number(step)),
      grossAmount: number(line.grossAmount),
      discountAmount: number(line.discountAmount),
      lineTotal: number(line.lineTotal),
    })),
  }
}
