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
  return {
    db: {
      query,
      async transaction(work) {
        await pg.exec('BEGIN')
        try {
          const result = await work({ query })
          await pg.exec('COMMIT')
          return result
        } catch (error) {
          await pg.exec('ROLLBACK')
          throw error
        }
      },
    },
  }
}

const testConfig = { NODE_ENV: 'test', CORS_ORIGIN: 'http://localhost', SAP_B1_BASE_URL: '', AUTH_COOKIE_NAME: 'finfast_inv_session', SESSION_TTL_HOURS: 8, ONLINE_WINDOW_MINUTES: 5 }
const sap = { enabled: false, testConnection: async () => ({ connected: false }) }

const bootstrap = async () => {
  const { db } = await createTestDatabase()
  const app = createApp({ db, sap, config: testConfig })
  const client = request.agent(app)
  await client.post('/api/auth/login').send({ companyCode: 'FINFAST', username: 'sales', password: 'TestAdmin!2026' })
  await client.post('/api/auth/change-password').send({ currentPassword: 'TestAdmin!2026', newPassword: '123456' })
  const customer = (await client.post('/api/customers').send({ name: 'บริษัท ลูกค้าใบแจ้งหนี้ จำกัด', taxId: '0105550009999', phone: '02-111-2222', paymentTermsDays: 30 })).body.data
  const issuerId = (await client.get('/api/issuer-companies')).body.data[0].id
  return { db, app, client, customer, issuerId }
}

const invoicePayload = (customer, issuerId, overrides = {}) => ({
  issuerCompanyId: issuerId,
  customer: { id: customer.id, name: customer.name, taxId: customer.taxId, address: 'ที่อยู่ในเอกสาร' },
  invoiceDate: '2026-07-20', dueDays: 30, taxRate: 7,
  lines: [{ description: 'ท่อ HDPE PE100 63 มม. PN10', quantity: 100, unit: 'เมตร', unitPrice: 100, discountPercent: 10 }],
  ...overrides,
})

test('invoice lifecycle: create draft → issue tax-invoice number → full payment receipt', async () => {
  const { client, customer, issuerId } = await bootstrap()

  const created = await client.post('/api/invoices').send(invoicePayload(customer, issuerId))
  assert.equal(created.status, 201)
  const inv = created.body.data
  assert.equal(inv.status, 'draft')
  assert.equal(inv.number, null, 'a draft has no tax-invoice number yet (gapless numbering)')
  // VAT-exclusive math: gross 10,000 − 10% (1,000) = 9,000 + 7% VAT (630) = 9,630
  assert.equal(inv.subtotal, 10000)
  assert.equal(inv.discountTotal, 1000)
  assert.equal(inv.taxTotal, 630)
  assert.equal(inv.grandTotal, 9630)
  assert.equal(inv.paidAmount, 0)
  assert.equal(inv.outstanding, 9630)
  assert.equal(inv.salesPersonName, 'ฝ่ายขาย')

  const issued = await client.post(`/api/invoices/${inv.id}/issue`)
  assert.equal(issued.status, 200)
  assert.equal(issued.body.data.status, 'issued')
  assert.match(issued.body.data.number, /^INV-\d{4}-0001$/, 'invoice number follows PREFIX-YYMM-0001')

  const detail = await client.get(`/api/invoices/${inv.id}`)
  assert.equal(detail.status, 200)
  assert.equal(detail.body.data.lines.length, 1)
  assert.equal(detail.body.data.receipts.length, 0)
  assert.equal(detail.body.data.customer.name, customer.name)

  const receipt = await client.post('/api/receipts').send({
    invoiceId: inv.id, receiptDate: '2026-07-20', appliedAmount: 9630, paymentMethod: 'transfer', paymentReference: 'TXN-001',
  })
  assert.equal(receipt.status, 201)
  assert.match(receipt.body.data.number, /^RE-\d{4}-0001$/)
  assert.equal(receipt.body.data.appliedAmount, 9630)
  assert.equal(receipt.body.data.withholdingTaxAmount, 0)
  assert.equal(receipt.body.data.netAmount, 9630)
  assert.equal(receipt.body.data.invoiceNumber, issued.body.data.number)

  const paid = await client.get(`/api/invoices/${inv.id}`)
  assert.equal(paid.body.data.summary.status, 'paid')
  assert.equal(paid.body.data.summary.paidAmount, 9630)
  assert.equal(paid.body.data.summary.outstanding, 0)
  assert.equal(paid.body.data.receipts.length, 1)

  // A settled invoice cannot be voided until its receipt is voided first.
  const voidPaid = await client.post(`/api/invoices/${inv.id}/void`).send({ reason: 'ทดสอบ' })
  assert.equal(voidPaid.status, 409)

  const list = await client.get('/api/invoices')
  assert.equal(list.status, 200)
  assert.ok(list.body.data.some(row => row.id === inv.id && row.status === 'paid'))
})

