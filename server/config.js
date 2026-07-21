import 'dotenv/config'
import { z } from 'zod'

const booleanString = z.string().default('false').transform(value => value.toLowerCase() === 'true')

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(3001),
  DATABASE_URL: z.string().min(1),
  DATABASE_SSL: booleanString,
  DB_POOL_MAX: z.coerce.number().int().min(2).max(100).default(20),
  CORS_ORIGIN: z.string().default('http://localhost:5173'),
  AUTH_COOKIE_NAME: z.string().default('finfast_session'),
  SESSION_TTL_HOURS: z.coerce.number().int().min(1).max(720).default(8),
  ONLINE_WINDOW_MINUTES: z.coerce.number().int().min(1).max(60).default(5),
  AUDIT_RETENTION_DAYS: z.coerce.number().int().min(90).max(3650).default(2555),
  COOKIE_SECURE: booleanString,
  HTTPS_ONLY: booleanString,
  PUBLIC_BASE_URL: z.string().url().default('https://sales.finfast-thailand.com'),
  TRUST_PROXY: z.string().trim().default(''),
  INITIAL_ADMIN_EMAIL: z.string().email().default('admin@finfast.local'),
  INITIAL_ADMIN_PASSWORD: z.string().default(''),
  SAP_B1_ENABLED: booleanString,
  SAP_B1_BASE_URL: z.string().default(''),
  SAP_B1_COMPANY_DB: z.string().default(''),
  SAP_B1_USERNAME: z.string().default(''),
  SAP_B1_PASSWORD: z.string().default(''),
  SAP_B1_VERIFY_TLS: z.string().default('true').transform(value => value.toLowerCase() === 'true'),
  SAP_B1_DEFAULT_TAX_CODE: z.string().default('O7'),
  SAP_B1_DEFAULT_WAREHOUSE: z.string().default('01'),
  SAP_B1_SYNC_INTERVAL_MS: z.coerce.number().int().positive().default(15000),
  LINE_CHANNEL_ACCESS_TOKEN: z.string().default(''),
})

export const config = schema.parse(process.env)

if (config.NODE_ENV === 'production') {
  if (config.DATABASE_URL.includes('change-me-before-production')) {
    throw new Error('DATABASE_URL still contains the placeholder password. Set POSTGRES_PASSWORD/DATABASE_URL before running in production.')
  }
  if (!config.COOKIE_SECURE && !config.HTTPS_ONLY) {
    // The LAN deployment intentionally serves plain HTTP, so this cannot be a
    // hard failure — but every operator reading the boot log must see it.
    console.warn('[config] WARNING: production is running without COOKIE_SECURE/HTTPS_ONLY. Session cookies are sent in cleartext; acceptable only on a trusted private network.')
  }
}
