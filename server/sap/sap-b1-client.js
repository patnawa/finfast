import { Agent } from 'undici'

const trimSlash = value => value.replace(/\/+$/, '')

// Without an explicit deadline a stalled Service Layer keeps the outbox worker's
// `running` flag and its pool connection tied up for undici's 300 s default.
const SAP_REQUEST_TIMEOUT_MS = 30_000

export class SapB1Client {
  constructor(config) {
    this.config = config
    this.baseUrl = trimSlash(config.SAP_B1_BASE_URL || '')
    this.cookie = ''
    this.sessionExpiresAt = 0
    this.dispatcher = new Agent({ connect: { rejectUnauthorized: config.SAP_B1_VERIFY_TLS !== false } })
  }

  get enabled() { return this.config.SAP_B1_ENABLED }
  close() { return this.dispatcher.close() }

  async login() {
    if (!this.enabled) throw new Error('SAP Business One integration is disabled')
    if (!this.baseUrl || !this.config.SAP_B1_COMPANY_DB || !this.config.SAP_B1_USERNAME || !this.config.SAP_B1_PASSWORD) {
      throw new Error('SAP Business One credentials are incomplete')
    }
    const response = await fetch(`${this.baseUrl}/Login`, {
      method: 'POST',
      dispatcher: this.dispatcher,
      signal: AbortSignal.timeout(SAP_REQUEST_TIMEOUT_MS),
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        CompanyDB: this.config.SAP_B1_COMPANY_DB,
        UserName: this.config.SAP_B1_USERNAME,
        Password: this.config.SAP_B1_PASSWORD,
      }),
    })
    if (!response.ok) throw new Error(`SAP login failed (${response.status}): ${await response.text()}`)
    const payload = await response.json()
    const cookies = response.headers.getSetCookie?.() || [response.headers.get('set-cookie')].filter(Boolean)
    this.cookie = cookies.map(value => value.split(';')[0]).join('; ')
    this.sessionExpiresAt = Date.now() + Math.max(1, Number(payload.SessionTimeout || 30) - 2) * 60_000
    return { version: payload.Version, sessionTimeout: payload.SessionTimeout }
  }

  async request(path, options = {}, retry = true) {
    if (!this.cookie || Date.now() >= this.sessionExpiresAt) await this.login()
    const response = await fetch(`${this.baseUrl}/${path.replace(/^\//, '')}`, {
      ...options,
      dispatcher: this.dispatcher,
      signal: options.signal || AbortSignal.timeout(SAP_REQUEST_TIMEOUT_MS),
      headers: { 'content-type': 'application/json', cookie: this.cookie, ...(options.headers || {}) },
    })
    if (response.status === 401 && retry) {
      this.cookie = ''
      return this.request(path, options, false)
    }
    const text = await response.text()
    const payload = text ? JSON.parse(text) : null
    if (!response.ok) throw new Error(`SAP request failed (${response.status}): ${payload?.error?.message?.value || text}`)
    return payload
  }

  async testConnection() {
    const session = await this.login()
    const company = await this.request('CompanyService_GetAdminInfo', { method: 'POST', body: '{}' })
    return { connected: true, session, companyName: company?.CompanyName || null }
  }

  async upsertBusinessPartner(customer) {
    const cardCode = customer.sap_card_code || customer.customer_code
    const payload = {
      CardCode: cardCode,
      CardName: customer.name,
      CardType: 'C',
      FederalTaxID: customer.tax_id || undefined,
      Phone1: customer.phone || undefined,
      EmailAddress: customer.email || undefined,
      ContactPerson: customer.contact_name || undefined,
      PayTermsGrpCode: customer.sap_payment_terms_code || undefined,
      BPAddresses: customer.address ? [{ AddressName: 'Bill to', AddressType: 'bo_BillTo', Street: customer.address }] : undefined,
    }
    try {
      await this.request(`BusinessPartners('${encodeURIComponent(cardCode)}')`, { method: 'PATCH', body: JSON.stringify(payload) })
    } catch (error) {
      if (!error.message.includes('(404)')) throw error
      await this.request('BusinessPartners', { method: 'POST', body: JSON.stringify(payload) })
    }
    return { cardCode }
  }

  async createQuotation(quotation) {
    if (!quotation.customer.sap_card_code) throw new Error('Customer is not mapped to SAP CardCode')
    const unmapped = quotation.lines.filter(line => !line.sap_item_code)
    if (unmapped.length) throw new Error(`Missing SAP ItemCode mapping for ${unmapped.length} quotation line(s)`)
    const payload = {
      CardCode: quotation.customer.sap_card_code,
      DocDate: quotation.quote_date,
      DocDueDate: quotation.valid_until,
      NumAtCard: quotation.quote_number,
      Comments: quotation.notes || undefined,
      DocumentLines: quotation.lines.map(line => ({
        ItemCode: line.sap_item_code,
        Quantity: Number(line.quantity),
        UnitPrice: Number(line.unit_price),
        DiscountPercent: Number(line.discount_percent),
        TaxCode: line.tax_code || this.config.SAP_B1_DEFAULT_TAX_CODE,
        WarehouseCode: this.config.SAP_B1_DEFAULT_WAREHOUSE,
      })),
    }
    return this.request('Quotations', { method: 'POST', body: JSON.stringify(payload) })
  }
}
