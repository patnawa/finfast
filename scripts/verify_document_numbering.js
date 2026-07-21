import 'dotenv/config'
import crypto from 'node:crypto'
import pg from 'pg'

const connectionString = process.env.DATABASE_URL
if (!connectionString) throw new Error('DATABASE_URL is required')

const pool = new pg.Pool({ connectionString, max: 25 })
const companyCode = `NUM-${crypto.randomUUID().slice(0, 8).toUpperCase()}`
let companyId

try {
  const company = await pool.query(`INSERT INTO companies(company_code,legal_name,quote_prefix) VALUES($1,'Document Number Concurrency Test','TQ') RETURNING id`, [companyCode])
  companyId = company.rows[0].id
  const issued = await Promise.all(Array.from({ length: 20 }, async () => {
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      const result = await client.query(`SELECT * FROM issue_quotation_number($1,DATE '2026-07-15')`, [companyId])
      await client.query('COMMIT')
      return result.rows[0]
    } catch (error) {
      await client.query('ROLLBACK')
      throw error
    } finally {
      client.release()
    }
  }))
  const sequenceNumbers = issued.map(item => Number(item.sequence_number)).sort((a, b) => a - b)
  const documentNumbers = issued.map(item => item.document_number)
  const expected = Array.from({ length: 20 }, (_, index) => index + 1)
  if (new Set(documentNumbers).size !== documentNumbers.length) throw new Error('Duplicate document number detected')
  if (sequenceNumbers.some((number, index) => number !== expected[index])) throw new Error(`Non-consecutive sequence: ${sequenceNumbers.join(',')}`)
  console.log(JSON.stringify({ concurrentRequests: issued.length, uniqueDocuments: new Set(documentNumbers).size, first: documentNumbers.sort()[0], last: documentNumbers.sort().at(-1), sequenceNumbers }))
} finally {
  if (companyId) {
    await pool.query('DELETE FROM document_sequences WHERE company_id=$1', [companyId])
    await pool.query('DELETE FROM companies WHERE id=$1', [companyId])
  }
  await pool.end()
}
