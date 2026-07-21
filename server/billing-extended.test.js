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
        try { const result = await work({ query }); await pg.exec('COMMIT'); return result }
        catch (error) { await pg.exec('ROLLBACK'); throw error }
      },
    },
  }
}

const testConfig = { NODE_ENV: 'test', CORS_ORIGIN: 'http://localhost', SAP_B1_BASE_URL: '', AUTH_COOKIE_NAME: 'finfast_ext_session', SESSION_TTL_HOURS: 8, ONLINE_WINDOW_MINUTES: 5 }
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

const invoicePayload = (customer, issuerId, overrides = {}) => ({
  issuerCompanyId: issuerId,
  customer: { id: customer.id, name: customer.name, taxId: customer.taxId },
  invoiceDate: '2026-07-20', dueDays: 30, taxRate: 7,
  lines: [{ description: 'ท่อ HDPE PE100', quantity: 100, unit: 'เมตร', unitPrice: 100 }],
  ...overrides,
})
const issueInvoice = async (client, customer, issuerId, overrides) => {
  const created = await client.post('/api/invoices').send(invoicePayload(customer, issuerId, overrides))
  const issued = await client.post(`/api/invoices/${created.body.data.id}/issue`)
  return issued.body.data
}

test('credit note reduces AR and output VAT; void restores it', async () => {
  const { client, customer, issuerId } = await bootstrap()
  const inv = await issueInvoice(client, customer, issuerId) // grand 10,700
  assert.equal(inv.grandTotal, 10700)

  const credit = await client.post('/api/notes').send({
    invoiceId: inv.id, noteType: 'credit', noteDate: '2026-07-20', reason: 'รับคืนสินค้า 10 เมตร',
    taxRate: 7, lines: [{ description: 'รับคืน ท่อ HDPE PE100', quantity: 10, unit: 'เมตร', unitPrice: 100 }],
  })
  assert.equal(credit.status, 201)
  assert.equal(credit.body.data.noteType, 'credit')
  assert.match(credit.body.data.number, /^CN-\d{4}-0001$/, credit.body.data.number)
  assert.equal(credit.body.data.grandTotal, 1070)

  let state = (await client.get(`/api/invoices/${inv.id}`)).body.data.summary
  assert.equal(state.creditNoteTotal, 1070)
  assert.equal(state.outstanding, 9630, 'AR reduced by the credit note')
  assert.equal(state.status, 'issued')

  // Remaining balance can be settled and the invoice becomes paid at the reduced amount.
  const pay = await client.post('/api/receipts').send({ invoiceId: inv.id, receiptDate: '2026-07-20', appliedAmount: 9630 })
  assert.equal(pay.status, 201)
  state = (await client.get(`/api/invoices/${inv.id}`)).body.data.summary
  assert.equal(state.status, 'paid')

  // Output VAT report nets the credit note against the invoice.
  const vat = await client.get('/api/reports/output-vat').query({ dateFrom: '2026-07-01', dateTo: '2026-07-31' })
  assert.equal(vat.status, 200)
  assert.equal(vat.body.summary.taxBase, 9000, `base=${vat.body.summary.taxBase}`)
  assert.equal(vat.body.summary.taxAmount, 630)
  assert.equal(vat.body.data.length, 2)

  // Voiding the credit note restores the full receivable.
  const voided = await client.post(`/api/notes/${credit.body.data.id}/void`).send({ reason: 'ยกเลิกการรับคืน' })
  assert.equal(voided.status, 200)
  state = (await client.get(`/api/invoices/${inv.id}`)).body.data.summary
  assert.equal(state.creditNoteTotal, 0)
})

test('debit note increases AR; credit over invoice value and notes on drafts are rejected', async () => {
  const { client, customer, issuerId } = await bootstrap()
  const inv = await issueInvoice(client, customer, issuerId) // 10,700

  const debit = await client.post('/api/notes').send({
    invoiceId: inv.id, noteType: 'debit', noteDate: '2026-07-20', reason: 'ค่าขนส่งเพิ่มเติม',
    taxRate: 7, lines: [{ description: 'ค่าขนส่งเพิ่ม', quantity: 1, unit: 'ครั้ง', unitPrice: 500 }],
  })
  assert.equal(debit.status, 201)
  assert.match(debit.body.data.number, /^DN-\d{4}-0001$/)
  assert.equal(debit.body.data.grandTotal, 535)
  const state = (await client.get(`/api/invoices/${inv.id}`)).body.data.summary
  assert.equal(state.debitNoteTotal, 535)
  assert.equal(state.outstanding, 11235, 'AR raised by the debit note')

  // A credit note larger than the invoice value is refused.
  const over = await client.post('/api/notes').send({
    invoiceId: inv.id, noteType: 'credit', noteDate: '2026-07-20', reason: 'เกิน', taxRate: 7,
    lines: [{ description: 'เกิน', quantity: 1, unit: 'ชิ้น', unitPrice: 12000 }],
  })
  assert.equal(over.status, 400)
  assert.equal(over.body.error, 'credit_exceeds_invoice')

  // A note cannot reference a draft (un-issued) invoice.
  const draft = (await client.post('/api/invoices').send(invoicePayload(customer, issuerId))).body.data
  const onDraft = await client.post('/api/notes').send({
    invoiceId: draft.id, noteType: 'credit', noteDate: '2026-07-20', reason: 'x', taxRate: 7,
    lines: [{ description: 'x', quantity: 1, unit: 'ชิ้น', unitPrice: 1 }],
  })
  assert.equal(onDraft.status, 409)
})

