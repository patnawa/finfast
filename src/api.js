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
  salesAnalytics: (params = {}) => request(`/reports/sales-analytics?${new URLSearchParams(params).toString()}`),
  inputVatReport: (params = {}) => request(`/reports/input-vat?${new URLSearchParams(params).toString()}`),
  vatSummary: (params = {}) => request(`/reports/vat-summary?${new URLSearchParams(params).toString()}`),
  lowStock: () => request('/reports/low-stock'),
  customerStatement: id => request(`/reports/customer-statement/${id}`),
  updateProduct: (id, patch) => request(`/products/${id}`, { method: 'PATCH', body: JSON.stringify(patch) }),
  adjustStock: (id, payload) => request(`/products/${id}/stock`, { method: 'POST', body: JSON.stringify(payload) }),
  stockMovements: id => request(`/products/${id}/stock-movements`),
  deliveryNotes: (params = {}) => request(`/delivery-notes?${new URLSearchParams({ limit: 100, ...params }).toString()}`),
  deliveryNote: id => request(`/delivery-notes/${id}`),
  createDeliveryNote: note => {
    const idempotencyKey = note.idempotencyKey || globalThis.crypto?.randomUUID?.()
    return request('/delivery-notes', { method: 'POST', headers: idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : undefined, body: JSON.stringify(idempotencyKey ? { ...note, idempotencyKey } : note) })
  },
  deliverDeliveryNote: id => request(`/delivery-notes/${id}/deliver`, { method: 'POST' }),
  voidDeliveryNote: (id, reason) => request(`/delivery-notes/${id}/void`, { method: 'POST', body: JSON.stringify({ reason }) }),
  logDeliveryEvent: (id, event) => request(`/delivery-notes/${id}/events`, { method: 'POST', body: JSON.stringify({ event }) }),
  suppliers: (params = {}) => request(`/suppliers?${new URLSearchParams(params).toString()}`),
  createSupplier: supplier => request('/suppliers', { method: 'POST', body: JSON.stringify(supplier) }),
  updateSupplier: (id, supplier) => request(`/suppliers/${id}`, { method: 'PATCH', body: JSON.stringify(supplier) }),
  supplierBills: (params = {}) => request(`/supplier-bills?${new URLSearchParams(params).toString()}`),
  createSupplierBill: bill => request('/supplier-bills', { method: 'POST', body: JSON.stringify(bill) }),
  paySupplierBill: (id, amount) => request(`/supplier-bills/${id}/pay`, { method: 'POST', body: JSON.stringify({ amount }) }),
  voidSupplierBill: (id, reason) => request(`/supplier-bills/${id}/void`, { method: 'POST', body: JSON.stringify({ reason }) }),
  whtCertificates: (params = {}) => request(`/wht-certificates?${new URLSearchParams(params).toString()}`),
  whtCertificate: id => request(`/wht-certificates/${id}`),
  createWhtCertificate: cert => request('/wht-certificates', { method: 'POST', body: JSON.stringify(cert) }),
  voidWhtCertificate: (id, reason) => request(`/wht-certificates/${id}/void`, { method: 'POST', body: JSON.stringify({ reason }) }),
  customerCredit: id => request(`/customers/${id}/credit`),
  setCustomerPortal: (id, payload) => request(`/customers/${id}/portal`, { method: 'POST', body: JSON.stringify(payload) }),
  customerPrices: id => request(`/customers/${id}/prices`),
  setCustomerPrice: (id, productId, price) => request(`/customers/${id}/prices`, { method: 'POST', body: JSON.stringify({ productId, price }) }),
  removeCustomerPrice: (id, productId) => request(`/customers/${id}/prices/${productId}`, { method: 'DELETE' }),
  messages: () => request('/messages'),
  sendDocument: (docType, docId, channel = 'line') => request('/messages/send-document', { method: 'POST', body: JSON.stringify({ docType, docId, channel }) }),
  runReminders: (daysBefore = 3) => request('/reminders/run', { method: 'POST', body: JSON.stringify({ daysBefore }) }),
  paymentClaims: (status = 'pending') => request(`/payment-claims?status=${status}`),
  approvePaymentClaim: id => request(`/payment-claims/${id}/approve`, { method: 'POST' }),
  rejectPaymentClaim: (id, note) => request(`/payment-claims/${id}/reject`, { method: 'POST', body: JSON.stringify({ note }) }),
  purchaseOrders: (params = {}) => request(`/purchase-orders?${new URLSearchParams(params).toString()}`),
  purchaseOrder: id => request(`/purchase-orders/${id}`),
  createPurchaseOrder: po => request('/purchase-orders', { method: 'POST', body: JSON.stringify(po) }),
  receivePurchaseOrder: id => request(`/purchase-orders/${id}/receive`, { method: 'POST' }),
  cancelPurchaseOrder: id => request(`/purchase-orders/${id}/cancel`, { method: 'POST' }),
  autoReorder: (supplierId, taxRate = '7') => request('/purchase-orders/auto-reorder', { method: 'POST', body: JSON.stringify({ supplierId, taxRate }) }),
  cashFlowForecast: () => request('/reports/cash-flow-forecast'),
  apAging: () => request('/reports/ap-aging'),
  pp30: (params = {}) => request(`/reports/pp30?${new URLSearchParams(params).toString()}`),
  pndWht: (params = {}) => request(`/reports/pnd-wht?${new URLSearchParams(params).toString()}`),
  accountingPeriods: () => request('/accounting-periods'),
  closePeriod: (year, month, note) => request('/accounting-periods/close', { method: 'POST', body: JSON.stringify({ year, month, note }) }),
  reopenPeriod: (year, month, note) => request('/accounting-periods/reopen', { method: 'POST', body: JSON.stringify({ year, month, note }) }),
  auditIntegrity: () => request('/reports/audit-integrity'),
  whtRatePresets: () => request('/wht-rate-presets'),
  glJournal: (params = {}) => request(`/reports/gl-journal?${new URLSearchParams(params).toString()}`),
  glJournalCsvUrl: (params = {}) => `/api/reports/gl-journal.csv?${new URLSearchParams(params).toString()}`,
  quoteFollowup: (daysBefore = 7) => request(`/reports/quote-followup?daysBefore=${daysBefore}`),
  shareQuotation: id => request(`/quotations/${id}/share`, { method: 'POST' }),
  publicQuotation: token => request(`/public/quotations/${token}`),
  acceptPublicQuotation: token => request(`/public/quotations/${token}/accept`, { method: 'POST' }),
  recurringInvoices: () => request('/recurring-invoices'),
  createRecurringInvoice: template => request('/recurring-invoices', { method: 'POST', body: JSON.stringify(template) }),
  updateRecurringInvoice: (id, patch) => request(`/recurring-invoices/${id}`, { method: 'PATCH', body: JSON.stringify(patch) }),
  generateRecurring: id => request(`/recurring-invoices/${id}/generate`, { method: 'POST' }),
  runDueRecurring: () => request('/recurring-invoices/run-due', { method: 'POST' }),
  importProducts: items => request('/products/import', { method: 'POST', body: JSON.stringify({ items }) }),
  sapStatus: () => request('/integrations/sap/status'),
  auditLogs: params => request(`/audit-logs?${new URLSearchParams(params).toString()}`),
  loginActivity: (params = {}) => request(`/login-activity?${new URLSearchParams(params).toString()}`),
  logAuditExport: count => request('/audit-logs/export-event', { method: 'POST', body: JSON.stringify({ count }) }),
}
