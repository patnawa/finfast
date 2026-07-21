import 'dotenv/config'
import fs from 'node:fs/promises'
import pg from 'pg'

const connectionString = process.env.DATABASE_URL
if (!connectionString) throw new Error('DATABASE_URL is required')

const products = JSON.parse(await fs.readFile(new URL('../src/data/catalog.json', import.meta.url), 'utf8'))
const pool = new pg.Pool({ connectionString, ssl: process.env.DATABASE_SSL === 'true' ? { rejectUnauthorized: true } : false })
const client = await pool.connect()

try {
  await client.query('BEGIN')
  const company = await client.query("SELECT id FROM companies WHERE company_code = 'FINFAST'")
  if (!company.rowCount) throw new Error('Run database migrations before seeding')
  const companyId = company.rows[0].id

  for (const product of products) {
    await client.query(`
      INSERT INTO products (
        company_id, sku, name, family, category, size, pn, thickness, unit, price,
        source_document, source_page, image_path, active
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
      ON CONFLICT (company_id, sku) DO UPDATE SET
        name = EXCLUDED.name, family = EXCLUDED.family, category = EXCLUDED.category,
        size = EXCLUDED.size, pn = EXCLUDED.pn, thickness = EXCLUDED.thickness,
        unit = EXCLUDED.unit, price = EXCLUDED.price, source_document = EXCLUDED.source_document,
        source_page = EXCLUDED.source_page, image_path = EXCLUDED.image_path,
        active = EXCLUDED.active, version = products.version + 1
    `, [companyId, product.sku, product.name, product.family, product.category, product.size, product.pn, product.thickness || null, product.unit, product.price, product.sourceDocument || 'newPrice.pdf', product.sourcePage, product.image, product.active])
  }

  const user = await client.query("SELECT id FROM users WHERE company_id = $1 AND email = 'sales@finfast.local' AND deleted_at IS NULL", [companyId])
  await client.query(`
    INSERT INTO customers (company_id, customer_code, name, tax_id, phone, contact_name, address, payment_terms_days, created_by, updated_by)
    VALUES ($1, 'CUST-0001', 'ลูกค้าตัวอย่าง', NULL, NULL, NULL,
      NULL, 30, $2, $2)
    ON CONFLICT (company_id, customer_code) DO UPDATE SET name = EXCLUDED.name, phone = EXCLUDED.phone, address = EXCLUDED.address
  `, [companyId, user.rows[0]?.id || null])

  // Seeded customers are inserted directly, so advance the shared customer
  // number sequence to past the highest existing code. Without this the first
  // customer created through the app reuses CUST-0001 and hits a unique clash.
  await client.query(`
    INSERT INTO document_sequences(company_id, document_type, period, next_number)
    SELECT company_id, 'customer', 'ALL',
           max(NULLIF(regexp_replace(customer_code, '\\D', '', 'g'), '')::int) + 1
      FROM customers WHERE company_id = $1 GROUP BY company_id
    ON CONFLICT (company_id, document_type, period)
    DO UPDATE SET next_number = GREATEST(document_sequences.next_number, EXCLUDED.next_number)
  `, [companyId])

  await client.query('COMMIT')
  console.log(`Seeded ${products.length} products and initial customer`)
} catch (error) {
  await client.query('ROLLBACK')
  throw error
} finally {
  client.release()
  await pool.end()
}
