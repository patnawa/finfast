import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import request from 'supertest'
import { PGlite } from '@electric-sql/pglite'
import { createApp } from './app.js'
import { hashPassword } from './auth.js'
import { buildPromptPayPayload, crc16 } from './promptpay.js'

const createTestDatabase = async () => {
  const pg = new PGlite()
  const migrationsDir = path.resolve(new URL('../database/migrations', import.meta.url).pathname.replace(/^\/(.:)/, '$1'))
  const files = (await fs.readdir(migrationsDir)).filter(name => name.endsWith('.sql')).sort()
  for (const filename of files) {
    const sql = (await fs.readFile(path.join(migrationsDir, filename), 'utf8')).replace('CREATE EXTENSION IF NOT EXISTS pgcrypto;', '')
    await pg.exec(sql)
  }
  const credentials = await hashPassword('TestAdmin!2026')
  await pg.query("UPDATE users SET role='admin',password_hash=$1,password_salt=$2,password_changed_at=now(),password_reset_required=true WHERE email='sales@finfast.local'", [credentials.hash, credentials.salt])
  const query = async (text, params) => {
    const result = await pg.query(text, params)
    return { ...result, rowCount: result.rows.length || result.affectedRows || 0 }
  }
  return {
    db: {
      query,
      async transaction(work) {
        await pg.exec('BEGIN')
        try { const result = await work({ query }); await pg.exec('COMMIT'); return result }
        catch (error) { await pg.exec('ROLLBACK'); throw error }
      },
    },
  }
}

const testConfig = { NODE_ENV: 'test', CORS_ORIGIN: 'http://localhost', SAP_B1_BASE_URL: '', AUTH_COOKIE_NAME: 'finfast_tier_session', SESSION_TTL_HOURS: 8, ONLINE_WINDOW_MINUTES: 5 }
const sap = { enabled: false, testConnection: async () => ({ connected: false }) }

const bootstrap = async () => {
  const { db } = await createTestDatabase()
  const app = createApp({ db, sap, config: testConfig })
  const client = request.agent(app)
  await client.post('/api/auth/login').send({ companyCode: 'FINFAST', username: 'sales', password: 'TestAdmin!2026' })
  await client.post('/api/auth/change-password').send({ currentPassword: 'TestAdmin!2026', newPassword: '123456' })
  const customer = (await client.post('/api/customers').send({ name: 'บริษัท ลูกค้า จำกัด', taxId: '0105550001111', paymentTermsDays: 30 })).body.data
  const issuerId = (await client.get('/api/issuer-companies')).body.data[0].id
  return { app, client, customer, issuerId }
}

// ─────────────────────────── PromptPay (unit) ───────────────────────────
test('PromptPay QR payload: structure, CRC, dynamic vs static, id types', () => {
  const dynamic = buildPromptPayPayload('0812345678', 100)
  assert.ok(dynamic.startsWith('000201'), 'payload format indicator')
  assert.ok(dynamic.includes('010212'), 'dynamic QR (amount present) uses POI 12')
  assert.ok(dynamic.includes('5303764'), 'currency THB (764)')
  assert.ok(dynamic.includes('5406100.00'), 'amount TLV 100.00')
  assert.ok(dynamic.includes('5802TH'), 'country TH')
  // CRC self-consistency: recompute over everything up to and including "6304".
  assert.equal(dynamic.slice(-8, -4), '6304', 'CRC tag/length')
  assert.equal(crc16(dynamic.slice(0, -4)), dynamic.slice(-4), 'CRC matches payload')

  const staticQr = buildPromptPayPayload('0812345678')
  assert.ok(staticQr.includes('010211'), 'static QR uses POI 11')
  assert.ok(!staticQr.includes('5406'), 'static QR has no amount tag')

  // 13-digit tax/national id uses account sub-tag 02.
  const byTaxId = buildPromptPayPayload('0105550001111', 50)
  assert.ok(byTaxId.includes('02130105550001111'), 'national/tax id sub-tag 02 length 13')
  assert.equal(crc16(byTaxId.slice(0, -4)), byTaxId.slice(-4))
})

