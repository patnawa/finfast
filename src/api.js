let unauthorizedHandler = null

export const setUnauthorizedHandler = handler => { unauthorizedHandler = handler }

const request = async (path, options = {}) => {
  const response = await fetch(`/api${path}`, {
    ...options,
    credentials: 'include',
    headers: { 'content-type': 'application/json', ...(options.headers || {}) },
  })
  const payload = await response.json().catch(() => ({}))
  if (!response.ok) {
    const error = new Error(payload.message || `API error ${response.status}`)
    error.status = response.status
    error.code = payload.error
    error.details = payload.details
    if (response.status === 401 && path !== '/auth/login') unauthorizedHandler?.()
    throw error
  }
  return payload
}

export const api = {
  health: () => request('/health'),
  login: credentials => request('/auth/login', { method: 'POST', body: JSON.stringify(credentials) }),
  me: () => request('/auth/me'),
  logout: () => request('/auth/logout', { method: 'POST' }),
  changePassword: payload => request('/auth/change-password', { method: 'POST', body: JSON.stringify(payload) }),
  dashboard: () => request('/dashboard'),
  company: () => request('/company'),
  updateCompany: company => request('/company', { method: 'PATCH', body: JSON.stringify(company) }),
  issuerCompanies: () => request('/issuer-companies'),
  createIssuerCompany: company => request('/issuer-companies', { method: 'POST', body: JSON.stringify(company) }),
  updateIssuerCompany: (id, company) => request(`/issuer-companies/${id}`, { method: 'PATCH', body: JSON.stringify(company) }),
  customers: (search = '', status = 'active') => request(`/customers?limit=500&status=${encodeURIComponent(status)}&search=${encodeURIComponent(search)}`),
  createCustomer: customer => request('/customers', { method: 'POST', body: JSON.stringify(customer) }),
  updateCustomer: (id, customer) => request(`/customers/${id}`, { method: 'PATCH', body: JSON.stringify(customer) }),
  updateCustomerStatus: (id, active, reason, version) => request(`/customers/${id}/status`, { method: 'PATCH', body: JSON.stringify({ active, reason, version }) }),
  customerHistory: id => request(`/customers/${id}/history`),
  users: (search = '') => request(`/users?search=${encodeURIComponent(search)}`),
  createUser: user => request('/users', { method: 'POST', body: JSON.stringify(user) }),
  updateUser: (id, changes) => request(`/users/${id}`, { method: 'PATCH', body: JSON.stringify(changes) }),
  deleteUser: id => request(`/users/${id}`, { method: 'DELETE' }),
  resetUserPassword: (id, newPassword) => request(`/users/${id}/reset-password`, { method: 'POST', body: JSON.stringify({ newPassword }) }),
  products: () => request('/products?limit=10000'),
  createProduct: product => request('/products', { method: 'POST', body: JSON.stringify(product) }),
  shippingRates: (status = 'active') => request(`/shipping-rates?status=${encodeURIComponent(status)}`),
  createShippingRate: rate => request('/shipping-rates', { method: 'POST', body: JSON.stringify(rate) }),
  updateShippingRate: (id, rate) => request(`/shipping-rates/${id}`, { method: 'PATCH', body: JSON.stringify(rate) }),
  quotations: (params = {}) => request(`/quotations?${new URLSearchParams({ limit: 100, ...params }).toString()}`),
  quotation: id => request(`/quotations/${id}`),
  logQuotationEvent: (id, event) => request(`/quotations/${id}/events`, { method: 'POST', body: JSON.stringify({ event }) }),
  createPdfDownload: payload => request('/pdf-downloads', { method: 'POST', body: JSON.stringify(payload) }),
  createXlsxDownload: payload => request('/xlsx-downloads', { method: 'POST', body: JSON.stringify(payload) }),
  quotationHistory: id => request(`/quotations/${id}/history`),
  createQuotation: quotation => {
    const idempotencyKey = quotation.idempotencyKey || globalThis.crypto?.randomUUID?.()
    const payload = idempotencyKey ? { ...quotation, idempotencyKey } : quotation
    return request('/quotations', {
      method: 'POST',
      headers: idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : undefined,
      body: JSON.stringify(payload),
    })
  },
  updateQuotation: (id, quotation) => request(`/quotations/${id}`, { method: 'PATCH', body: JSON.stringify(quotation) }),
  createQuotationRevision: id => request(`/quotations/${id}/revisions`, { method: 'POST' }),
  submitQuotation: (id, options = {}) => request(`/quotations/${id}/submit`, { method: 'POST', body: JSON.stringify(options) }),
  approvalSettings: () => request('/approval-settings'),
  updateApprovalSettings: settings => request('/approval-settings', { method: 'PATCH', body: JSON.stringify(settings) }),
  approvals: () => request('/approvals'),
  decideQuotation: (id, decision, note) => request(`/quotations/${id}/approval-decisions`, { method: 'POST', body: JSON.stringify({ decision, note }) }),
  updateQuotationStatus: (id, status, note) => request(`/quotations/${id}/status`, { method: 'PATCH', body: JSON.stringify({ status, note }) }),
  searchProducts: (search = '') => request(`/products?limit=50&search=${encodeURIComponent(search)}`),
  invoices: (params = {}) => request(`/invoices?${new URLSearchParams({ limit: 100, ...params }).toString()}`),
  invoice: id => request(`/invoices/${id}`),
  invoiceHistory: id => request(`/invoices/${id}/history`),
  logInvoiceEvent: (id, event) => request(`/invoices/${id}/events`, { method: 'POST', body: JSON.stringify({ event }) }),
  createInvoice: invoice => {
    const idempotencyKey = invoice.idempotencyKey || globalThis.crypto?.randomUUID?.()
    const payload = idempotencyKey ? { ...invoice, idempotencyKey } : invoice
    return request('/invoices', {
      method: 'POST',
      headers: idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : undefined,
      body: JSON.stringify(payload),
    })
  },
  updateInvoice: (id, invoice) => request(`/invoices/${id}`, { method: 'PATCH', body: JSON.stringify(invoice) }),
  issueInvoice: id => request(`/invoices/${id}/issue`, { method: 'POST' }),
  voidInvoice: (id, reason) => request(`/invoices/${id}/void`, { method: 'POST', body: JSON.stringify({ reason }) }),
  receipts: (params = {}) => request(`/receipts?${new URLSearchParams({ limit: 100, ...params }).toString()}`),
  receipt: id => request(`/receipts/${id}`),
  receiptHistory: id => request(`/receipts/${id}/history`),
  logReceiptEvent: (id, event) => request(`/receipts/${id}/events`, { method: 'POST', body: JSON.stringify({ event }) }),
  createReceipt: receipt => {
    const idempotencyKey = receipt.idempotencyKey || globalThis.crypto?.randomUUID?.()
    const payload = idempotencyKey ? { ...receipt, idempotencyKey } : receipt
    return request('/receipts', {
      method: 'POST',
      headers: idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : undefined,
      body: JSON.stringify(payload),
    })
  },
  voidReceipt: (id, reason) => request(`/receipts/${id}/void`, { method: 'POST', body: JSON.stringify({ reason }) }),
  notes: (params = {}) => request(`/notes?${new URLSearchParams({ limit: 100, ...params }).toString()}`),
  note: id => request(`/notes/${id}`),
  noteHistory: id => request(`/notes/${id}/history`),
  logNoteEvent: (id, event) => request(`/notes/${id}/events`, { method: 'POST', body: JSON.stringify({ event }) }),
  createNote: note => {
    const idempotencyKey = note.idempotencyKey || globalThis.crypto?.randomUUID?.()
    const payload = idempotencyKey ? { ...note, idempotencyKey } : note
    return request('/notes', {
      method: 'POST',
      headers: idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : undefined,
      body: JSON.stringify(payload),
    })
  },
  voidNote: (id, reason) => request(`/notes/${id}/void`, { method: 'POST', body: JSON.stringify({ reason }) }),
  outputVatReport: (params = {}) => request(`/reports/output-vat?${new URLSearchParams(params).toString()}`),
  arAging: () => request('/reports/ar-aging'),
  billingDashboard: () => request('/reports/billing-dashboard'),
  importProducts: items => request('/products/import', { method: 'POST', body: JSON.stringify({ items }) }),
  sapStatus: () => request('/integrations/sap/status'),
  auditLogs: params => request(`/audit-logs?${new URLSearchParams(params).toString()}`),
  loginActivity: (params = {}) => request(`/login-activity?${new URLSearchParams(params).toString()}`),
  logAuditExport: count => request('/audit-logs/export-event', { method: 'POST', body: JSON.stringify({ count }) }),
}
