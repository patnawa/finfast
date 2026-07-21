import test from 'node:test'
import assert from 'node:assert/strict'
import { effectiveMenuPermissions, MENU_IDS, normalizeMenuPermissions, ROLE_MENU_ACCESS } from './menu-permissions.js'

test('menu permissions fall back to role defaults and keep role ordering', () => {
  assert.deepEqual(effectiveMenuPermissions({ role: 'admin', menu_permissions: ['dashboard'] }), MENU_IDS)
  assert.deepEqual(effectiveMenuPermissions({ role: 'sales' }), ROLE_MENU_ACCESS.sales)
  assert.deepEqual(effectiveMenuPermissions({ role: 'sales', menu_permissions: ['history', 'dashboard'] }), ['dashboard', 'history'])
  assert.deepEqual(normalizeMenuPermissions('sales', ['history', 'dashboard']), ['dashboard', 'history'])
})

test('menu permissions cannot remove dashboard or grant another role menu', () => {
  assert.throws(() => normalizeMenuPermissions('sales', ['quotes']), error => error.status === 400)
  assert.throws(() => normalizeMenuPermissions('sales', ['dashboard', 'audit']), error => error.status === 400)
  assert.equal(normalizeMenuPermissions('admin', ['dashboard']), null)
})
