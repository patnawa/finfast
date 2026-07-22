import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import request from 'supertest'
import { PGlite } from '@electric-sql/pglite'
import { createApp } from './app.js'
import { hashPassword } from './auth.js'
import { isValidThaiTaxId, buildGeneralJournal } from './accounting.js'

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

const testConfig = { NODE_ENV: 'test', CORS_ORIGIN: 'http://localhost', SAP_B1_BASE_URL: '', AUTH_COOKIE_NAME: 'finfast_insp_session', SESSION_TTL_HOURS: 8, ONLINE_WINDOW_MINUTES: 5, LINE_CHANNEL_ACCESS_TOKEN: '' }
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
const issueInv = async (client, customer, issuerId, o) => {
  const c = await client.post('/api/invoices').send(invPayload(customer, issuerId, o))
  const i = await client.post(`/api/invoices/${c.body.data.id}/issue`)
  return i.body.data
}

test('thai tax-id checksum: valid vs invalid vs non-13-digit', () => {
  assert.equal(isValidThaiTaxId('0994000617721').valid, true)   // real-format valid check digit
  assert.equal(isValidThaiTaxId('0105550001111').valid, false)  // wrong check digit
  assert.equal(isValidThaiTaxId('').valid, true)                // empty allowed
  assert.equal(isValidThaiTaxId('TAX-FOREIGN').valid, true)     // non-13-digit left alone
  assert.equal(isValidThaiTaxId('0994000617721').checked, true)
})

test('period close blocks new documents; settlement across a closed period still posts; reopen unlocks', async () => {
  const { client, customer, issuerId } = await bootstrap()
  const inv = await issueInv(client, customer, issuerId, { invoiceDate: '2026-07-10' })
  assert.ok(inv.summary?.number || inv.number)

  const close = await client.post('/api/accounting-periods/close').send({ year: 2026, month: 7, note: 'ยื่น ภ.พ.30 แล้ว' })
  assert.equal(close.status, 201)
  assert.equal(close.body.data.status, 'closed')

  // A new invoice dated in the closed month is rejected.
  const blocked = await client.post('/api/invoices').send(invPayload(customer, issuerId, { invoiceDate: '2026-07-25' }))
  assert.equal(blocked.status, 409)
  assert.equal(blocked.body.error, 'accounting_period_closed')

  // But a payment received in an OPEN month still settles the closed-month invoice.
  const receipt = await client.post('/api/receipts').send({ invoiceId: inv.id, receiptDate: '2026-08-05', appliedAmount: '10700', paymentMethod: 'transfer' })
  assert.equal(receipt.status, 201)
  const paid = (await client.get(`/api/invoices/${inv.id}`)).body.data.summary
  assert.equal(paid.status, 'paid')

  // Reopen restores the ability to post in that month.
  const reopen = await client.post('/api/accounting-periods/reopen').send({ year: 2026, month: 7 })
  assert.equal(reopen.status, 200)
  assert.equal(reopen.body.data.status, 'open')
  const ok = await client.post('/api/invoices').send(invPayload(customer, issuerId, { invoiceDate: '2026-07-26' }))
  assert.equal(ok.status, 201)
})

test('audit trail is a verifiable hash chain', async () => {
  const { client } = await bootstrap()
  const res = await client.get('/api/reports/audit-integrity')
  assert.equal(res.status, 200)
  assert.equal(res.body.data.ok, true)
  assert.ok(res.body.data.totalEntries > 0, 'activity produced audit entries')
  assert.equal(res.body.data.breaks.length, 0)
})

