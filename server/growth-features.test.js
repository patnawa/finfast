import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import request from 'supertest'
import { PGlite } from '@electric-sql/pglite'
import { createApp } from './app.js'
import { hashPassword } from './auth.js'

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
  return { db: { query, async transaction(work) { await pg.exec('BEGIN'); try { const r = await work({ query }); await pg.exec('COMMIT'); return r } catch (e) { await pg.exec('ROLLBACK'); throw e } } } }
}

const testConfig = { NODE_ENV: 'test', CORS_ORIGIN: 'http://localhost', SAP_B1_BASE_URL: '', AUTH_COOKIE_NAME: 'finfast_grow_session', SESSION_TTL_HOURS: 8, ONLINE_WINDOW_MINUTES: 5, LINE_CHANNEL_ACCESS_TOKEN: '' }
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
const invPayload = (customer, issuerId, o = {}) => ({ issuerCompanyId: issuerId, customer: { id: customer.id, name: customer.name }, invoiceDate: '2026-07-20', dueDays: 30, taxRate: '7', lines: [{ description: 'สินค้า', quantity: '100', unit: 'ชิ้น', unitPrice: '100' }], ...o })
const issueInv = async (client, customer, issuerId, o) => { const c = await client.post('/api/invoices').send(invPayload(customer, issuerId, o)); const i = await client.post(`/api/invoices/${c.body.data.id}/issue`); return i.body.data }

test('credit control: limit blocks over-limit invoice, hold blocks, admin can override', async () => {
  const { client, customer, issuerId } = await bootstrap()
  await client.patch(`/api/customers/${customer.id}`).send({ creditLimit: 5000, version: customer.version })
  // grand 10,700 > limit 5,000 → blocked even for admin without override
  const blocked = await client.post('/api/invoices').send(invPayload(customer, issuerId))
  assert.equal(blocked.status, 409)
  assert.equal(blocked.body.error, 'credit_limit_exceeded')
  // override succeeds
  const ok = await client.post('/api/invoices').send(invPayload(customer, issuerId, { overrideCredit: true }))
  assert.equal(ok.status, 201)
  // credit-status reflects the limit
  const status = await client.get(`/api/customers/${customer.id}/credit`)
  assert.equal(status.body.data.creditLimit, 5000)
  // manual hold blocks
  const c2 = (await client.get('/api/customers').query({ search: 'ลูกค้า' })).body.data.find(x => x.id === customer.id)
  await client.patch(`/api/customers/${customer.id}`).send({ creditHold: true, creditLimit: null, version: c2.version })
  const held = await client.post('/api/invoices').send(invPayload(customer, issuerId))
  assert.equal(held.status, 409)
  assert.equal(held.body.error, 'credit_hold')
})

test('messaging: send a document (stub) and run overdue payment reminders', async () => {
  const { client, customer, issuerId } = await bootstrap()
  const inv = await issueInv(client, customer, issuerId, { invoiceDate: '2026-06-01', dueDays: 0 }) // overdue
  const send = await client.post('/api/messages/send-document').send({ docType: 'invoice', docId: inv.id, channel: 'line' })
  assert.equal(send.status, 201)
  assert.equal(send.body.data.status, 'sent')
  assert.equal(send.body.data.stub, true, 'no LINE token → stub delivery')

  const run = await client.post('/api/reminders/run').send({ daysBefore: 3 })
  assert.equal(run.status, 200)
  assert.ok(run.body.data.sent >= 1)
  assert.ok(run.body.data.overdue >= 1)
  const log = await client.get('/api/messages')
  assert.ok(log.body.data.length >= 2)
})

