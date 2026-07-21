export const MENU_IDS = [
  'dashboard', 'quotes', 'invoices', 'receipts', 'purchases', 'reports', 'customers', 'catalog', 'shipping', 'import',
  'approvals', 'history', 'users', 'login-activity', 'audit', 'company', 'settings',
]

export const ROLE_MENU_ACCESS = {
  admin: [...MENU_IDS],
  manager: [
    'dashboard', 'quotes', 'invoices', 'receipts', 'purchases', 'reports', 'customers', 'catalog', 'shipping', 'import',
    'approvals', 'history', 'users', 'login-activity', 'company',
  ],
  sales: ['dashboard', 'quotes', 'customers', 'catalog', 'shipping', 'history'],
  viewer: ['dashboard', 'customers', 'catalog', 'history'],
}

export const effectiveMenuPermissions = row => {
  const roleDefaults = ROLE_MENU_ACCESS[row?.role] || ['dashboard']
  if (row?.role === 'admin' || !Array.isArray(row?.menu_permissions)) return [...roleDefaults]
  const selected = new Set(row.menu_permissions)
  selected.add('dashboard')
  return roleDefaults.filter(page => selected.has(page))
}

export const normalizeMenuPermissions = (role, pages) => {
  if (role === 'admin') return null
  if (pages === undefined || pages === null) return null
  const roleDefaults = ROLE_MENU_ACCESS[role] || ['dashboard']
  const selected = new Set(pages)
  if (!selected.has('dashboard')) {
    throw Object.assign(new Error('ต้องเปิดเมนูภาพรวมอย่างน้อย 1 เมนูสำหรับผู้ใช้ทุกคน'), { status: 400 })
  }
  const invalid = [...selected].filter(page => !roleDefaults.includes(page))
  if (invalid.length) {
    throw Object.assign(new Error(`บทบาทนี้ไม่สามารถใช้เมนู: ${invalid.join(', ')}`), { status: 400 })
  }
  return roleDefaults.filter(page => selected.has(page))
}