test('per-issuer numbering: each issuing entity keeps its own sequence', async () => {
  const { client, customer, issuerId } = await bootstrap()
  const issuerB = (await client.post('/api/issuer-companies').send({
    companyCode: 'FF-B', legalName: 'บริษัท ผู้ออกที่สอง จำกัด', currencyCode: 'THB', defaultTaxRate: 7,
    invoicePrefix: 'FFB',
  })).body.data
  assert.equal(issuerB.invoicePrefix, 'FFB')

  const a1 = await issueInvoice(client, customer, issuerId)
  const b1 = await issueInvoice(client, customer, issuerB.id)
  const a2 = await issueInvoice(client, customer, issuerId)

  assert.match(a1.number, /^INV-\d{4}-0001$/)
  assert.match(b1.number, /^FFB-\d{4}-0001$/, 'second issuer uses its own prefix and starts at 0001')
  assert.match(a2.number, /^INV-\d{4}-0002$/, 'first issuer continues at 0002')

  // Even two issuers that share a prefix keep independent, non-colliding numbers.
  const issuerC = (await client.post('/api/issuer-companies').send({
    companyCode: 'FF-C', legalName: 'บริษัท ผู้ออกที่สาม จำกัด', currencyCode: 'THB', defaultTaxRate: 7,
  })).body.data
  const c1 = await issueInvoice(client, customer, issuerC.id)
  assert.match(c1.number, /^INV-\d{4}-0001$/, 'shared-prefix issuer still starts at its own 0001 without colliding')
})

test('AR aging buckets overdue invoices; dashboard aggregates outstanding', async () => {
  const { client, customer, issuerId } = await bootstrap()
  // Due 2026-06-01 → ~50 days overdue as of test run; not paid.
  const overdueInv = await issueInvoice(client, customer, issuerId, { invoiceDate: '2026-06-01', dueDays: 0 })
  // A current invoice due far in the future.
  await issueInvoice(client, customer, issuerId, { invoiceDate: '2026-07-20', dueDays: 60 })

  const aging = await client.get('/api/reports/ar-aging')
  assert.equal(aging.status, 200)
  const overdueRow = aging.body.data.find(row => row.id === overdueInv.id)
  assert.ok(overdueRow, 'overdue invoice appears in aging')
  assert.ok(overdueRow.daysOverdue >= 40 && overdueRow.bucket !== 'current', `bucket=${overdueRow.bucket} days=${overdueRow.daysOverdue}`)
  assert.equal(overdueRow.outstanding, 10700)
  assert.ok(aging.body.totalOutstanding >= 21400)

  const dashboard = await client.get('/api/reports/billing-dashboard')
  assert.equal(dashboard.status, 200)
  assert.ok(dashboard.body.data.totalOutstanding >= 21400)
  assert.ok(dashboard.body.data.overdueCount >= 1)
  assert.equal(dashboard.body.data.openInvoiceCount, 2)

  // The overdue flag is exposed on the invoice DTO too.
  const detail = (await client.get(`/api/invoices/${overdueInv.id}`)).body.data.summary
  assert.equal(detail.overdue, true)
})

test('reports require the reports menu; notes require invoices menu', async () => {
  const { app, client, customer, issuerId } = await bootstrap()
  const inv = await issueInvoice(client, customer, issuerId)
  await client.post('/api/users').send({ displayName: 'ขาย', username: 'salesx', role: 'sales', initialPassword: 'salesx12345' })
  const sales = request.agent(app)
  await sales.post('/api/auth/login').send({ companyCode: 'FINFAST', username: 'salesx', password: 'salesx12345' })
  await sales.post('/api/auth/change-password').send({ currentPassword: 'salesx12345', newPassword: 'salesx67890' })
  assert.equal((await sales.get('/api/reports/output-vat')).status, 403)
  assert.equal((await sales.get('/api/reports/ar-aging')).status, 403)
  assert.equal((await sales.get('/api/notes')).status, 403)
  assert.equal((await sales.post('/api/notes').send({ invoiceId: inv.id, noteType: 'credit', noteDate: '2026-07-20', reason: 'x', lines: [{ description: 'x', quantity: 1, unit: 'ชิ้น', unitPrice: 1 }] })).status, 403)
})