test('customer portal: PIN login, view invoices, submit payment claim, staff approves → receipt', async () => {
  const { app, client, customer, issuerId } = await bootstrap()
  const inv = await issueInv(client, customer, issuerId) // 10,700
  await client.post(`/api/customers/${customer.id}/portal`).send({ enabled: true, pin: '246810' })

  const portal = request.agent(app)
  const login = await portal.post('/api/portal/login').send({ companyCode: 'FINFAST', customerCode: customer.code, pin: '246810' })
  assert.equal(login.status, 200)
  const invoices = await portal.get('/api/portal/invoices')
  assert.equal(invoices.status, 200)
  assert.ok(invoices.body.data.some(i => i.id === inv.id))
  const wrongPin = await request.agent(app).post('/api/portal/login').send({ companyCode: 'FINFAST', customerCode: customer.code, pin: '000000' })
  assert.equal(wrongPin.status, 401)

  const claim = await portal.post('/api/portal/payment-claims').send({ invoiceId: inv.id, amount: '10700', claimDate: '2026-07-20', reference: 'slip-001' })
  assert.equal(claim.status, 201)
  // staff sees + approves → receipt, invoice paid
  const pending = await client.get('/api/payment-claims').query({ status: 'pending' })
  assert.equal(pending.body.data.length, 1)
  const approve = await client.post(`/api/payment-claims/${claim.body.data.id}/approve`)
  assert.equal(approve.status, 201)
  assert.match(approve.body.data.receiptNumber, /^RE-\d{4}-\d{4}$/)
  const paid = (await client.get(`/api/invoices/${inv.id}`)).body.data.summary
  assert.equal(paid.status, 'paid')
})

test('purchase orders: create, receive adds stock + records a bill, auto-reorder from low stock', async () => {
  const { client } = await bootstrap()
  const product = (await client.post('/api/products').send({ sku: 'PO-1', name: 'สินค้าสั่งซื้อ', unit: 'ชิ้น', price: 100, cost: 40, trackStock: true, reorderPoint: 100, initialStock: 0 })).body.data
  const supplier = (await client.post('/api/suppliers').send({ name: 'ผู้ขาย จำกัด', taxId: '0107500000001' })).body.data

  const po = (await client.post('/api/purchase-orders').send({ supplierId: supplier.id, orderDate: '2026-07-10', expectedDays: 7, taxRate: '7', lines: [{ productId: product.id, description: 'สินค้าสั่งซื้อ', quantity: '50', unit: 'ชิ้น', unitCost: '40' }] })).body.data
  assert.match(po.number, /^PO-\d{2}-0001$/)
  assert.equal(po.grandTotal, 2140) // 2000 + 7%

  const receive = await client.post(`/api/purchase-orders/${po.id}/receive`)
  assert.equal(receive.status, 200)
  assert.equal(receive.body.data.status, 'received')
  const stock = (await client.get('/api/products').query({ search: 'PO-1' })).body.data.find(p => p.id === product.id)
  assert.equal(stock.stockOnHand, 50, 'receiving added stock')
  const bills = (await client.get('/api/supplier-bills')).body.data
  assert.ok(bills.some(b => b.grandTotal === 2140), 'a supplier bill (input VAT) was recorded on receipt')

  // Auto-reorder: product now 50, reorder point 100 → still low → draft PO suggested.
  const auto = await client.post('/api/purchase-orders/auto-reorder').send({ supplierId: supplier.id })
  assert.equal(auto.status, 201)
  assert.equal(auto.body.data.status, 'draft')
  const cancel = await client.post(`/api/purchase-orders/${auto.body.data.id}/cancel`)
  assert.equal(cancel.body.data.status, 'cancelled')
})

test('reports: cash-flow forecast, AP aging, ภ.พ.30, ภ.ง.ด. WHT, and e-Tax XML', async () => {
  const { client, customer, issuerId } = await bootstrap()
  await issueInv(client, customer, issuerId) // output VAT 700
  const inv2 = await issueInv(client, customer, issuerId, { invoiceDate: '2026-06-01', dueDays: 0 })
  const supplier = (await client.post('/api/suppliers').send({ name: 'ผู้ขาย', taxId: '0107500000002' })).body.data
  await client.post('/api/supplier-bills').send({ supplierId: supplier.id, billNumber: 'B1', billDate: '2026-07-05', subtotal: '2000', taxRate: '7' }) // input VAT 140
  await client.post('/api/wht-certificates').send({ supplierId: supplier.id, certDate: '2026-07-05', taxForm: 'pnd53', incomeType: 'ค่าบริการ', baseAmount: '2000', whtRate: '3' })

  const forecast = (await client.get('/api/reports/cash-flow-forecast')).body.data
  assert.ok(forecast.receivable.total >= 21400)
  assert.ok(forecast.payable.total >= 2140)
  assert.equal(forecast.net.total, Number((forecast.receivable.total - forecast.payable.total).toFixed(2)))

  const apAging = (await client.get('/api/reports/ap-aging')).body
  assert.ok(apAging.totalOutstanding >= 2140)

  const pp30 = (await client.get('/api/reports/pp30').query({ dateFrom: '2026-06-01', dateTo: '2026-07-31' })).body.data
  assert.equal(pp30.sales.tax, 1400) // 2 invoices × 700
  assert.equal(pp30.purchases.tax, 140)
  assert.equal(pp30.netVatPayable, 1260)

  const pnd = (await client.get('/api/reports/pnd-wht').query({ form: 'pnd53' })).body
  assert.equal(pnd.summary.wht, 60) // 3% of 2000
  assert.equal(pnd.summary.count, 1)

  const xml = await client.get(`/api/invoices/${inv2.id}/etax-xml`)
  assert.equal(xml.status, 200)
  assert.match(xml.headers['content-type'], /xml/)
  assert.match(xml.text, /<TaxInvoice/)
  assert.match(xml.text, /<TaxTotalAmount>700\.00<\/TaxTotalAmount>/)
  assert.ok(xml.text.includes(inv2.number))
})