// ─────────────────────────── Cost + margin + guardrail ───────────────────────────
test('product cost drives margin and the below-cost quoting guardrail', async () => {
  const { app, client, issuerId, customer } = await bootstrap()
  // Normal: 40% margin.
  const normal = (await client.post('/api/products').send({ sku: 'PIPE-A', name: 'ท่อ A', unit: 'เมตร', price: 100, cost: 60 })).body.data
  assert.equal(normal.margin, 40)
  assert.equal(normal.marginPercent, 40)

  // Weird: no cost → margin null (cannot compute).
  const noCost = (await client.post('/api/products').send({ sku: 'PIPE-B', name: 'ท่อ B', unit: 'เมตร', price: 100 })).body.data
  assert.equal(noCost.margin, null)
  assert.equal(noCost.marginPercent, null)

  // Hard: a mispriced product (catalog price BELOW cost). A sales user without
  // price rights is blocked from quoting it; an admin (override right) is not.
  const mispriced = (await client.post('/api/products').send({ sku: 'PIPE-C', name: 'ท่อ C', unit: 'เมตร', price: 50, cost: 60 })).body.data
  await client.post('/api/users').send({ displayName: 'ขาย', username: 'salesc', role: 'sales', initialPassword: 'salesc12345' })
  const sales = request.agent(app)
  await sales.post('/api/auth/login').send({ companyCode: 'FINFAST', username: 'salesc', password: 'salesc12345' })
  await sales.post('/api/auth/change-password').send({ currentPassword: 'salesc12345', newPassword: 'salesc67890' })
  const quotePayload = { issuerCompanyId: issuerId, customer: { id: customer.id, name: customer.name }, quoteDate: '2026-07-20', validityDays: 7, taxRate: 7, lines: [{ productId: mispriced.id, description: 'ท่อ C', quantity: 5, unit: 'เมตร', unitPrice: 50 }] }
  const blocked = await sales.post('/api/quotations').send(quotePayload)
  assert.equal(blocked.status, 403)
  assert.equal(blocked.body.error, 'below_cost_price')
  const allowed = await client.post('/api/quotations').send(quotePayload) // admin
  assert.equal(allowed.status, 201)
})

// ─────────────────────────── Inventory ───────────────────────────
test('inventory: movements ledger, adjust/receive/issue, low stock, negative allowed', async () => {
  const { client } = await bootstrap()
  const product = (await client.post('/api/products').send({ sku: 'STK-1', name: 'สินค้าสต๊อก', unit: 'ชิ้น', price: 100, cost: 70, trackStock: true, reorderPoint: 75, initialStock: 100 })).body.data
  assert.equal(product.trackStock, true)
  assert.equal(product.stockOnHand, 100)
  assert.equal(product.lowStock, false)

  // adjust sets the balance; receive adds; issue removes.
  await client.post(`/api/products/${product.id}/stock`).send({ type: 'adjust', quantity: 80, reason: 'นับสต๊อก' })
  await client.post(`/api/products/${product.id}/stock`).send({ type: 'issue', quantity: 30 })
  const afterIssue = (await client.post(`/api/products/${product.id}/stock`).send({ type: 'receive', quantity: 20 })).body.data
  assert.equal(afterIssue.stockOnHand, 70) // 80 - 30 + 20
  assert.equal(afterIssue.lowStock, true, '70 <= reorderPoint 75')

  const low = await client.get('/api/reports/low-stock')
  assert.ok(low.body.data.some(row => row.id === product.id))

  const movements = await client.get(`/api/products/${product.id}/stock-movements`)
  assert.ok(movements.body.data.length >= 4, 'initial + adjust + issue + receive journalled')
  assert.equal(movements.body.data[0].balanceAfter, 70, 'latest balance')

  // Weird: issuing more than on hand goes negative (backorder), not an error.
  const oversell = await client.post(`/api/products/${product.id}/stock`).send({ type: 'issue', quantity: 100 })
  assert.equal(oversell.status, 200)
  assert.equal(oversell.body.data.stockOnHand, -30)

  // Weird: stock op on a non-tracked product is refused.
  const plain = (await client.post('/api/products').send({ sku: 'STK-2', name: 'ไม่ติดตาม', unit: 'ชิ้น', price: 10 })).body.data
  assert.equal((await client.post(`/api/products/${plain.id}/stock`).send({ type: 'receive', quantity: 5 })).status, 409)
})

