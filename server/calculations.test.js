import test from 'node:test'
import assert from 'node:assert/strict'
import { calculateQuoteTotals, calculateQuoteTotalsExact } from './calculations.js'
import { discountChainFraction } from '../src/discount-chain.js'

test('calculates quotation totals using decimal-safe arithmetic', () => {
  const result = calculateQuoteTotals([
    { description: 'HDPE', quantity: 8600, unitPrice: 28, discountPercent: 51 },
  ], 7)
  assert.equal(result.subtotal, 240800)
  assert.equal(result.discountTotal, 122808)
  assert.equal(result.beforeTax, 117992)
  assert.equal(result.taxTotal, 8259.44)
  assert.equal(result.grandTotal, 126251.44)
})

test('rounds fractional line values to satang', () => {
  const result = calculateQuoteTotals([{ description: 'Test', quantity: 3, unitPrice: 10.01, discountPercent: 5 }], 7)
  assert.equal(result.grandTotal, 30.53)
})

test('adds shipping before VAT and returns a reconciled grand total', () => {
  const result = calculateQuoteTotals([
    { description: 'สินค้า', quantity: 2, unitPrice: 100, discountPercent: 10 },
  ], 7, 1500)
  assert.equal(result.subtotal, 200)
  assert.equal(result.discountTotal, 20)
  assert.equal(result.shippingAmount, 1500)
  assert.equal(result.beforeTax, 1680)
  assert.equal(result.taxTotal, 117.6)
  assert.equal(result.grandTotal, 1797.6)
})

const satang = value => Number(value.toFixed(2))

test('stored totals foot: subtotal - discount + tax equals the grand total', () => {
  // unit_price is numeric(18,4), so sub-satang prices reach these sums.
  for (const [quantity, unitPrice, discountPercent, taxRate] of [
    [1, 0.125, 0, 7], [3, 0.125, 0, 7], [1, 0.005, 0, 7],
    [7, 1.0005, 3, 7], [9, 33.3335, 12.5, 7], [8600, 28, 51, 7],
  ]) {
    const result = calculateQuoteTotals([{ description: 'x', quantity, unitPrice, discountPercent }], taxRate)
    const label = `qty=${quantity} price=${unitPrice} disc=${discountPercent}% vat=${taxRate}%`
    assert.equal(satang(result.subtotal - result.discountTotal), result.beforeTax, `before-tax must foot for ${label}`)
    assert.equal(satang(result.beforeTax + result.taxTotal), result.grandTotal, `grand total must foot for ${label}`)
  }
})

test('printed line amounts add up to the stored net total', () => {
  const line = { description: 'x', quantity: 3, unitPrice: 0.125, discountPercent: 0 }
  const result = calculateQuoteTotals([{ ...line }, { ...line }, { ...line }], 7)
  const printed = result.lines.reduce((total, item) => total + item.lineTotal, 0)
  assert.equal(satang(printed), satang(result.subtotal - result.discountTotal))
})

test('exact calculation uses the same rounded components as the database', () => {
  const result = calculateQuoteTotalsExact([
    { description: 'fractional', quantity: '1', unitPrice: '0.125', discountPercent: '10' },
  ], '7')
  assert.equal(result.lines[0].grossAmount, '0.13')
  assert.equal(result.lines[0].discountAmount, '0.01')
  assert.equal(result.lines[0].lineTotal, '0.12')
  assert.equal(result.grandTotal, '0.13')
})

test('inclusive VAT extracts tax instead of adding it again', () => {
  const result = calculateQuoteTotalsExact([
    { description: 'inclusive', quantity: '1', unitPrice: '100', discountPercent: '0' },
  ], '7', '0', { taxInclusive: true })
  assert.equal(result.beforeTax, '93.46')
  assert.equal(result.taxTotal, '6.54')
  assert.equal(result.grandTotal, '100.00')
})

test('null, empty and over-precision financial inputs are rejected', () => {
  assert.throws(() => calculateQuoteTotalsExact([{ quantity: null, unitPrice: '1', discountPercent: '0' }], '7'))
  assert.throws(() => calculateQuoteTotalsExact([{ quantity: '1', unitPrice: '', discountPercent: '0' }], '7'))
  assert.throws(() => calculateQuoteTotalsExact([{ quantity: '1.00001', unitPrice: '1', discountPercent: '0' }], '7'))
  assert.throws(() => calculateQuoteTotalsExact([{ quantity: '1', unitPrice: '1', discountPercent: '0' }], 'NaN'))
})