test('contract pricing lets a customer be quoted their price without an override', async () => {
  const { app, client, customer, issuerId } = await bootstrap()
  const product = (await client.post('/api/products').send({ sku: 'CP-1', name: 'ท่อสัญญา', unit: 'เมตร', price: 100 })).body.data
  await client.post(`/api/customers/${customer.id}/prices`).send({ productId: product.id, price: 80 })
  const list = await client.get(`/api/customers/${customer.id}/prices`)
  assert.equal(list.body.data[0].price, 80)

  await client.post('/api/users').send({ displayName: 'ขาย', username: 'salescp', role: 'sales', initialPassword: 'salescp12345' })
  const sales = request.agent(app)
  await sales.post('/api/auth/login').send({ companyCode: 'FINFAST', username: 'salescp', password: 'salescp12345' })
  await sales.post('/api/auth/change-password').send({ currentPassword: 'salescp12345', newPassword: 'salescp67890' })
  const base = { issuerCompanyId: issuerId, customer: { id: customer.id, name: customer.name }, quoteDate: '2026-07-20', validityDays: 7, taxRate: 7 }
  // Contract price (80) is accepted from a sales user with no override right.
  const atContract = await sales.post('/api/quotations').send({ ...base, lines: [{ productId: product.id, description: 'ท่อสัญญา', quantity: 5, unit: 'เมตร', unitPrice: 80 }] })
  assert.equal(atContract.status, 201)
  // A different price (90) still needs an override.
  const offPrice = await sales.post('/api/quotations').send({ ...base, lines: [{ productId: product.id, description: 'ท่อสัญญา', quantity: 5, unit: 'เมตร', unitPrice: 90 }] })
  assert.equal(offPrice.status, 403)
  assert.equal(offPrice.body.error, 'price_override_required')
})

test('quote follow-up list + shareable accept link (public)', async () => {
  const { app, client, customer, issuerId } = await bootstrap()
  const settings = (await client.get('/api/approval-settings')).body.data
  await client.patch('/api/approval-settings').send({ enabled: false, allowSelfApproval: true, requireRejectionNote: true, approvalRequiredFrom: 0, version: settings.version })
  const quote = (await client.post('/api/quotations').send({ issuerCompanyId: issuerId, customer: { id: customer.id, name: customer.name }, quoteDate: '2026-07-20', validityDays: 3, taxRate: 7, lines: [{ description: 'สินค้า', quantity: 10, unit: 'ชิ้น', unitPrice: 100 }] })).body.data
  await client.post(`/api/quotations/${quote.id}/submit`).send({}) // → approved

  const followup = await client.get('/api/reports/quote-followup').query({ daysBefore: 30 })
  assert.ok(followup.body.data.some(q => q.id === quote.id), 'approved-not-converted quote appears in follow-up')

  const share = await client.post(`/api/quotations/${quote.id}/share`)
  assert.equal(share.status, 200)
  const token = share.body.data.token

  const publicClient = request.agent(app)
  const view = await publicClient.get(`/api/public/quotations/${token}`)
  assert.equal(view.status, 200)
  assert.equal(view.body.data.grandTotal, 1070)
  const accept = await publicClient.post(`/api/public/quotations/${token}/accept`)
  assert.equal(accept.status, 200)
  assert.ok(accept.body.data.acceptedAt)
  // Unknown token is 404.
  assert.equal((await publicClient.get('/api/public/quotations/11111111-1111-4111-8111-111111111111')).status, 404)
})