// ─────────────────────────── Delivery note ───────────────────────────
test('delivery note deducts stock on issue and restores on void; free-text lines skip stock', async () => {
  const { client, issuerId, customer } = await bootstrap()
  const product = (await client.post('/api/products').send({ sku: 'DLV-1', name: 'ท่อส่ง', unit: 'เมตร', price: 100, trackStock: true, initialStock: 100 })).body.data

  const dn = await client.post('/api/delivery-notes').send({
    issuerCompanyId: issuerId, customer: { id: customer.id, name: customer.name }, deliveryDate: '2026-07-20', recipientName: 'ผู้รับ',
    lines: [{ productId: product.id, description: 'ท่อส่ง', quantity: 30, unit: 'เมตร' }, { description: 'ค่าบริการติดตั้ง (ไม่มีสต๊อก)', quantity: 1, unit: 'งาน' }],
  })
  assert.equal(dn.status, 201)
  assert.match(dn.body.data.number, /^DL-\d{4}-0001$/)
  let stock = (await client.get('/api/products').query({ search: 'DLV-1' })).body.data.find(p => p.id === product.id)
  assert.equal(stock.stockOnHand, 70, 'tracked line deducted; free-text line did not move stock')

  const delivered = await client.post(`/api/delivery-notes/${dn.body.data.id}/deliver`)
  assert.equal(delivered.body.data.status, 'delivered')

  await client.post(`/api/delivery-notes/${dn.body.data.id}/void`).send({ reason: 'ยกเลิกการส่ง' })
  stock = (await client.get('/api/products').query({ search: 'DLV-1' })).body.data.find(p => p.id === product.id)
  assert.equal(stock.stockOnHand, 100, 'void restores the delivered stock')
})

// ─────────────────────────── Customer statement + PromptPay on invoice ───────────────────────────
test('customer statement lists open invoices; invoice exposes a PromptPay QR', async () => {
  const { client, issuerId, customer } = await bootstrap()
  // Give the company a PromptPay id.
  const company = (await client.get('/api/company')).body.data
  await client.patch('/api/company').send({ ...company, promptpayId: '0812345678' })

  const inv = (await client.post('/api/invoices').send({ issuerCompanyId: issuerId, customer: { id: customer.id, name: customer.name }, invoiceDate: '2026-07-20', dueDays: 30, taxRate: 7, lines: [{ description: 'สินค้า', quantity: 100, unit: 'ชิ้น', unitPrice: 100 }] })).body.data
  await client.post(`/api/invoices/${inv.id}/issue`)

  const detail = (await client.get(`/api/invoices/${inv.id}`)).body.data
  assert.ok(detail.promptPay, 'promptPay present when company has a promptpay id and balance > 0')
  assert.equal(detail.promptPay.amount, 10700)
  assert.equal(crc16(detail.promptPay.payload.slice(0, -4)), detail.promptPay.payload.slice(-4))

  const statement = await client.get(`/api/reports/customer-statement/${customer.id}`)
  assert.equal(statement.status, 200)
  assert.equal(statement.body.data.summary.openCount, 1)
  assert.equal(statement.body.data.summary.totalOutstanding, 10700)
})

// ─────────────────────────── Sales analytics ───────────────────────────
test('sales analytics: quotation→invoice conversion and top customers', async () => {
  const { client, issuerId, customer } = await bootstrap()
  const settings = (await client.get('/api/approval-settings')).body.data
  await client.patch('/api/approval-settings').send({ enabled: false, allowSelfApproval: true, requireRejectionNote: true, approvalRequiredFrom: 0, version: settings.version })
  const quote = (await client.post('/api/quotations').send({ issuerCompanyId: issuerId, customer: { id: customer.id, name: customer.name }, quoteDate: '2026-07-15', validityDays: 7, taxRate: 7, lines: [{ description: 'สินค้า', quantity: 10, unit: 'ชิ้น', unitPrice: 100 }] })).body.data
  await client.post(`/api/quotations/${quote.id}/submit`).send({})
  const inv = (await client.post('/api/invoices').send({ issuerCompanyId: issuerId, sourceQuotationId: quote.id, customer: { id: customer.id, name: customer.name }, invoiceDate: '2026-07-20', dueDays: 30, taxRate: 7, lines: [{ description: 'สินค้า', quantity: 10, unit: 'ชิ้น', unitPrice: 100 }] })).body.data
  await client.post(`/api/invoices/${inv.id}/issue`)

  const analytics = (await client.get('/api/reports/sales-analytics')).body.data
  assert.ok(analytics.quotations.count >= 1)
  assert.equal(analytics.conversion.convertedQuotations, 1)
  assert.ok(analytics.conversion.rate > 0)
  assert.ok(analytics.topCustomers.some(row => row.name === customer.name))
  assert.ok(analytics.invoices.value >= 1070)
})