test('invoice from an approved quotation; draft quotations are rejected as a source', async () => {
  const { client, customer, issuerId } = await bootstrap()
  const quotation = (await client.post('/api/quotations').send({
    issuerCompanyId: issuerId,
    customer: { id: customer.id, name: customer.name },
    quoteDate: '2026-07-15', validityDays: 7, taxRate: 7,
    lines: [{ description: 'ท่อ HDPE PE100 63 มม.', quantity: 50, unit: 'เมตร', unitPrice: 100 }],
  })).body.data

  // A draft quotation may not back an invoice.
  const fromDraft = await client.post('/api/invoices').send(invoicePayload(customer, issuerId, { sourceQuotationId: quotation.id }))
  assert.equal(fromDraft.status, 409)

  // Disable approval so submit auto-approves, then the quotation can be converted.
  const settings = (await client.get('/api/approval-settings')).body.data
  await client.patch('/api/approval-settings').send({ enabled: false, allowSelfApproval: true, requireRejectionNote: true, approvalRequiredFrom: 0, version: settings.version })
  const submitted = await client.post(`/api/quotations/${quotation.id}/submit`).send({})
  assert.equal(submitted.body.data.status, 'approved')

  const fromApproved = await client.post('/api/invoices').send(invoicePayload(customer, issuerId, { sourceQuotationId: quotation.id }))
  assert.equal(fromApproved.status, 201)
  assert.equal(fromApproved.body.data.sourceQuotationId, quotation.id)
})

test('partial payments, withholding tax, receipt void reverses the invoice balance', async () => {
  const { client, customer, issuerId } = await bootstrap()
  // gross 10,000, no discount, +7% VAT = 10,700
  const inv = (await client.post('/api/invoices').send(invoicePayload(customer, issuerId, {
    lines: [{ description: 'ท่อ HDPE PE100', quantity: 100, unit: 'เมตร', unitPrice: 100 }],
  }))).body.data
  assert.equal(inv.grandTotal, 10700)
  await client.post(`/api/invoices/${inv.id}/issue`)

  // Cannot pay a draft; here it is issued, so a first partial payment lands.
  const pay1 = await client.post('/api/receipts').send({ invoiceId: inv.id, receiptDate: '2026-07-20', appliedAmount: 6000, paymentMethod: 'cash' })
  assert.equal(pay1.status, 201)
  let state = (await client.get(`/api/invoices/${inv.id}`)).body.data.summary
  assert.equal(state.status, 'partially_paid')
  assert.equal(state.paidAmount, 6000)
  assert.equal(state.outstanding, 4700)

  // Overpayment is refused.
  const over = await client.post('/api/receipts').send({ invoiceId: inv.id, receiptDate: '2026-07-20', appliedAmount: 4701 })
  assert.equal(over.status, 400)
  assert.equal(over.body.error, 'overpayment')

  // Second payment settles the rest with 3% withholding tax (200 baht withheld).
  const pay2 = await client.post('/api/receipts').send({ invoiceId: inv.id, receiptDate: '2026-07-20', appliedAmount: 4700, withholdingTaxAmount: 200, paymentMethod: 'transfer' })
  assert.equal(pay2.status, 201)
  assert.equal(pay2.body.data.withholdingTaxAmount, 200)
  assert.equal(pay2.body.data.netAmount, 4500)
  state = (await client.get(`/api/invoices/${inv.id}`)).body.data.summary
  assert.equal(state.status, 'paid')
  assert.equal(state.paidAmount, 10700)

  // Voiding the second receipt returns the invoice to partially_paid.
  const voided = await client.post(`/api/receipts/${pay2.body.data.id}/void`).send({ reason: 'ยกเลิกการรับชำระผิดพลาด' })
  assert.equal(voided.status, 200)
  assert.equal(voided.body.data.status, 'void')
  state = (await client.get(`/api/invoices/${inv.id}`)).body.data.summary
  assert.equal(state.status, 'partially_paid')
  assert.equal(state.paidAmount, 6000)
  assert.equal(state.outstanding, 4700)
})

