import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import { PGlite } from '@electric-sql/pglite'

test('PostgreSQL migration creates the core quotation schema', async () => {
  const db = new PGlite()
  const migrationsDir = path.resolve(new URL('../database/migrations', import.meta.url).pathname.replace(/^\/(.:)/, '$1'))
  const files = (await fs.readdir(migrationsDir)).filter(name => name.endsWith('.sql')).sort()
  for (const filename of files) {
    if (filename === '005_customer_sequence_repair.sql') {
      const seededCompany = await db.query("SELECT id FROM companies WHERE company_code='FINFAST'")
      await db.query("INSERT INTO customers(company_id,customer_code,name) VALUES($1,'CUST-0001','Seeded customer')", [seededCompany.rows[0].id])
    }
    const sql = (await fs.readFile(path.join(migrationsDir, filename), 'utf8')).replace('CREATE EXTENSION IF NOT EXISTS pgcrypto;', '')
    await db.exec(sql)
  }

  const tables = await db.query(`SELECT table_name FROM information_schema.tables WHERE table_schema='public'`)
  const names = new Set(tables.rows.map(row => row.table_name))
  for (const required of ['customers', 'products', 'shipping_rates', 'issuer_companies', 'document_assets', 'quotations', 'quotation_items', 'integration_outbox', 'audit_logs', 'user_sessions', 'approval_settings', 'quotation_approval_decisions']) {
    assert.ok(names.has(required), `missing table ${required}`)
  }

  const company = await db.query("SELECT id FROM companies WHERE company_code='FINFAST'")
  assert.equal(company.rows.length, 1)
  const companyColumns = await db.query("SELECT column_name FROM information_schema.columns WHERE table_name='companies'")
  const companyColumnNames = new Set(companyColumns.rows.map(row => row.column_name))
  for (const required of ['website', 'quotation_footer', 'version']) assert.ok(companyColumnNames.has(required), `missing company column ${required}`)
  const userColumns = await db.query("SELECT column_name FROM information_schema.columns WHERE table_name='users'")
  const userColumnNames = new Set(userColumns.rows.map(row => row.column_name))
  for (const required of ['password_hash', 'password_salt', 'password_reset_required', 'last_seen_at', 'locked_until', 'can_approve_quotations', 'quotation_approval_limit', 'can_bypass_quotation_approval', 'menu_permissions']) assert.ok(userColumnNames.has(required), `missing user column ${required}`)
  const approvalSettingColumns = await db.query("SELECT column_name FROM information_schema.columns WHERE table_name='approval_settings'")
  const approvalSettingColumnNames = new Set(approvalSettingColumns.rows.map(row => row.column_name))
  assert.ok(approvalSettingColumnNames.has('approval_required_from'), 'missing approval setting column approval_required_from')
  const productPriceColumn = await db.query("SELECT is_nullable FROM information_schema.columns WHERE table_name='products' AND column_name='price'")
  assert.equal(productPriceColumn.rows[0].is_nullable, 'YES')

  const companyId = company.rows[0].id
  await db.query("INSERT INTO products(company_id,sku,name,unit,price) VALUES($1,'NO-PRICE','Catalog item without a source price','ชิ้น',NULL)", [companyId])
  const issuerCompanies = await db.query('SELECT * FROM issuer_companies WHERE tenant_company_id=$1', [companyId])
  assert.equal(issuerCompanies.rows.length, 1)
  assert.equal(issuerCompanies.rows[0].is_default, true)
  assert.ok(Object.hasOwn(issuerCompanies.rows[0], 'logo_asset_id'))
  const quotationColumns = await db.query("SELECT column_name FROM information_schema.columns WHERE table_name='quotations'")
  const quotationColumnNames = new Set(quotationColumns.rows.map(row => row.column_name))
  for (const required of ['issuer_company_id', 'issuer_snapshot', 'customer_snapshot', 'shipping_rate_id', 'shipping_snapshot', 'shipping_amount', 'sales_person_title', 'submitted_at', 'submitted_by', 'approved_at', 'approved_by', 'approval_bypass', 'tax_inclusive', 'idempotency_key', 'idempotency_request_hash']) assert.ok(quotationColumnNames.has(required), `missing quotation column ${required}`)
  const quotationItemColumns = await db.query("SELECT column_name FROM information_schema.columns WHERE table_name='quotation_items'")
  const quotationItemColumnNames = new Set(quotationItemColumns.rows.map(row => row.column_name))
  for (const required of ['gross_amount', 'discount_amount', 'product_version', 'price_override_reason', 'line_total']) assert.ok(quotationItemColumnNames.has(required), `missing quotation item column ${required}`)
  const customerColumns = await db.query("SELECT column_name FROM information_schema.columns WHERE table_name='customers'")
  const customerColumnNames = new Set(customerColumns.rows.map(row => row.column_name))
  for (const required of ['active', 'archived_at', 'archived_by', 'archive_reason']) assert.ok(customerColumnNames.has(required), `missing customer column ${required}`)
  const nextCustomer = await db.query(`INSERT INTO document_sequences(company_id,document_type,period,next_number) VALUES($1,'customer','ALL',2) ON CONFLICT(company_id,document_type,period) DO UPDATE SET next_number=document_sequences.next_number+1,updated_at=now() RETURNING next_number-1 current_number`, [companyId])
  assert.equal(nextCustomer.rows[0].current_number, 2)
  const issued = await Promise.all(
    Array.from({ length: 25 }, () =>
      db.query("SELECT * FROM issue_quotation_number($1, $2::date)", [companyId, '2026-07-15']),
    ),
  )
  const documents = issued.map(result => result.rows[0])
  const sequenceNumbers = documents.map(document => document.sequence_number).sort((a, b) => a - b)

  assert.deepEqual(sequenceNumbers, Array.from({ length: 25 }, (_, index) => index + 1))
  assert.equal(new Set(documents.map(document => document.document_number)).size, 25)
  assert.ok(documents.some(document => document.document_number === 'QT-6907-0001'))
  assert.ok(documents.some(document => document.document_number === 'QT-6907-0025'))

  await db.close()
})
