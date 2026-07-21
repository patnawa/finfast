import crypto from 'node:crypto'
import { promisify } from 'node:util'

const scryptAsync = promisify(crypto.scrypt)

export const validatePassword = password => {
  if (typeof password !== 'string' || password.length < 6 || password.length > 128) throw Object.assign(new Error('รหัสผ่านต้องมีความยาว 6-128 ตัวอักษร'), { status: 400 })
  return password
}

export const hashPassword = async password => {
  validatePassword(password)
  const salt = crypto.randomBytes(16).toString('base64')
  const hash = await scryptAsync(password, salt, 64)
  return { salt, hash: Buffer.from(hash).toString('base64') }
}

export const verifyPassword = async (password, salt, expectedHash) => {
  if (!password || !salt || !expectedHash) return false
  const actual = Buffer.from(await scryptAsync(password, salt, 64))
  const expected = Buffer.from(expectedHash, 'base64')
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected)
}

// A throwaway salt/hash to verify against when the username does not exist, so a
// wrong username costs the same scrypt work as a wrong password. Without it the
// response time tells an attacker which usernames are real.
export const decoyCredentials = {
  salt: crypto.randomBytes(16).toString('base64'),
  hash: crypto.randomBytes(64).toString('base64'),
}

export const createSessionToken = () => crypto.randomBytes(32).toString('base64url')
export const hashSessionToken = token => crypto.createHash('sha256').update(token).digest('hex')

export const parseCookies = header => Object.fromEntries(String(header || '').split(';').map(item => item.trim()).filter(Boolean).map(item => {
  const index = item.indexOf('=')
  if (index < 0) return [item, '']
  const value = item.slice(index + 1)
  try { return [item.slice(0, index), decodeURIComponent(value)] }
  catch { return [item.slice(0, index), value] }
}))

export const sessionCookie = ({ name, token = '', maxAge = 0, secure = false }) => [
  `${name}=${encodeURIComponent(token)}`,
  'Path=/',
  'HttpOnly',
  'SameSite=Lax',
  `Max-Age=${Math.max(0, Math.floor(maxAge))}`,
  secure ? 'Secure' : null,
].filter(Boolean).join('; ')
