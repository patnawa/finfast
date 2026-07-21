import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import { PGlite } from '@electric-sql/pglite'
import { createOutboxWorker } from './outbox-worker.js'

const createTestDatabase = async () => {
  const pg = new PGlite()
  const migrationsDir = path.resolve(new URL('../../database/migrations', import.meta.url).pathname.replace(/^\/(.:)/, '$1'))
  const files = (await fs.readdir(migrationsDir)).filter(name => name.endsWith('.sql')).sort()
  for (const filename of files) {
    const sql = (await fs.readFile(path.join(migrationsDir, filename), 'utf8')).replace('CREATE EXTENSION IF NOT EXISTS pgcrypto;', '')
    await pg.exec(sql)
  }
  const query = async (text, params) => {
    const result = await pg.query(text, params)
    return { ...result, rowCount: result.rows.length || result.affectedRows || 0 }
  }
  return {
    pg,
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

const seedQuotation = async db => {
  const company = await db.query('SELECT id FROM companies LIMIT 1')
  const companyId = company.rows[0].id
  const user = await db.query('SELECT id FROM users LIMIT 1')
  const customer = await db.query(
    `INSERT INTO customers(company_id,customer_code,name,created_by,updated_by) VALUES($1,'CUST-9001','ลูกค้าทดสอบ SAP',$2,$2) RETURNING *`,
    [companyId, user.rows[0].id],
  )
  const issuer = await db.query('SELECT id FROM issuer_companies LIMIT 1')
  const quotation = await db.query(
    `INSERT INTO quotations(company_id,issuer_company_id,issuer_snapshot,quote_number,base_quote_number,customer_id,quote_date,valid_until,subtotal,discount_total,tax_rate,tax_total,grand_total,sales_person_name,created_by,updated_by)
     VALUES($1,$2,$5,'QT-OUTBOX-1','QT-OUTBOX-1',$3,CURRENT_DATE,CURRENT_DATE+7,100,0,7,7,107,'ผู้ทดสอบ',$4,$4) RETURNING *`,
    [companyId, issuer.rows[0].id, customer.rows[0].id, user.rows[0].id, { legalName: 'บริษัททดสอบ' }],
  )
  await db.query(
    `INSERT INTO quotation_items(quotation_id,line_no,description,quantity,unit,unit_price) VALUES($1,1,'ท่อทดสอบ',1,'เมตร',100)`,
    [quotation.rows[0].id],
  )
  const event = await db.query(
    `INSERT INTO integration_outbox(company_id,aggregate_type,aggregate_id,event_type,payload) VALUES($1,'quotation',$2,'quotation.sap.create','{}') RETURNING *`,
    [companyId, quotation.rows[0].id],
  )
  return { companyId, quotationId: quotation.rows[0].id, eventId: event.rows[0].id }
}

test('a quotation already carrying a DocEntry is never created in SAP twice', async () => {
  const { pg, db } = await createTestDatabase()
  const { quotationId } = await seedQuotation(db)
  // Simulate the dangerous state: SAP created the document but the run that would
  // have marked the event completed did not finish.
  await db.query(`UPDATE quotations SET sap_doc_entry=4321, sap_doc_num=99 WHERE id=$1`, [quotationId])

  let createCalls = 0
  const sap = {
    enabled: true,
    upsertBusinessPartner: async () => ({ cardCode: 'C0001' }),
    createQuotation: async () => { createCalls += 1; return { DocEntry: 1, DocNum: 1 } },
  }
  const worker = createOutboxWorker({ db, sap, logger: { error: () => {} } })
  await worker.tick()

  assert.equal(createCalls, 0, 'must not create a second SAP document')
  const event = await db.query('SELECT status FROM integration_outbox LIMIT 1')
  assert.equal(event.rows[0].status, 'completed')
  await pg.close()
})

test('a failing event records its retry state instead of looping forever', async () => {
  const { pg, db } = await createTestDatabase()
  await seedQuotation(db)
  const sap = {
    enabled: true,
    upsertBusinessPartner: async () => ({ cardCode: 'C0001' }),
    createQuotation: async () => { throw new Error('SAP Service Layer unreachable') },
  }
  const worker = createOutboxWorker({ db, sap, logger: { error: () => {} } })
  await worker.tick()

  const event = await db.query('SELECT status,attempt_count,last_error,next_attempt_at FROM integration_outbox LIMIT 1')
  assert.equal(event.rows[0].status, 'failed')
  assert.equal(event.rows[0].attempt_count, 1, 'the attempt must be counted, not rolled back')
  assert.match(event.rows[0].last_error, /unreachable/)
  assert.ok(new Date(event.rows[0].next_attempt_at) > new Date(), 'retry must be backed off, not immediate')
  const quotation = await db.query('SELECT sap_sync_status,sap_error FROM quotations LIMIT 1')
  assert.equal(quotation.rows[0].sap_sync_status, 'failed')
  await pg.close()
})

test('a SQL failure inside the work still records the attempt', async () => {
  const { pg, db } = await createTestDatabase()
  await seedQuotation(db)
  // Writing the retry bookkeeping inside the work transaction used to abort with
  // 25P02 here, rolling back attempt_count so the event retried every tick.
  const sap = {
    enabled: true,
    upsertBusinessPartner: async () => ({ cardCode: 'C0001' }),
    createQuotation: async () => {
      await db.query('SELECT * FROM this_table_does_not_exist').catch(error => { throw error })
      return { DocEntry: 1, DocNum: 1 }
    },
  }
  const worker = createOutboxWorker({ db, sap, logger: { error: () => {} } })
  await worker.tick()

  const event = await db.query('SELECT status,attempt_count,last_error FROM integration_outbox LIMIT 1')
  assert.equal(event.rows[0].status, 'failed')
  assert.equal(event.rows[0].attempt_count, 1)
  assert.ok(event.rows[0].last_error, 'the error must be persisted')
  await pg.close()
})
