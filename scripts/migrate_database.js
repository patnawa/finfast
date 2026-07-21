import 'dotenv/config'
import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import pg from 'pg'
import { hashPassword } from '../server/auth.js'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const migrationsDir = path.join(root, 'database', 'migrations')
const connectionString = process.env.DATABASE_URL

if (!connectionString) throw new Error('DATABASE_URL is required. Copy .env.example to .env and configure PostgreSQL.')

const pool = new pg.Pool({
  connectionString,
  ssl: process.env.DATABASE_SSL === 'true' ? { rejectUnauthorized: true } : false,
})

const client = await pool.connect()
try {
  // Starting two application replicas at once must not let both observe a
  // migration as missing and then execute it concurrently. This session-level
  // lock is released automatically if the migrator exits or loses connection.
  await client.query("SELECT pg_advisory_lock(hashtext('finfast_schema_migrations'))")
  await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
    filename text PRIMARY KEY,
    applied_at timestamptz NOT NULL DEFAULT now()
  )`)
  // 013_secure_approval_defaults.sql originally shared its number with
  // 013_quotation_revisions.sql and was renamed to 013a. Databases migrated
  // before the rename recorded the old filename; remap it so the file is not
  // applied a second time (it would reset admin-granted approval limits).
  await client.query(`UPDATE schema_migrations SET filename='013a_secure_approval_defaults.sql'
    WHERE filename='013_secure_approval_defaults.sql'
      AND NOT EXISTS (SELECT 1 FROM schema_migrations WHERE filename='013a_secure_approval_defaults.sql')`)
  const files = (await fs.readdir(migrationsDir)).filter(name => name.endsWith('.sql')).sort()
  for (const filename of files) {
    const exists = await client.query('SELECT 1 FROM schema_migrations WHERE filename = $1', [filename])
    if (exists.rowCount) continue
    const sql = await fs.readFile(path.join(migrationsDir, filename), 'utf8')
    await client.query('BEGIN')
    try {
      await client.query(sql)
      await client.query('INSERT INTO schema_migrations(filename) VALUES ($1)', [filename])
      await client.query('COMMIT')
      console.log(`Applied ${filename}`)
    } catch (error) {
      await client.query('ROLLBACK')
      throw error
    }
  }
  const initialPassword = process.env.INITIAL_ADMIN_PASSWORD || ''
  if (initialPassword) {
    const initialEmail = (process.env.INITIAL_ADMIN_EMAIL || 'admin@finfast.local').toLowerCase()
    const initialUsername = (process.env.INITIAL_ADMIN_USERNAME || initialEmail.split('@')[0] || 'admin').toLowerCase()
    const credentials = await hashPassword(initialPassword)
    const company = await client.query("SELECT id FROM companies WHERE company_code='FINFAST'")
    if (company.rowCount) {
      await client.query(`INSERT INTO users(company_id,email,username,display_name,role,active,password_hash,password_salt,password_changed_at,password_reset_required,can_approve_quotations)
        VALUES($1,$2,$5,'ผู้ดูแลระบบ','admin',true,$3,$4,now(),true,true)
        ON CONFLICT(company_id,email) WHERE deleted_at IS NULL DO UPDATE SET
          password_hash=COALESCE(users.password_hash,EXCLUDED.password_hash),
          password_salt=COALESCE(users.password_salt,EXCLUDED.password_salt),
          password_changed_at=COALESCE(users.password_changed_at,EXCLUDED.password_changed_at),
          password_reset_required=CASE WHEN users.password_hash IS NULL THEN true ELSE users.password_reset_required END,
          username=COALESCE(users.username,EXCLUDED.username),
          can_approve_quotations=true,
          active=true`, [company.rows[0].id, initialEmail, credentials.hash, credentials.salt, initialUsername])
      console.log(`Authentication ready for ${initialEmail} (username: ${initialUsername})`)
    }
  }
} finally {
  client.release()
  await pool.end()
}