test('VAT-inclusive extraction, draft edits, void rules, and menu-permission gating', async () => {
  const { app, client, customer, issuerId } = await bootstrap()

  // VAT-inclusive: 1,070 incl. → 1,000 before VAT + 70 VAT.
  const incl = (await client.post('/api/invoices').send(invoicePayload(customer, issuerId, {
    taxInclusive: true,
    lines: [{ description: 'สินค้ารวมภาษี', quantity: 1, unit: 'ชิ้น', unitPrice: 1070 }],
  }))).body.data
  assert.equal(incl.taxInclusive, true)
  assert.equal(incl.taxTotal, 70)
  assert.equal(incl.grandTotal, 1070)

  // A fresh draft can be edited (optimistic version), then voided without a number.
  const draft = (await client.post('/api/invoices').send(invoicePayload(customer, issuerId))).body.data
  const edited = await client.patch(`/api/invoices/${draft.id}`).send(invoicePayload(customer, issuerId, {
    version: draft.version,
    lines: [{ description: 'แก้ไขรายการ', quantity: 10, unit: 'เมตร', unitPrice: 100 }],
  }))
  assert.equal(edited.status, 200)
  assert.equal(edited.body.data.grandTotal, 1070) // 1,000 + 7%
  const voidDraft = await client.post(`/api/invoices/${draft.id}/void`).send({ reason: 'ยกเลิกฉบับร่าง' })
  assert.equal(voidDraft.status, 200)
  assert.equal(voidDraft.body.data.status, 'void')

  // Issue rules: paying a draft is refused; editing/issuing an issued invoice is refused.
  const inv = (await client.post('/api/invoices').send(invoicePayload(customer, issuerId))).body.data
  const payDraft = await client.post('/api/receipts').send({ invoiceId: inv.id, receiptDate: '2026-07-20', appliedAmount: 100 })
  assert.equal(payDraft.status, 409)
  await client.post(`/api/invoices/${inv.id}/issue`)
  const reissue = await client.post(`/api/invoices/${inv.id}/issue`)
  assert.equal(reissue.status, 409)
  const editIssued = await client.patch(`/api/invoices/${inv.id}`).send(invoicePayload(customer, issuerId, { version: 2 }))
  assert.equal(editIssued.status, 409)

  // A sales user has no invoices/receipts menu access.
  await client.post('/api/users').send({ displayName: 'พนักงานขาย', username: 'sales2', role: 'sales', initialPassword: 'sales12345' })
  const salesClient = request.agent(app)
  await salesClient.post('/api/auth/login').send({ companyCode: 'FINFAST', username: 'sales2', password: 'sales12345' })
  await salesClient.post('/api/auth/change-password').send({ currentPassword: 'sales12345', newPassword: 'sales67890' })
  assert.equal((await salesClient.get('/api/invoices')).status, 403)
  assert.equal((await salesClient.post('/api/receipts').send({ invoiceId: inv.id, receiptDate: '2026-07-20', appliedAmount: 100 })).status, 403)
})
