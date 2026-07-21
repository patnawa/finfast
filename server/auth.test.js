import test from 'node:test'
import assert from 'node:assert/strict'
import { parseCookies } from './auth.js'

test('malformed percent-encoding in cookies does not crash authentication', () => {
  assert.deepEqual(parseCookies('finfast_session=%E0%A4%A; theme=large'), {
    finfast_session: '%E0%A4%A',
    theme: 'large',
  })
})
