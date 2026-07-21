import test from 'node:test'
import assert from 'node:assert/strict'
import request from 'supertest'
import { createApp } from './app.js'

const stubDb = {
  query: async () => ({ rows: [], rowCount: 0 }),
  transaction: async () => { throw new Error('unexpected transaction') },
}

const buildApp = overrides => createApp({
  db: stubDb,
  sap: { enabled: false, testConnection: async () => ({ connected: false }) },
  config: {
    NODE_ENV: 'test',
    CORS_ORIGIN: 'http://localhost:5173',
    PUBLIC_BASE_URL: 'https://sales.finfast-thailand.com',
    SAP_B1_BASE_URL: '',
    AUTH_COOKIE_NAME: 'finfast_test_session',
    SESSION_TTL_HOURS: 8,
    ONLINE_WINDOW_MINUTES: 5,
    ...overrides,
  },
})

test('state-changing request from a foreign origin is rejected before any handler', async () => {
  const response = await request(buildApp())
    .post('/api/auth/login')
    .set('Origin', 'https://evil.example')
    .send({ companyCode: 'FINFAST', username: 'admin', password: 'secret123' })
  assert.equal(response.status, 403)
})

test('state-changing request from a CORS-allowed origin passes the CSRF check', async () => {
  const response = await request(buildApp())
    .post('/api/auth/login')
    .set('Origin', 'http://localhost:5173')
    .send({})
  // Reaches the login handler and fails zod validation instead of the CSRF 403.
  assert.equal(response.status, 400)
})

test('state-changing request from the public base URL origin passes the CSRF check', async () => {
  const response = await request(buildApp())
    .post('/api/auth/login')
    .set('Origin', 'https://sales.finfast-thailand.com')
    .send({})
  assert.equal(response.status, 400)
})

test('same-origin request passes the CSRF check whatever CORS_ORIGIN says', async () => {
  const response = await request(buildApp({ CORS_ORIGIN: 'http://somewhere-else.local' }))
    .post('/api/auth/login')
    .set('Host', 'app.local')
    .set('Origin', 'http://app.local')
    .send({})
  assert.equal(response.status, 400)
})

test('request without an Origin header is not subject to the CSRF check', async () => {
  const response = await request(buildApp())
    .post('/api/auth/login')
    .send({})
  assert.equal(response.status, 400)
})

test('read-only request with a foreign origin is still served', async () => {
  const response = await request(buildApp())
    .get('/api/health')
    .set('Origin', 'https://evil.example')
  assert.equal(response.status, 200)
})
