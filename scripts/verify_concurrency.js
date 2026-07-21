import pg from 'pg'
import { createSessionToken, hashSessionToken } from '../server/auth.js'

const baseUrl = process.env.APP_BASE_URL || 'http://localhost:5000'
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 45 })
const user = await pool.query("SELECT id FROM users WHERE role='admin' AND active=true AND deleted_at IS NULL LIMIT 1")
if (!user.rowCount) throw new Error('No active admin is available for verification')

const token = createSessionToken()
const tokenHash = hashSessionToken(token)
await pool.query("INSERT INTO user_sessions(user_id,token_hash,expires_at,user_agent) VALUES($1,$2,now()+interval '15 minutes','concurrency-verification')", [user.rows[0].id, tokenHash])

const endpoints = ['dashboard', 'quotations?limit=20', 'products?limit=50', 'users']
const total = Number(process.env.LOAD_REQUESTS || 400)
const concurrency = Number(process.env.LOAD_CONCURRENCY || 50)
const times = []
const statuses = {}
let next = 0
const started = Date.now()

async function worker() {
  while (next < total) {
    const index = next++
    const requestStarted = Date.now()
    try {
      const response = await fetch(`${baseUrl}/api/${endpoints[index % endpoints.length]}`, { headers: { authorization: `Bearer ${token}` } })
      await response.arrayBuffer()
      statuses[response.status] = (statuses[response.status] || 0) + 1
      times.push(Date.now() - requestStarted)
    } catch {
      statuses.networkError = (statuses.networkError || 0) + 1
    }
  }
}

try {
  await Promise.all(Array.from({ length: concurrency }, worker))
  times.sort((a, b) => a - b)
  const elapsedMs = Date.now() - started
  console.log(JSON.stringify({
    total, concurrency, statuses, elapsedMs,
    requestsPerSecond: Math.round(total * 1000 / elapsedMs),
    averageMs: Math.round(times.reduce((sum, value) => sum + value, 0) / times.length),
    p95Ms: times[Math.floor(times.length * 0.95)] || 0,
    maxMs: times.at(-1) || 0,
  }))
} finally {
  await pool.query('DELETE FROM user_sessions WHERE token_hash=$1', [tokenHash])
  await pool.end()
}