test('tiered discounts compose as a product of complements', () => {
  // 50% then 3% then 3% on 1,000.00 -> 1000 * 0.5 * 0.97 * 0.97 = 470.45
  const result = calculateQuoteTotalsExact(
    [{ description: 'ท่อ', quantity: 1, unitPrice: 1000, discountSteps: [50, 3, 3] }],
    7,
  )
  assert.equal(result.lines[0].grossAmount, '1000.00')
  assert.equal(result.lines[0].discountAmount, '529.55')
  assert.equal(result.lines[0].lineTotal, '470.45')
  assert.equal(result.lines[0].discountPercent, '52.9550')
  assert.deepEqual(result.lines[0].discountSteps, ['50.0000', '3.0000', '3.0000'])
})

test('a tiered chain never equals the sum of its steps', () => {
  const chained = calculateQuoteTotalsExact(
    [{ description: 'x', quantity: 1, unitPrice: 1000, discountSteps: [50, 3, 3] }], 0)
  const summed = calculateQuoteTotalsExact(
    [{ description: 'x', quantity: 1, unitPrice: 1000, discountPercent: 56 }], 0)
  assert.equal(chained.lines[0].lineTotal, '470.45')
  assert.equal(summed.lines[0].lineTotal, '440.00')
})

test('a one-step chain is bit-for-bit identical to the legacy scalar discount', () => {
  // Every historical row was stored with round(gross * pct / 100, 2). If the
  // chain formula disagreed on even one satang the financial-footing triggers
  // would reject existing quotations on their next write.
  for (let cents = 1; cents <= 5000; cents += 1) {
    for (const pct of ['3', '7', '12.5', '51', '33.3333', '0.25']) {
      const unitPrice = (cents / 100).toFixed(2)
      const legacy = calculateQuoteTotalsExact(
        [{ description: 'x', quantity: 1, unitPrice, discountPercent: pct }], 0)
      const chained = calculateQuoteTotalsExact(
        [{ description: 'x', quantity: 1, unitPrice, discountSteps: [pct] }], 0)
      assert.equal(chained.lines[0].discountAmount, legacy.lines[0].discountAmount)
      assert.equal(chained.lines[0].lineTotal, legacy.lines[0].lineTotal)
    }
  }
})

test('tiered lines foot exactly and round only once', () => {
  for (const [steps, quantity, unitPrice] of [
    [[50, 3, 3], 3, '1234.5678'],
    [[10, 10], 7, '99.99'],
    [[33.3333, 7, 2.5], 11, '0.07'],
    [[100], 1, '500'],
    [[], 9, '77.77'],
  ]) {
    const line = calculateQuoteTotalsExact(
      [{ description: 'x', quantity, unitPrice, discountSteps: steps }], 7).lines[0]
    // The net is a subtraction, never an independent rounding.
    assert.equal(
      line.lineTotal,
      (Number(line.grossAmount) - Number(line.discountAmount)).toFixed(2),
      `line must foot for ${JSON.stringify(steps)}`,
    )
    assert.ok(Number(line.discountAmount) >= 0)
    assert.ok(Number(line.lineTotal) >= 0)
  }
})

test('discount steps are validated individually', () => {
  const build = discountSteps => () =>
    calculateQuoteTotalsExact([{ description: 'x', quantity: 1, unitPrice: 10, discountSteps }], 7)
  assert.throws(build([50, -1]), /below the allowed minimum/)
  assert.throws(build([50, 101]), /above the allowed maximum/)
  assert.throws(build([50, 'abc']), /finite decimal value/)
  assert.throws(build([1, 2, 3, 4, 5, 6]), /at most 5 steps/)
  // Order must not change the outcome: multiplication is commutative.
  assert.equal(
    calculateQuoteTotalsExact([{ description: 'x', quantity: 1, unitPrice: 1000, discountSteps: [50, 3, 3] }], 0).lines[0].lineTotal,
    calculateQuoteTotalsExact([{ description: 'x', quantity: 1, unitPrice: 1000, discountSteps: [3, 3, 50] }], 0).lines[0].lineTotal,
  )
})

test('the client preview fraction agrees with the server to the satang', () => {
  for (const steps of [[50, 3, 3], [10], [33.3333, 7], [5, 5, 5, 5, 5], [12.5, 2.25], [0]]) {
    for (const unitPrice of ['1000', '1234.56', '0.07', '99999.99', '3.33']) {
      const server = calculateQuoteTotalsExact(
        [{ description: 'x', quantity: 7, unitPrice, discountSteps: steps }], 7).lines[0]
      const gross = Number(server.grossAmount)
      const preview = Number((gross * discountChainFraction(steps)).toFixed(2))
      assert.equal(preview, Number(server.discountAmount),
        `preview drifted for ${JSON.stringify(steps)} @ ${unitPrice}`)
    }
  }
})