test('withholding-tax rate is validated against the statutory preset', async () => {
  const { client } = await bootstrap()
  const presets = await client.get('/api/wht-rate-presets')
  assert.equal(presets.status, 200)
  const service = presets.body.data.find(p => p.label === 'ค่าบริการ')
  assert.equal(service.rate, 3)

  const supplier = (await client.post('/api/suppliers').send({ name: 'ผู้ให้บริการ จำกัด', taxId: '0994000617721' })).body.data
  const base = { supplierId: supplier.id, certDate: '2026-07-15', taxForm: 'pnd53', baseAmount: '10000' }

  const wrong = await client.post('/api/wht-certificates').send({ ...base, incomeType: 'ค่าบริการ', whtRate: '5' })
  assert.equal(wrong.status, 400)
  assert.equal(wrong.body.error, 'invalid_wht_rate')

  const right = await client.post('/api/wht-certificates').send({ ...base, incomeType: 'ค่าบริการ', whtRate: '3' })
  assert.equal(right.status, 201)
  assert.equal(right.body.data.whtAmount, 300)

  // A custom (non-preset) income type keeps its free rate.
  const custom = await client.post('/api/wht-certificates').send({ ...base, incomeType: 'ค่าอื่นๆ เฉพาะกิจ', whtRate: '7' })
  assert.equal(custom.status, 201)
})

test('general journal export is balanced (debits equal credits) and downloads as CSV', async () => {
  const { client, customer, issuerId } = await bootstrap()
  const inv = await issueInv(client, customer, issuerId, { invoiceDate: '2026-07-10' })
  await client.post('/api/receipts').send({ invoiceId: inv.id, receiptDate: '2026-07-12', appliedAmount: '10700', paymentMethod: 'cash' })

  const gl = await client.get('/api/reports/gl-journal').query({ dateFrom: '2026-07-01', dateTo: '2026-07-31' })
  assert.equal(gl.status, 200)
  assert.equal(gl.body.balanced, true)
  assert.equal(gl.body.totals.debit, gl.body.totals.credit)
  assert.ok(gl.body.data.length >= 5, 'invoice (3 legs) + receipt (2 legs)')

  const csv = await client.get('/api/reports/gl-journal.csv').query({ dateFrom: '2026-07-01', dateTo: '2026-07-31' })
  assert.equal(csv.status, 200)
  assert.match(csv.headers['content-type'], /text\/csv/)
  assert.match(csv.text, /รหัสบัญชี/)
})

test('journal builder keeps every entry balanced across all document types', () => {
  const lines = buildGeneralJournal({
    invoices: [{ tax_date: '2026-07-01', invoice_number: 'INV-1', tax_total: '7', grand_total: '107', party_name: 'A' }],
    notes: [{ tax_date: '2026-07-02', note_number: 'CN-1', note_type: 'credit', tax_total: '0.70', grand_total: '10.70', party_name: 'A' }],
    receipts: [{ receipt_date: '2026-07-03', receipt_number: 'RE-1', applied_amount: '107', withholding_tax_amount: '3', party_name: 'A' }],
    bills: [{ bill_date: '2026-07-04', bill_number: 'B-1', tax_total: '14', grand_total: '214', party_name: 'S' }],
    whts: [{ cert_date: '2026-07-05', cert_number: 'W-1', income_type: 'ค่าบริการ', wht_amount: '6', party_name: 'S' }],
  })
  const byDoc = {}
  for (const l of lines) {
    byDoc[l.docNumber] = byDoc[l.docNumber] || { d: 0, c: 0 }
    byDoc[l.docNumber].d += Number(l.debit)
    byDoc[l.docNumber].c += Number(l.credit)
  }
  for (const [doc, { d, c }] of Object.entries(byDoc)) {
    assert.ok(Math.abs(d - c) < 0.005, `${doc} debits ${d} must equal credits ${c}`)
  }
})

test('output-VAT (ภ.พ.30) flags missing and invalid buyer tax IDs and foots on the tax point', async () => {
  const { client, customer, issuerId } = await bootstrap()
  // customer taxId 0105550001111 fails the checksum → should be flagged invalid.
  await issueInv(client, customer, issuerId, { invoiceDate: '2026-06-28', taxDate: '2026-07-02' })
  const vat = await client.get('/api/reports/output-vat').query({ dateFrom: '2026-07-01', dateTo: '2026-07-31' })
  assert.equal(vat.status, 200)
  // The invoice was ISSUED on 28 Jun but its tax point is 2 Jul → appears in July.
  assert.equal(vat.body.summary.count, 1, 'tax point drives the period, not the issue date')
  assert.equal(vat.body.summary.invalidTaxIdCount, 1)
  assert.equal(vat.body.data[0].taxIdInvalid, true)
})