// ─────────────────────────── Accounts payable + net VAT ───────────────────────────
test('AP: supplier bill input VAT, WHT certificate, and net VAT payable', async () => {
  const { client, issuerId, customer } = await bootstrap()
  const supplier = (await client.post('/api/suppliers').send({ name: 'ผู้ขายวัสดุ จำกัด', taxId: '0107537000000' })).body.data
  assert.match(supplier.code, /^SUP-0001$/)

  // Supplier bill: base 1,000 + 7% input VAT = 1,070.
  const bill = (await client.post('/api/supplier-bills').send({ supplierId: supplier.id, billNumber: 'SUP-INV-001', billDate: '2026-07-10', subtotal: 1000, taxRate: 7 })).body.data
  assert.equal(bill.taxTotal, 70)
  assert.equal(bill.grandTotal, 1070)
  assert.equal(bill.outstanding, 1070)
  await client.post(`/api/supplier-bills/${bill.id}/pay`).send({ amount: 1070 })
  const paid = (await client.get('/api/supplier-bills')).body.data.find(b => b.id === bill.id)
  assert.equal(paid.status, 'paid')

  // WHT certificate (50 ทวิ): 3% of 1,000 = 30, form ภ.ง.ด.53.
  const cert = (await client.post('/api/wht-certificates').send({ supplierId: supplier.id, billId: bill.id, certDate: '2026-07-10', taxForm: 'pnd53', incomeType: 'ค่าบริการ', baseAmount: 1000, whtRate: 3 })).body.data
  assert.match(cert.number, /^WHT-\d{2}-0001$/)
  assert.equal(cert.whtAmount, 30)
  const certDetail = (await client.get(`/api/wht-certificates/${cert.id}`)).body.data
  assert.ok(certDetail.payer.legalName, 'certificate carries the payer (our company) details')

  // Net VAT = output (from an issued sales invoice) − input (the bill).
  const inv = (await client.post('/api/invoices').send({ issuerCompanyId: issuerId, customer: { id: customer.id, name: customer.name }, invoiceDate: '2026-07-20', dueDays: 30, taxRate: 7, lines: [{ description: 'ขาย', quantity: 100, unit: 'ชิ้น', unitPrice: 100 }] })).body.data
  await client.post(`/api/invoices/${inv.id}/issue`)
  const vat = (await client.get('/api/reports/vat-summary').query({ dateFrom: '2026-07-01', dateTo: '2026-07-31' })).body.data
  assert.equal(vat.outputVat, 700)
  assert.equal(vat.inputVat, 70)
  assert.equal(vat.netVatPayable, 630)

  const inputReport = (await client.get('/api/reports/input-vat').query({ dateFrom: '2026-07-01', dateTo: '2026-07-31' })).body
  assert.equal(inputReport.summary.taxAmount, 70)
})

// ─────────────────────────── Recurring invoices ───────────────────────────
test('recurring template generates draft invoices and advances its schedule', async () => {
  const { client, issuerId, customer } = await bootstrap()
  const template = (await client.post('/api/recurring-invoices').send({
    name: 'ค่าบริการรายเดือน', issuerCompanyId: issuerId, customerId: customer.id, taxRate: '7', dueDays: 30, interval: 'monthly',
    startDate: '2026-07-01', lines: [{ description: 'ค่าบริการ', quantity: 1, unit: 'เดือน', unitPrice: 5000 }],
  })).body.data
  assert.equal(template.nextRunDate.slice(0, 10), '2026-07-01')
  assert.equal(template.generatedCount, 0)

  // Generate one now → a DRAFT invoice, and the schedule advances by a month.
  const gen = await client.post(`/api/recurring-invoices/${template.id}/generate`)
  assert.equal(gen.status, 201)
  assert.equal(gen.body.data.status, 'draft')
  assert.equal(gen.body.data.grandTotal, 5350) // 5000 + 7%
  const afterGen = (await client.get('/api/recurring-invoices')).body.data.find(t => t.id === template.id)
  assert.equal(afterGen.nextRunDate.slice(0, 10), '2026-08-01', 'monthly advance')
  assert.equal(afterGen.generatedCount, 1)

  // run-due picks up any template whose next run is on/before today.
  const past = (await client.post('/api/recurring-invoices').send({
    name: 'ค้างรอบเก่า', issuerCompanyId: issuerId, customerId: customer.id, taxRate: '7', dueDays: 15, interval: 'monthly',
    startDate: '2026-06-01', lines: [{ description: 'ค่าเช่า', quantity: 1, unit: 'เดือน', unitPrice: 1000 }],
  })).body.data
  const runDue = await client.post('/api/recurring-invoices/run-due')
  assert.ok(runDue.body.data.generated >= 1, 'due template generated')
  const afterRun = (await client.get('/api/recurring-invoices')).body.data.find(t => t.id === past.id)
  assert.ok(afterRun.generatedCount >= 1)
})
