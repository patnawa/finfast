import pg from 'pg'
import { config } from './config.js'

pg.types.setTypeParser(20, Number)
// Keep PostgreSQL NUMERIC values as strings. Converting them globally to IEEE-754
// numbers can silently round money and approval limits before an API boundary has
// a chance to choose the appropriate representation.

export const pool = new pg.Pool({
  connectionString: config.DATABASE_URL,
  ssl: config.DATABASE_SSL ? { rejectUnauthorized: true } : false,
  max: config.DB_POOL_MAX,
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 5_000,
})

pool.on('error', error => console.error('Unexpected PostgreSQL pool error', error))

export const database = {
  query: (text, params) => pool.query(text, params),
  async transaction(work) {
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      const result = await work(client)
      await client.query('COMMIT')
      return result
    } catch (error) {
      await client.query('ROLLBACK')
      throw error
    } finally {
      client.release()
    }
  },
}

export const closeDatabase = () => pool.end()
