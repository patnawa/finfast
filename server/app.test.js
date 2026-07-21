import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import request from 'supertest'
import { PGlite } from '@electric-sql/pglite'
import { createApp, httpLoggerOptions } from './app.js'
import { hashPassword } from './auth.js'

const createTestDatabase = async () => {
  const pg = new PGlite()
  const migrationsDir = path.resolve(new URL('../database/migrations', import.meta.url).pathname.replace(/^\/(.:)/, '$1'))
  const files = (await fs.readdir(migrationsDir)).filter(name => name.endsWith('.sql')).sort()
  for (const filename of files) {
    const sql = (await fs.readFile(path.join(migrationsDir, filename), 'utf8')).replace('CREATE EXTENSION IF NOT EXISTS pgcrypto;', '')
    await pg.exec(sql)
  }
  const credentials = await hashPassword('TestAdmin!2026')
  await pg.query("UPDATE users SET role='admin',password_hash=$1,password_salt=$2,password_changed_at=now(),password_reset_required=true WHERE email='sales@finfast.local'", [credentials.hash, credentials.salt])
  const query = async (text, params) => {
    const result = await pg.query(text, params)
    return { ...result, rowCount: result.rows.length || result.affectedRows || 0 }
  }
  return {
    pg,
    db: {
      query,
      async transaction(work) {
        await pg.exec('BEGIN')
        try {
          const result = await work({ query })
          await pg.exec('COMMIT')
          return result
        } catch (error) {
          await pg.exec('ROLLBACK')
          throw error
        }
      },
    },
  }
}

test('HTTP logging redacts credentials and capability download URLs', () => {
  const options = httpLoggerOptions('production')
  assert.ok(options.redact.paths.includes('req.headers.cookie'))
  assert.ok(options.redact.paths.includes('req.headers.authorization'))
  assert.ok(options.redact.paths.includes('res.headers["set-cookie"]'))
  assert.equal(options.autoLogging.ignore({ url: '/api/health' }), true)
  assert.equal(options.autoLogging.ignore({ url: '/api/pdf-downloads/secret-token' }), true)
  assert.equal(options.autoLogging.ignore({ url: '/api/xlsx-downloads/secret-token' }), true)
  assert.equal(options.autoLogging.ignore({ url: '/api/quotations' }), false)
})

test('API stores customer and quotation in PostgreSQL schema', async () => {
  const { pg, db } = await createTestDatabase()
  const sap = { enabled: false, testConnection: async () => ({ connected: false }) }
  const app = createApp({ db, sap, config: { NODE_ENV: 'test', CORS_ORIGIN: 'http://localhost', SAP_B1_BASE_URL: '', AUTH_COOKIE_NAME: 'finfast_test_session', SESSION_TTL_HOURS: 8, ONLINE_WINDOW_MINUTES: 5 } })
  const client = request.agent(app)
  const productionApp = createApp({ db, sap, config: { NODE_ENV: 'production', CORS_ORIGIN: 'http://localhost', SAP_B1_BASE_URL: '', AUTH_COOKIE_NAME: 'finfast_test_session', SESSION_TTL_HOURS: 8, ONLINE_WINDOW_MINUTES: 5, TRUST_PROXY: 'loopback' } })
  const securityResponse = await request(productionApp).get('/api/health')
  assert.equal(securityResponse.status, 200)
  assert.equal(securityResponse.headers['cache-control'], 'no-store')
  assert.ok(!String(securityResponse.headers['content-security-policy'] || '').includes('upgrade-insecure-requests'))
  assert.equal(securityResponse.headers['strict-transport-security'], undefined)
  const httpsApp = createApp({ db, sap, config: { NODE_ENV: 'production', CORS_ORIGIN: 'http://localhost', SAP_B1_BASE_URL: '', AUTH_COOKIE_NAME: 'finfast_https_session', SESSION_TTL_HOURS: 8, ONLINE_WINDOW_MINUTES: 5, TRUST_PROXY: 'loopback', HTTPS_ONLY: true, PUBLIC_BASE_URL: 'https://sales.finfast-thailand.com' } })
  const redirected = await request(httpsApp).get('/direct/path?source=test')
  assert.equal(redirected.status, 308)
  assert.equal(redirected.headers.location, 'https://sales.finfast-thailand.com/direct/path?source=test')
  assert.match(redirected.headers['strict-transport-security'], /max-age=31536000/)
  assert.equal((await request(httpsApp).get('/api/health')).status, 200, 'health check remains reachable over the container network')
  const unauthorizedResponse = await client.get('/api/company')
  assert.equal(unauthorizedResponse.status, 401)
  const malformedCookieResponse = await request(app).get('/api/company').set('Cookie', 'finfast_test_session=%E0%A4%A')
  assert.equal(malformedCookieResponse.status, 401)
  const failedLogin = await client.post('/api/auth/login').send({ companyCode: 'FINFAST', username: 'sales', password: 'wrong-password' })
  assert.equal(failedLogin.status, 401)
  const loginResponse = await client.post('/api/auth/login').send({ companyCode: 'FINFAST', username: 'sales', password: 'TestAdmin!2026' })
  assert.equal(loginResponse.status, 200)
  assert.equal(loginResponse.body.data.role, 'admin')
  assert.equal(loginResponse.body.data.mustChangePassword, true)
  const blockedBeforePasswordChange = await client.get('/api/company')
  assert.equal(blockedBeforePasswordChange.status, 403)
  const passwordChangeResponse = await client.post('/api/auth/change-password').send({ currentPassword: 'TestAdmin!2026', newPassword: '123456' })
  assert.equal(passwordChangeResponse.status, 200)
  const proxyLoginResponse = await request(productionApp)
    .post('/api/auth/login')
    .set('X-Forwarded-Proto', 'https')
    .send({ companyCode: 'FINFAST', username: 'sales', password: '123456' })
  assert.equal(proxyLoginResponse.status, 200)
  assert.match(proxyLoginResponse.headers['set-cookie'][0], /; Secure/)
  const samplePdf = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF')
  const createPdfDownloadResponse = await client.post('/api/pdf-downloads').send({
    filename: 'Quotation-QT-TEST.pdf',
    base64: samplePdf.toString('base64'),
  })
  assert.equal(createPdfDownloadResponse.status, 201)
  const pdfDownloadResponse = await client.get(createPdfDownloadResponse.body.data.url)
  assert.equal(pdfDownloadResponse.status, 200)
  assert.equal(pdfDownloadResponse.headers['content-type'], 'application/pdf')
  assert.match(pdfDownloadResponse.headers['content-disposition'], /^attachment;/)
  assert.deepEqual(pdfDownloadResponse.body, samplePdf)
  const reusedPdfDownloadResponse = await client.get(createPdfDownloadResponse.body.data.url)
  assert.equal(reusedPdfDownloadResponse.status, 200)
  assert.deepEqual(reusedPdfDownloadResponse.body, samplePdf)
  // Mobile download managers fetch the link without the session cookie.
  const cookielessPdfDownloadResponse = await request(app).get(createPdfDownloadResponse.body.data.url)
  assert.equal(cookielessPdfDownloadResponse.status, 200)
  assert.deepEqual(cookielessPdfDownloadResponse.body, samplePdf)
  const unknownTokenResponse = await request(app).get('/api/pdf-downloads/unknown-token')
  assert.equal(unknownTokenResponse.status, 404)
  // A pdf token must not be redeemable through the xlsx route.
  const wrongKindResponse = await request(app).get(createPdfDownloadResponse.body.data.url.replace('pdf-downloads', 'xlsx-downloads'))
  assert.equal(wrongKindResponse.status, 404)
  // Pending downloads are capped per user: pinning more must evict the oldest
  // rather than grow the store without bound.
  const pinnedUrls = []
  for (let index = 0; index < 7; index++) {
    const pinned = await client.post('/api/pdf-downloads').send({ filename: `Pinned-${index}.pdf`, base64: samplePdf.toString('base64') })
    assert.equal(pinned.status, 201)
    pinnedUrls.push(pinned.body.data.url)
  }
  assert.equal((await request(app).get(pinnedUrls.at(-1))).status, 200, 'newest pinned download survives')
  assert.equal((await request(app).get(pinnedUrls[0])).status, 404, 'oldest pinned download is evicted once the per-user cap is passed')
  assert.equal((await request(app).get(createPdfDownloadResponse.body.data.url)).status, 404, 'the original download is evicted too')
  const sampleXlsx = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00])
  const createXlsxDownloadResponse = await client.post('/api/xlsx-downloads').send({
    filename: 'Quotation-QT-TEST.xlsx',
    base64: sampleXlsx.toString('base64'),
  })
  assert.equal(createXlsxDownloadResponse.status, 201)
  // supertest has no default parser for the xlsx MIME type, so buffer it manually.
  const xlsxDownloadResponse = await client.get(createXlsxDownloadResponse.body.data.url)
    .buffer(true)
    .parse((res, callback) => {
      const chunks = []
      res.on('data', chunk => chunks.push(chunk))
      res.on('end', () => callback(null, Buffer.concat(chunks)))
    })
  assert.equal(xlsxDownloadResponse.status, 200)
  assert.equal(xlsxDownloadResponse.headers['content-type'], 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
  assert.match(xlsxDownloadResponse.headers['content-disposition'], /Quotation-QT-TEST\.xlsx/)
  assert.deepEqual(xlsxDownloadResponse.body, sampleXlsx)
  const unknownApiResponse = await client.get('/api/does-not-exist')
  assert.equal(unknownApiResponse.status, 404)
  assert.equal(unknownApiResponse.body.error, 'not_found')
  const invalidLimitResponse = await client.get('/api/products').query({ limit: -1 })
  assert.equal(invalidLimitResponse.status, 400)

  const companyResponse = await client.get('/api/company')
  assert.equal(companyResponse.status, 200)
  const companyPayload = {
    legalName: 'บริษัท สยามพัฒนพงศ์ จำกัด (ทดสอบ)', taxId: '0145559001234',
    address: companyResponse.body.data.address, phone: companyResponse.body.data.phone,
    email: 'contact@finfast.local', website: 'https://example.com', currencyCode: 'THB',
    defaultTaxRate: 7, quotePrefix: 'QT', quotationFooter: 'SPP HDPE PIPE',
    version: companyResponse.body.data.version,
  }
  const companyUpdateResponse = await client.patch('/api/company').send(companyPayload)
  assert.equal(companyUpdateResponse.status, 200)
  assert.equal(companyUpdateResponse.body.data.legalName, companyPayload.legalName)
  assert.equal(companyUpdateResponse.body.data.version, companyPayload.version + 1)
  const staleCompanyUpdate = await client.patch('/api/company').send(companyPayload)
  assert.equal(staleCompanyUpdate.status, 409)

  const issuerCompaniesResponse = await client.get('/api/issuer-companies')
  assert.equal(issuerCompaniesResponse.status, 200)
  assert.equal(issuerCompaniesResponse.body.data.length, 1)
  assert.equal(issuerCompaniesResponse.body.data[0].isDefault, true)
  const inactiveDefaultIssuer = await client.post('/api/issuer-companies').send({
    companyCode: 'SPP-OFF', legalName: 'บริษัทปิดใช้งาน', currencyCode: 'THB',
    defaultTaxRate: 7, isDefault: true, active: false,
  })
  assert.equal(inactiveDefaultIssuer.status, 400)
  const issuerAfterRejectedDefault = await client.get('/api/issuer-companies')
  assert.equal(issuerAfterRejectedDefault.body.data.filter(item => item.isDefault).length, 1)
  const testLogo = 'data:image/png;base64,iVBORw0KGgo='
  const createIssuerResponse = await client.post('/api/issuer-companies').send({
    companyCode: 'SPP-BKK', legalName: 'บริษัท ทดสอบ สาขากรุงเทพ จำกัด', branchName: 'สำนักงานใหญ่',
    taxId: '0105559999999', address: 'กรุงเทพมหานคร', phone: '02-111-2222', email: 'bkk@example.com',
    website: 'https://example.com', logoData: testLogo, quotationFooter: 'SPP Bangkok',
    currencyCode: 'THB', defaultTaxRate: 7, isDefault: true, active: true,
  })
  assert.equal(createIssuerResponse.status, 201)
  assert.equal(createIssuerResponse.body.data.logoData, testLogo)
  assert.equal(createIssuerResponse.body.data.isDefault, true)
  const refreshedIssuers = await client.get('/api/issuer-companies')
  assert.equal(refreshedIssuers.body.data.length, 2)
  assert.equal(refreshedIssuers.body.data.filter(item => item.isDefault).length, 1)

  const manualProductResponse = await client.post('/api/products').send({
    sku: 'man-valve-001', sapItemCode: 'SAP-V001', name: 'วาล์วทดสอบแรงดันสูง',
    family: 'วาล์ว', category: 'อุปกรณ์ประปา', size: '32 มม.', pn: 'PN16',
    thickness: '3.0 มม.', unit: 'ตัว', price: 1250.50,
  })
  assert.equal(manualProductResponse.status, 201)
  assert.equal(manualProductResponse.body.data.sku, 'MAN-VALVE-001')
  assert.equal(manualProductResponse.body.data.sourceDocument, 'manual')
  const productSearchResponse = await client.get('/api/products').query({ search: '3.0 มม.', limit: 50 })
  assert.equal(productSearchResponse.status, 200)
  assert.ok(productSearchResponse.body.data.some(product => product.id === manualProductResponse.body.data.id))
  const sapSearchResponse = await client.get('/api/products').query({ search: 'SAP-V001', limit: 50 })
  assert.ok(sapSearchResponse.body.data.some(product => product.id === manualProductResponse.body.data.id))
  assert.equal(sapSearchResponse.body.count, sapSearchResponse.body.data.length)
  const noProductMatch = await client.get('/api/products').query({ search: 'NO-SUCH-PRODUCT-9F18A', limit: 50 })
  assert.equal(noProductMatch.status, 200)
  assert.equal(noProductMatch.body.count, 0)
  assert.deepEqual(noProductMatch.body.data, [])
  const duplicateManualProduct = await client.post('/api/products').send({
    sku: 'MAN-VALVE-001', name: 'สินค้าซ้ำ', family: 'วาล์ว', category: 'อุปกรณ์ประปา', unit: 'ตัว', price: 1,
  })
  assert.equal(duplicateManualProduct.status, 409)

  const importedProductResponse = await client.post('/api/products/import').send({ items: [{
    sku: 'import-valve-001', sapItemCode: 'SAP-IMP-001', name: 'วาล์วนำเข้าจาก Excel',
    family: 'วาล์ว', category: 'สินค้านำเข้า', size: '50 มม.', pn: 'PN10', thickness: '4.5 มม.', unit: 'ตัว', price: 890.25,
  }] })
  assert.equal(importedProductResponse.status, 201)
  assert.equal(importedProductResponse.body.imported, 1)
  assert.equal(importedProductResponse.body.created, 1)
  const updatedImportResponse = await client.post('/api/products/import').send({ items: [{
    sku: 'IMPORT-VALVE-001', sapItemCode: 'SAP-IMP-001', name: 'วาล์วนำเข้าจาก Excel',
    family: 'วาล์ว', category: 'สินค้านำเข้า', size: '50 มม.', pn: 'PN10', thickness: '4.5 มม.', unit: 'ตัว', price: 999.50,
  }] })
  assert.equal(updatedImportResponse.status, 201)
  assert.equal(updatedImportResponse.body.updated, 1)
  const duplicateImportResponse = await client.post('/api/products/import').send({ items: [
    { sku: 'DUPLICATE-001', name: 'รายการหนึ่ง', unit: 'ชิ้น', price: 10 },
    { sku: 'duplicate-001', name: 'รายการสอง', unit: 'ชิ้น', price: 20 },
  ] })
  assert.equal(duplicateImportResponse.status, 400)
  const importedProductSearch = await client.get('/api/products').query({ search: 'SAP-IMP-001', limit: 50 })
  assert.equal(importedProductSearch.status, 200)
  assert.ok(importedProductSearch.body.data.some(product => product.sku === 'IMPORT-VALVE-001' && product.thickness === '4.5 มม.' && product.price === 999.50))

  const shippingRateResponse = await client.post('/api/shipping-rates').send({
    code: 'bkk-6w', name: 'จัดส่งกรุงเทพฯ และปริมณฑล',
    description: 'รถ 6 ล้อ ไม่เกิน 5 ตัน', amount: 1500, active: true,
  })
  assert.equal(shippingRateResponse.status, 201)
  assert.equal(shippingRateResponse.body.data.code, 'BKK-6W')
  assert.equal(shippingRateResponse.body.data.amount, 1500)
  const shippingRatesResponse = await client.get('/api/shipping-rates').query({ status: 'all' })
  assert.equal(shippingRatesResponse.status, 200)
  assert.ok(shippingRatesResponse.body.data.some(rate => rate.id === shippingRateResponse.body.data.id))

  const customerResponse = await client.post('/api/customers').send({
    name: 'บริษัท ทดสอบ จำกัด', taxId: '0105550000001', phone: '02-000-0000', paymentTermsDays: 30,
  })
  assert.equal(customerResponse.status, 201)
  assert.match(customerResponse.body.data.code, /^CUST-/)

  const customerUpdateResponse = await client.patch(`/api/customers/${customerResponse.body.data.id}`).send({
    name: 'บริษัท ทดสอบ แก้ไข จำกัด', phone: '', contact: 'ฝ่ายจัดซื้อใหม่', version: customerResponse.body.data.version,
  })
  assert.equal(customerUpdateResponse.status, 200)
  assert.equal(customerUpdateResponse.body.data.name, 'บริษัท ทดสอบ แก้ไข จำกัด')
  assert.equal(customerUpdateResponse.body.data.phone, null)
  assert.equal(customerUpdateResponse.body.data.contact, 'ฝ่ายจัดซื้อใหม่')

  const quotationPayload = {
    issuerCompanyId: createIssuerResponse.body.data.id,
    shippingRateId: shippingRateResponse.body.data.id,
    customer: { id: customerResponse.body.data.id, name: 'บริษัท ทดสอบ สำหรับเอกสาร จำกัด', address: 'ที่อยู่เฉพาะใบเสนอราคา', phone: '02-999-9999' },
    quoteDate: '2026-07-15', validityDays: 3, taxRate: 7,
    lines: [{ sku: 'SPP-02-0165', description: 'ท่อ HDPE PE100 32 มม. PN10', quantity: 8600, unit: 'เมตร', unitPrice: 28, discountPercent: 51 }],
  }
  const invalidQuotationDate = await client.post('/api/quotations').send({ ...quotationPayload, quoteDate: '2026-02-31' })
  assert.equal(invalidQuotationDate.status, 400)
  const quotationResponse = await client.post('/api/quotations').send(quotationPayload)
  assert.equal(quotationResponse.status, 201)
  assert.equal(quotationResponse.body.data.total, 127856.44)
  assert.equal(quotationResponse.body.data.number, 'QT-6907-0001')
  assert.equal(quotationResponse.body.data.issuerCompanyId, createIssuerResponse.body.data.id)
  assert.equal(quotationResponse.body.data.salesPersonName, 'ฝ่ายขาย')
  assert.equal(quotationResponse.body.data.salesPersonTitle, 'ผู้ดูแลระบบ')

  const storedCustomerSnapshot = await pg.query('SELECT customer_snapshot FROM quotations WHERE id=$1', [quotationResponse.body.data.id])
  assert.equal(storedCustomerSnapshot.rows[0].customer_snapshot.name, 'บริษัท ทดสอบ สำหรับเอกสาร จำกัด')
  assert.equal(storedCustomerSnapshot.rows[0].customer_snapshot.address, 'ที่อยู่เฉพาะใบเสนอราคา')
  assert.equal(storedCustomerSnapshot.rows[0].customer_snapshot.phone, '02-999-9999')
  assert.equal(storedCustomerSnapshot.rows[0].customer_snapshot.contact, 'ฝ่ายจัดซื้อใหม่')

  const customerChangedAfterQuote = await client.patch(`/api/customers/${customerResponse.body.data.id}`).send({
    name: 'บริษัท ทดสอบ ชื่อใหม่หลังออกเอกสาร จำกัด', version: customerUpdateResponse.body.data.version,
  })
  assert.equal(customerChangedAfterQuote.status, 200)
  const quotationDetail = await client.get(`/api/quotations/${quotationResponse.body.data.id}`)
  assert.equal(quotationDetail.status, 200)
  assert.equal(quotationDetail.body.data.customer.name, 'บริษัท ทดสอบ สำหรับเอกสาร จำกัด')
  assert.equal(quotationDetail.body.data.customer.address, 'ที่อยู่เฉพาะใบเสนอราคา')
  assert.equal(Number(quotationDetail.body.data.shipping_amount), 1500)
  assert.equal(quotationDetail.body.data.shipping_snapshot.name, 'จัดส่งกรุงเทพฯ และปริมณฑล')
  const updatedShippingRate = await client.patch(`/api/shipping-rates/${shippingRateResponse.body.data.id}`).send({
    code: 'BKK-6W', name: 'จัดส่งกรุงเทพฯ และปริมณฑล', description: 'รถ 6 ล้อ ไม่เกิน 5 ตัน',
    amount: 1750, active: true, version: shippingRateResponse.body.data.version,
  })
  assert.equal(updatedShippingRate.status, 200)
  const quotationAfterRateChange = await client.get(`/api/quotations/${quotationResponse.body.data.id}`)
  assert.equal(Number(quotationAfterRateChange.body.data.shipping_amount), 1500, 'stored quotation keeps its shipping snapshot')
  const staleShippingSelection = await client.post('/api/quotations').send({
    ...quotationPayload,
    shippingRateVersion: shippingRateResponse.body.data.version,
  })
  assert.equal(staleShippingSelection.status, 409)
  const invalidQuotationFilter = await client.get('/api/quotations').query({ dateFrom: '2026-02-31' })
  assert.equal(invalidQuotationFilter.status, 400)

  const archiveWithoutReason = await client.patch(`/api/customers/${customerResponse.body.data.id}/status`).send({ active: false, reason: '', version: customerChangedAfterQuote.body.data.version })
  assert.equal(archiveWithoutReason.status, 400)
  const archivedCustomer = await client.patch(`/api/customers/${customerResponse.body.data.id}/status`).send({ active: false, reason: 'ทดสอบการพักใช้งาน', version: customerChangedAfterQuote.body.data.version })
  assert.equal(archivedCustomer.status, 200)
  assert.equal(archivedCustomer.body.data.active, false)
  assert.equal(archivedCustomer.body.data.archiveReason, 'ทดสอบการพักใช้งาน')
  const activeCustomers = await client.get('/api/customers').query({ status: 'active', limit: 500 })
  assert.ok(!activeCustomers.body.data.some(customer => customer.id === customerResponse.body.data.id))
  const inactiveCustomers = await client.get('/api/customers').query({ status: 'inactive', search: 'ฝ่ายจัดซื้อใหม่', limit: 500 })
  assert.ok(inactiveCustomers.body.data.some(customer => customer.id === customerResponse.body.data.id && customer.quotationCount === 1 && customer.lastQuotationAt))
  const archivedQuotation = await client.post('/api/quotations').send(quotationPayload)
  assert.equal(archivedQuotation.status, 409)
  // Suspended customers are hidden from the picker, so sales retypes the details;
  // the taxId fallback must refuse instead of silently re-binding the archived
  // record and leaving a draft that can never be edited.
  const archivedByTaxId = await client.post('/api/quotations').send({
    ...quotationPayload,
    customer: { name: 'บริษัท ทดสอบ จำกัด', taxId: '0105550000001' },
  })
  assert.equal(archivedByTaxId.status, 409)
  // Out-of-range numbers are a client mistake: 400, and never a raw PG SQLSTATE.
  const overflowQuotation = await client.post('/api/quotations').send({
    ...quotationPayload,
    lines: [{ ...quotationPayload.lines[0], quantity: 1e30 }],
  })
  assert.equal(overflowQuotation.status, 400)
  assert.equal(overflowQuotation.body.error, 'validation_error')
  const restoredCustomer = await client.patch(`/api/customers/${customerResponse.body.data.id}/status`).send({ active: true, reason: null, version: archivedCustomer.body.data.version })
  assert.equal(restoredCustomer.status, 200)
  assert.equal(restoredCustomer.body.data.active, true)
  const customerHistory = await client.get(`/api/customers/${customerResponse.body.data.id}/history`)
  assert.equal(customerHistory.status, 200)
  assert.ok(customerHistory.body.data.timeline.some(event => event.action === 'archive'))
  assert.ok(customerHistory.body.data.timeline.some(event => event.action === 'restore'))
  assert.ok(Array.isArray(customerHistory.body.data.quotations))
  assert.ok(customerHistory.body.data.quotations.some(quote => quote.number === 'QT-6907-0001' && quote.total === 127856.44 && quote.id))

  const dashboardResponse = await client.get('/api/dashboard')
  assert.equal(dashboardResponse.status, 200)
  assert.ok(dashboardResponse.body.data.quotesThisMonth >= 1)
  assert.ok(dashboardResponse.body.data.valueThisMonth >= 127856.44)
  assert.ok(dashboardResponse.body.data.activeProducts >= 1)
  assert.equal(dashboardResponse.body.data.recentQuotations[0].number, 'QT-6907-0001')

  const storedIssuer = await pg.query('SELECT issuer_company_id,issuer_snapshot FROM quotations WHERE id=$1', [quotationResponse.body.data.id])
  assert.equal(storedIssuer.rows[0].issuer_company_id, createIssuerResponse.body.data.id)
  assert.equal(storedIssuer.rows[0].issuer_snapshot.legalName, 'บริษัท ทดสอบ สาขากรุงเทพ จำกัด')
  assert.ok(storedIssuer.rows[0].issuer_snapshot.logoAssetId)
  assert.equal(storedIssuer.rows[0].issuer_snapshot.logoData, undefined)
  // List endpoints skip the logo-bearing snapshot and read the legal name from a
  // projection instead, so guard that the name still reaches the DTO.
  const listedQuotation = (await client.get('/api/quotations')).body.data.find(item => item.id === quotationResponse.body.data.id)
  assert.equal(listedQuotation.issuerCompanyName, 'บริษัท ทดสอบ สาขากรุงเทพ จำกัด')
  const dashboardQuotation = (await client.get('/api/dashboard')).body.data.recentQuotations.find(item => item.id === quotationResponse.body.data.id)
  assert.equal(dashboardQuotation.issuerCompanyName, 'บริษัท ทดสอบ สาขากรุงเทพ จำกัด')
  // The detail endpoint still needs the snapshot: it renders the logo on the PDF.
  assert.equal((await client.get(`/api/quotations/${quotationResponse.body.data.id}`)).body.data.issuer_snapshot.logoData, testLogo)

  const stored = await pg.query('SELECT count(*) count FROM quotation_items')
  assert.equal(Number(stored.rows[0].count), 1)

  const usersResponse = await client.get('/api/users')
  assert.equal(usersResponse.status, 200)
  assert.equal(usersResponse.body.data[0].role, 'admin')

  const createUserResponse = await client.post('/api/users').send({ displayName: 'พนักงานขาย', username: 'new-sales', role: 'sales', jobTitle: 'Sales Executive', phone: '0800000000', sapEmployeeId: 77, initialPassword: '123456789012' })
  assert.equal(createUserResponse.status, 201)
  assert.equal(createUserResponse.body.data.canBypassQuotationApproval, false)
  assert.deepEqual(createUserResponse.body.data.allowedPages, ['dashboard', 'quotes', 'customers', 'catalog', 'shipping', 'history'])

  const restrictedMenu = await client.patch(`/api/users/${createUserResponse.body.data.id}`).send({
    allowedPages: ['dashboard', 'history'],
    version: createUserResponse.body.data.version,
  })
  assert.equal(restrictedMenu.status, 200)
  assert.deepEqual(restrictedMenu.body.data.allowedPages, ['dashboard', 'history'])

  const salesClient = request.agent(app)
  const salesLogin = await salesClient.post('/api/auth/login').send({ companyCode: 'FINFAST', username: 'new-sales', password: '123456789012' })
  assert.equal(salesLogin.status, 200)
  assert.equal(salesLogin.body.data.mustChangePassword, false)
  assert.deepEqual(salesLogin.body.data.allowedPages, ['dashboard', 'history'])
  assert.equal((await salesClient.post('/api/customers').send({ name: 'ปิดเมนูต้องห้าม' })).status, 403)
  assert.equal((await salesClient.post('/api/quotations').send(quotationPayload)).status, 403)
  assert.equal((await salesClient.get('/api/dashboard')).status, 200)
  const restoredMenu = await client.patch(`/api/users/${createUserResponse.body.data.id}`).send({
    allowedPages: ['dashboard', 'quotes', 'customers', 'catalog', 'shipping', 'history'],
    version: restrictedMenu.body.data.version,
  })
  assert.equal(restoredMenu.status, 200)
  assert.deepEqual(restoredMenu.body.data.allowedPages, ['dashboard', 'quotes', 'customers', 'catalog', 'shipping', 'history'])
  const salesPasswordChange = await salesClient.post('/api/auth/change-password').send({ currentPassword: '123456789012', newPassword: 'abcdefghijkl' })
  assert.equal(salesPasswordChange.status, 200)
  const salesImportDenied = await salesClient.post('/api/products/import').send({ items: [{ sku: 'DENIED-001', name: 'ห้ามนำเข้า', family: 'ทดสอบ', category: 'ทดสอบ', unit: 'ชิ้น', price: 1 }] })
  assert.equal(salesImportDenied.status, 403)
  assert.equal((await salesClient.get('/api/shipping-rates')).status, 200)
  assert.equal((await salesClient.post('/api/shipping-rates').send({ code: 'DENIED', name: 'ไม่มีสิทธิ์', amount: 1, active: true })).status, 403)
  assert.equal((await salesClient.get('/api/users')).status, 403)
  assert.equal((await salesClient.patch('/api/company').send(companyPayload)).status, 403)
  const salesArchiveDenied = await salesClient.patch(`/api/customers/${customerResponse.body.data.id}/status`).send({ active: false, reason: 'ไม่มีสิทธิ์', version: restoredCustomer.body.data.version })
  assert.equal(salesArchiveDenied.status, 403)

  const failedQuotationResponse = await salesClient
    .post('/api/quotations')
    .send({
      ...quotationPayload,
      lines: [{ ...quotationPayload.lines[0], productId: '11111111-1111-4111-8111-111111111111' }],
    })
  assert.equal(failedQuotationResponse.status, 400)
  assert.equal(failedQuotationResponse.body.error, 'invalid_reference')
  const salesBypassDenied = await salesClient
    .post('/api/quotations')
    .send({ ...quotationPayload, skipApproval: true })
  assert.equal(salesBypassDenied.status, 403)

  const secondQuotationResponse = await salesClient
    .post('/api/quotations')
    .send(quotationPayload)
  assert.equal(secondQuotationResponse.status, 201)
  assert.equal(secondQuotationResponse.body.data.number, 'QT-6907-0002')
  const salesQuotationList = await salesClient.get('/api/quotations')
  assert.deepEqual(salesQuotationList.body.data.map(item => item.id), [secondQuotationResponse.body.data.id])
  assert.equal(salesQuotationList.body.total, 1)
  assert.equal((await salesClient.get(`/api/quotations/${quotationResponse.body.data.id}`)).status, 404)
  assert.equal((await salesClient.get(`/api/quotations/${quotationResponse.body.data.id}/history`)).status, 404)
  const salesDashboard = await salesClient.get('/api/dashboard')
  assert.equal(salesDashboard.body.data.recentQuotations.length, 1)
  assert.equal(salesDashboard.body.data.recentQuotations[0].id, secondQuotationResponse.body.data.id)
  const salesCustomerHistory = await salesClient.get(`/api/customers/${customerResponse.body.data.id}/history`)
  assert.deepEqual(salesCustomerHistory.body.data.quotations.map(item => item.id), [secondQuotationResponse.body.data.id])

  const storedNumbers = await pg.query('SELECT quote_number FROM quotations ORDER BY quote_number')
  assert.deepEqual(storedNumbers.rows.map(row => row.quote_number), ['QT-6907-0001', 'QT-6907-0002'])

  const onlineUsers = await client.get('/api/users')
  assert.ok(onlineUsers.body.data.some(user => user.id === createUserResponse.body.data.id && user.online))

  const updateUserResponse = await client.patch(`/api/users/${createUserResponse.body.data.id}`).send({ displayName: 'พนักงานขายแก้ไข', role: 'viewer', jobTitle: null, phone: null, sapEmployeeId: null, version: restoredMenu.body.data.version + 1 })
  assert.equal(updateUserResponse.status, 200)
  assert.equal(updateUserResponse.body.data.role, 'viewer')
  assert.equal(updateUserResponse.body.data.displayName, 'พนักงานขายแก้ไข')
  assert.equal(updateUserResponse.body.data.jobTitle, null)
  assert.equal(updateUserResponse.body.data.sapEmployeeId, null)

  const viewerCreateDenied = await salesClient.post('/api/quotations').send(quotationPayload)
  assert.equal(viewerCreateDenied.status, 403)
  assert.equal((await salesClient.post('/api/customers').send({ name: 'Viewer must not create' })).status, 403)
  assert.equal((await salesClient.post('/api/products').send({ sku: 'VIEWER-1', name: 'Viewer product', unit: 'ชิ้น', price: 1 })).status, 403)
  assert.equal((await salesClient.get('/api/products').query({ search: 'SAP-V001' })).status, 200)
  assert.equal((await salesClient.get('/api/quotations')).status, 200)

  const lastAdminDemotion = await client.patch(`/api/users/${usersResponse.body.data[0].id}`).send({ role: 'manager', version: usersResponse.body.data[0].version })
  assert.equal(lastAdminDemotion.status, 409)

  const approverUser = await client.post('/api/users').send({
    displayName: 'ผู้จัดการอนุมัติ', username: 'approver', role: 'manager', jobTitle: 'Sales Manager',
    initialPassword: 'approver123', canApproveQuotations: true, approvalLimit: 100000,
  })
  assert.equal(approverUser.status, 201)
  assert.equal(approverUser.body.data.approvalLimit, 100000)
  const approverClient = request.agent(app)
  assert.equal((await approverClient.post('/api/auth/login').send({ companyCode: 'FINFAST', username: 'approver', password: 'approver123' })).status, 200)
  const managerCreatesAdminDenied = await approverClient.post('/api/users').send({ displayName: 'Forbidden Admin', username: 'forbidden-admin', role: 'admin', initialPassword: '123456789012' })
  assert.equal(managerCreatesAdminDenied.status, 403)
  const managerCreatesSales = await approverClient.post('/api/users').send({ displayName: 'Manager Sales', username: 'manager-sales', role: 'sales', initialPassword: '123456789012' })
  assert.equal(managerCreatesSales.status, 201)
  assert.equal((await approverClient.post('/api/users').send({ displayName: 'Manager Menu Grant', username: 'manager-menu-grant', role: 'sales', allowedPages: ['dashboard'], initialPassword: '123456789012' })).status, 403)
  assert.equal((await approverClient.post('/api/users').send({ displayName: 'Sales With Grant', username: 'sales-with-grant', role: 'sales', canManageProducts: true, initialPassword: '123456789012' })).status, 403)
  assert.equal((await approverClient.post('/api/users').send({ displayName: 'Sales With Bypass', username: 'sales-with-bypass', role: 'sales', canBypassQuotationApproval: true, initialPassword: '123456789012' })).status, 403)
  const managerEditedViewer = await approverClient.patch(`/api/users/${createUserResponse.body.data.id}`).send({ displayName: 'ผู้ชมที่ผู้จัดการแก้ไข', version: updateUserResponse.body.data.version })
  assert.equal(managerEditedViewer.status, 200)
  assert.equal((await approverClient.post(`/api/users/${managerCreatesSales.body.data.id}/reset-password`).send({ newPassword: 'manager-can-reset' })).status, 200)
  assert.equal((await client.patch(`/api/users/${managerCreatesSales.body.data.id}`).send({ allowedPages: ['dashboard', 'audit'], version: managerCreatesSales.body.data.version })).status, 400)
  assert.equal((await approverClient.delete(`/api/users/${managerCreatesSales.body.data.id}`)).status, 200)
  assert.equal((await approverClient.patch(`/api/users/${usersResponse.body.data[0].id}`).send({ displayName: 'ห้ามแก้ Admin', version: usersResponse.body.data[0].version })).status, 403)
  assert.equal((await approverClient.post('/api/integrations/sap/test')).status, 403)
  const managerBypassDenied = await approverClient
    .post(`/api/quotations/${quotationResponse.body.data.id}/submit`)
    .send({ skipApproval: true })
  assert.equal(managerBypassDenied.status, 403)
  const adminBypassGrant = await client.patch(`/api/users/${usersResponse.body.data[0].id}`).send({
    canBypassQuotationApproval: true,
    version: usersResponse.body.data[0].version,
  })
  assert.equal(adminBypassGrant.status, 200)
  assert.equal(adminBypassGrant.body.data.canBypassQuotationApproval, true)
  const selfDecidedQuotation = await client.post('/api/quotations').send(quotationPayload)
  assert.equal(selfDecidedQuotation.status, 201)
  assert.equal(selfDecidedQuotation.body.data.skipApproval, false)
  const selfDecidedSubmission = await client
    .post(`/api/quotations/${selfDecidedQuotation.body.data.id}/submit`)
    .send({ skipApproval: true })
  assert.equal(selfDecidedSubmission.status, 200)
  assert.equal(selfDecidedSubmission.body.data.status, 'approved')
  assert.equal(selfDecidedSubmission.body.data.skipApproval, true)
  const selfDecidedHistory = await client.get(`/api/quotations/${selfDecidedQuotation.body.data.id}/history`)
  assert.equal(selfDecidedHistory.body.data.approvals.length, 0)
  assert.match(selfDecidedHistory.body.data.timeline[0].note, /ผู้จัดทำเลือกข้ามการอนุมัติ/)
  assert.ok(selfDecidedHistory.body.data.audit.some(event => event.action === 'self_approve_quotation'))
  const bypassAfterRevocationDraft = await client.post('/api/quotations').send(quotationPayload)
  assert.equal(bypassAfterRevocationDraft.status, 201)
  const adminBypassRevoked = await client.patch(`/api/users/${usersResponse.body.data[0].id}`).send({
    canBypassQuotationApproval: false,
    version: adminBypassGrant.body.data.version,
  })
  assert.equal(adminBypassRevoked.status, 200)
  assert.equal(adminBypassRevoked.body.data.canBypassQuotationApproval, false)
  const revokedBypassDenied = await client
    .post(`/api/quotations/${bypassAfterRevocationDraft.body.data.id}/submit`)
    .send({ skipApproval: true })
  assert.equal(revokedBypassDenied.status, 403)
  const insufficientCoverage = await client.post(`/api/quotations/${quotationResponse.body.data.id}/submit`)
  assert.equal(insufficientCoverage.status, 409)
  const raisedAuthority = await client.patch(`/api/users/${approverUser.body.data.id}`).send({ approvalLimit: 200000, version: approverUser.body.data.version })
  assert.equal(raisedAuthority.status, 200)
  const submittedResponse = await client.post(`/api/quotations/${quotationResponse.body.data.id}/submit`)
  assert.equal(submittedResponse.status, 200)
  assert.equal(submittedResponse.body.data.status, 'pending_approval')
  const directApprovalDenied = await client.patch(`/api/quotations/${quotationResponse.body.data.id}/status`).send({ status: 'approved' })
  assert.equal(directApprovalDenied.status, 409)
  const selfApprovalDenied = await client.post(`/api/quotations/${quotationResponse.body.data.id}/approval-decisions`).send({ decision: 'approved' })
  assert.equal(selfApprovalDenied.status, 403)
  const managerPolicyDenied = await approverClient.patch('/api/approval-settings').send({ enabled: false, allowSelfApproval: true, requireRejectionNote: false, version: 1 })
  assert.equal(managerPolicyDenied.status, 403)
  const loweredAuthority = await client.patch(`/api/users/${approverUser.body.data.id}`).send({ approvalLimit: 100000, version: raisedAuthority.body.data.version })
  assert.equal(loweredAuthority.status, 200)
  const overLimitDecision = await approverClient.post(`/api/quotations/${quotationResponse.body.data.id}/approval-decisions`).send({ decision: 'approved' })
  assert.equal(overLimitDecision.status, 403)
  const restoredAuthority = await client.patch(`/api/users/${approverUser.body.data.id}`).send({ approvalLimit: 200000, version: loweredAuthority.body.data.version })
  assert.equal(restoredAuthority.status, 200)
  const approvalInbox = await approverClient.get('/api/approvals')
  assert.equal(approvalInbox.status, 200)
  assert.equal(approvalInbox.body.actionableCount, 1)
  const approvedResponse = await approverClient.post(`/api/quotations/${quotationResponse.body.data.id}/approval-decisions`).send({ decision: 'approved', note: 'ตรวจสอบราคาและส่วนลดแล้ว' })
  assert.equal(approvedResponse.status, 200)
  assert.equal(approvedResponse.body.data.status, 'approved')
  const quotationsWithDecision = await client.get('/api/quotations')
  const approvedInList = quotationsWithDecision.body.data.find(item => item.id === quotationResponse.body.data.id)
  assert.equal(approvedInList.latestApprovalDecision, 'approved')
  assert.equal(approvedInList.latestApprovalBy, 'ผู้จัดการอนุมัติ')
  assert.equal(approvedInList.latestApprovalNote, 'ตรวจสอบราคาและส่วนลดแล้ว')
  assert.ok(approvedInList.latestApprovalAt)
  assert.ok(quotationsWithDecision.body.total >= 2, 'quotation list returns total count for pagination')
  const firstPage = await client.get('/api/quotations').query({ limit: 1, offset: 0 })
  assert.equal(firstPage.body.data.length, 1)
  assert.ok(firstPage.body.total >= 2)
  const secondPage = await client.get('/api/quotations').query({ limit: 1, offset: 1 })
  assert.equal(secondPage.body.data.length, 1)
  assert.notEqual(secondPage.body.data[0].id, firstPage.body.data[0].id)
  const searchByCustomer = await client.get('/api/quotations').query({ search: 'บริษัท ทดสอบ', limit: 50 })
  assert.equal(searchByCustomer.status, 200)
  assert.ok(searchByCustomer.body.data.length >= 1)
  assert.ok(searchByCustomer.body.total >= searchByCustomer.body.data.length)

  const rejectionFlowQuote = await client.post('/api/quotations').send(quotationPayload)
  assert.equal(rejectionFlowQuote.status, 201)
  assert.equal((await client.post(`/api/quotations/${rejectionFlowQuote.body.data.id}/submit`)).body.data.status, 'pending_approval')
  const rejectionWithoutReason = await approverClient.post(`/api/quotations/${rejectionFlowQuote.body.data.id}/approval-decisions`).send({ decision: 'rejected' })
  assert.equal(rejectionWithoutReason.status, 400)
  const rejectedResponse = await approverClient.post(`/api/quotations/${rejectionFlowQuote.body.data.id}/approval-decisions`).send({ decision: 'rejected', note: 'กรุณาตรวจส่วนลดอีกครั้ง' })
  assert.equal(rejectedResponse.status, 200)
  assert.equal(rejectedResponse.body.data.status, 'rejected')
  const revisionResponse = await client.post(`/api/quotations/${rejectionFlowQuote.body.data.id}/revisions`)
  assert.equal(revisionResponse.status, 201)
  assert.equal(revisionResponse.body.data.number, rejectionFlowQuote.body.data.number)
  assert.equal(revisionResponse.body.data.revisionNo, 1)
  assert.equal(revisionResponse.body.data.status, 'draft')
  const revisionDetail = await client.get(`/api/quotations/${revisionResponse.body.data.id}`)
  assert.equal(revisionDetail.body.data.lines.length, 1)
  const staleRevisionUpdate = await client.patch(`/api/quotations/${revisionResponse.body.data.id}`).send({
    ...quotationPayload,
    version: revisionResponse.body.data.version + 1,
    lines: [{ ...quotationPayload.lines[0], quantity: 8000 }],
  })
  assert.equal(staleRevisionUpdate.status, 409)
  const updatedRevision = await client.patch(`/api/quotations/${revisionResponse.body.data.id}`).send({
    ...quotationPayload,
    version: revisionResponse.body.data.version,
    lines: [{ ...quotationPayload.lines[0], quantity: 8000 }],
  })
  assert.equal(updatedRevision.status, 200)
  assert.equal(updatedRevision.body.data.revisionNo, 1)
  const resubmittedResponse = await client.post(`/api/quotations/${revisionResponse.body.data.id}/submit`)
  assert.equal(resubmittedResponse.status, 200)
  assert.equal(resubmittedResponse.body.data.status, 'pending_approval')
  const approvedAfterRevision = await approverClient.post(`/api/quotations/${revisionResponse.body.data.id}/approval-decisions`).send({ decision: 'approved', note: 'แก้ไขเรียบร้อย' })
  assert.equal(approvedAfterRevision.status, 200)
  const rejectionFlowHistory = await client.get(`/api/quotations/${revisionResponse.body.data.id}/history`)
  assert.deepEqual(rejectionFlowHistory.body.data.timeline.slice(0, 3).map(event => event.toStatus), ['approved', 'pending_approval', 'draft'])
  assert.ok(rejectionFlowHistory.body.data.audit.some(event => event.action === 'create_revision'))
  assert.ok(rejectionFlowHistory.body.data.audit.some(event => event.action === 'update_revision'))
  const revisionAwareDashboard = await client.get('/api/dashboard')
  assert.equal(revisionAwareDashboard.status, 200)
  assert.equal(new Set(revisionAwareDashboard.body.data.recentQuotations.map(quote => quote.number)).size, revisionAwareDashboard.body.data.recentQuotations.length)
  assert.ok(revisionAwareDashboard.body.data.onlineUsers.some(user => user.displayName === 'ฝ่ายขาย'))
  assert.equal(revisionAwareDashboard.body.data.onlineWindowMinutes, 5)
  // Approval rate from the decision trail: 2 approved of 3 decisions (incl. the one now 'sent') = 66.7%
  assert.equal(revisionAwareDashboard.body.data.decidedCount30Days, 3)
  assert.equal(revisionAwareDashboard.body.data.closeRate30Days, 66.7)
  assert.equal(revisionAwareDashboard.body.data.closeRateChange, null, 'no prior-period decisions → no misleading comparison')
  const rawMonthValue = await pg.query("SELECT sum(grand_total) total FROM quotations WHERE quote_date >= date_trunc('month',CURRENT_DATE)")
  assert.ok(Number(revisionAwareDashboard.body.data.valueThisMonth) < Number(rawMonthValue.rows[0].total), 'dashboard must not double-count rejected source revisions')

  const sentResponse = await client.patch(`/api/quotations/${quotationResponse.body.data.id}/status`).send({ status: 'sent', note: 'ส่งให้ลูกค้าแล้ว' })
  assert.equal(sentResponse.status, 200)
  assert.equal(sentResponse.body.data.status, 'sent')
  assert.equal(sentResponse.body.data.number, quotationResponse.body.data.number)
  assert.equal(sentResponse.body.data.quote_number, undefined)
  const pdfAuditResponse = await client.post(`/api/quotations/${quotationResponse.body.data.id}/events`).send({ event: 'print_or_save_pdf' })
  assert.equal(pdfAuditResponse.status, 201)

  const historyResponse = await client.get(`/api/quotations/${quotationResponse.body.data.id}/history`)
  assert.equal(historyResponse.status, 200)
  assert.equal(historyResponse.body.data.timeline[0].toStatus, 'sent')
  assert.equal(historyResponse.body.data.timeline.length, 4)
  assert.equal(historyResponse.body.data.approvals.length, 1)
  assert.equal(historyResponse.body.data.approvals[0].approverLimit, 200000)
  assert.equal(historyResponse.body.data.audit[0].action, 'print_or_save_pdf')
  assert.ok(historyResponse.body.data.audit.some(event => event.action === 'change_status'))
  const auditLogResponse = await client.get('/api/audit-logs').query({ entityType: 'quotation', limit: 20 })
  assert.equal(auditLogResponse.status, 200)
  assert.ok(auditLogResponse.body.total >= 1)
  assert.ok(auditLogResponse.body.data.every(event => event.entityType === 'quotation'))
  assert.ok(Array.isArray(auditLogResponse.body.facets.actions))
  assert.equal((await salesClient.get('/api/audit-logs')).status, 403)
  const loginActivity = await client.get('/api/login-activity')
  assert.equal(loginActivity.status, 200)
  assert.ok(loginActivity.body.total >= 1)
  assert.ok(loginActivity.body.data.every(event => ['login_success', 'login_failed', 'logout'].includes(event.action)))
  assert.ok(loginActivity.body.data.some(event => event.action === 'login_success' && event.username))
  assert.equal((await approverClient.get('/api/login-activity')).status, 200)
  assert.equal((await salesClient.get('/api/login-activity')).status, 403)
  const scopedLoginActivity = await client.get('/api/login-activity').query({ userId: approverUser.body.data.id })
  assert.equal(scopedLoginActivity.status, 200)
  assert.ok(scopedLoginActivity.body.data.every(event => event.username === 'approver'))
  const auditExportEvent = await client.post('/api/audit-logs/export-event').send({ count: auditLogResponse.body.data.length })
  assert.equal(auditExportEvent.status, 201)
  const exportedAudit = await pg.query("SELECT after_data FROM audit_logs WHERE action='export_audit_logs' ORDER BY id DESC LIMIT 1")
  assert.equal(Number(exportedAudit.rows[0].after_data.exportedCount), auditLogResponse.body.data.length)
  const currentApprovalSettings = await client.get('/api/approval-settings')
  assert.equal(currentApprovalSettings.status, 200)
  assert.equal(currentApprovalSettings.body.data.approvalRequiredFrom, 0)
  const thresholdSettings = await client.patch('/api/approval-settings').send({
    enabled: true,
    allowSelfApproval: false,
    requireRejectionNote: true,
    approvalRequiredFrom: 200000,
    version: currentApprovalSettings.body.data.version,
  })
  assert.equal(thresholdSettings.status, 200)
  assert.equal(thresholdSettings.body.data.approvalRequiredFrom, 200000)
  const belowThresholdQuotation = await client.post('/api/quotations').send(quotationPayload)
  assert.equal(belowThresholdQuotation.status, 201)
  const autoApprovedResponse = await client.post(`/api/quotations/${belowThresholdQuotation.body.data.id}/submit`)
  assert.equal(autoApprovedResponse.status, 200)
  assert.equal(autoApprovedResponse.body.data.status, 'approved')
  const belowThresholdHistory = await client.get(`/api/quotations/${belowThresholdQuotation.body.data.id}/history`)
  assert.equal(belowThresholdHistory.status, 200)
  assert.equal(belowThresholdHistory.body.data.approvals.length, 0)
  assert.equal(belowThresholdHistory.body.data.timeline[0].toStatus, 'approved')
  const customShippingQuotation = await client.post('/api/quotations').send({
    ...quotationPayload,
    shippingRateId: null,
    customShipping: { name: 'ค่าขนส่งไปหน้างาน', description: 'กำหนดเฉพาะเอกสาร', amount: 2000 },
  })
  assert.equal(customShippingQuotation.status, 201)
  assert.equal(customShippingQuotation.body.data.total, 128391.44)
  const customShippingDetail = await client.get(`/api/quotations/${customShippingQuotation.body.data.id}`)
  assert.equal(customShippingDetail.body.data.shipping_rate_id, null)
  assert.equal(customShippingDetail.body.data.shipping_snapshot.custom, true)
  assert.equal(Number(customShippingDetail.body.data.shipping_amount), 2000)
  const searchStartedAt = Date.now()
  // PGlite is a single in-process WASM database, so exercise parallel API reads
  // in a realistic batch without overrunning the emulator's socket bridge.
  const concurrentSearches = []
  for (let batchStart = 0; batchStart < 12; batchStart += 3) {
    const batch = await Promise.all(Array.from({ length: 3 }, (_, batchIndex) => {
      const index = batchStart + batchIndex
      return client.get('/api/products').query({ search: index % 2 ? 'SAP-V001' : 'NO-SUCH-PRODUCT-9F18A', limit: 50 })
    }))
    concurrentSearches.push(...batch)
  }
  assert.ok(concurrentSearches.every(response => response.status === 200))
  assert.ok(concurrentSearches.filter((_, index) => index % 2).every(response => response.body.count >= 1))
  assert.ok(concurrentSearches.filter((_, index) => index % 2 === 0).every(response => response.body.count === 0))
  assert.ok(Date.now() - searchStartedAt < 10000, '12 concurrent product searches should finish within 10 seconds')
  const outbox = await pg.query("SELECT count(*) count FROM integration_outbox WHERE event_type='quotation.sap.create'")
  assert.equal(Number(outbox.rows[0].count), 1)
  const companyAudit = await pg.query("SELECT count(*) count FROM audit_logs WHERE entity_type='company' AND action='update'")
  assert.equal(Number(companyAudit.rows[0].count), 1)
  const resetPasswordResponse = await client.post(`/api/users/${createUserResponse.body.data.id}/reset-password`).send({ newPassword: '999999999999' })
  assert.equal(resetPasswordResponse.status, 200)
  const revokedSalesSession = await salesClient.get('/api/auth/me')
  assert.equal(revokedSalesSession.status, 401)
  const resetLoginClient = request.agent(app)
  const resetLogin = await resetLoginClient.post('/api/auth/login').send({ companyCode: 'FINFAST', username: 'new-sales', password: '999999999999' })
  assert.equal(resetLogin.body.data.mustChangePassword, false)
  const deleteSelfDenied = await client.delete(`/api/users/${usersResponse.body.data[0].id}`)
  assert.equal(deleteSelfDenied.status, 400)
  const deleteUserResponse = await client.delete(`/api/users/${createUserResponse.body.data.id}`)
  assert.equal(deleteUserResponse.status, 200)
  assert.equal((await resetLoginClient.get('/api/auth/me')).status, 401)
  const deletedLogin = await request(app).post('/api/auth/login').send({ companyCode: 'FINFAST', username: 'new-sales', password: '999999999999' })
  assert.equal(deletedLogin.status, 401)
  const usersAfterDelete = await client.get('/api/users')
  assert.ok(!usersAfterDelete.body.data.some(user => user.id === createUserResponse.body.data.id))
  const deleteAudit = await pg.query("SELECT count(*) count FROM audit_logs WHERE entity_type='user' AND action='delete' AND entity_id=$1", [createUserResponse.body.data.id])
  assert.equal(Number(deleteAudit.rows[0].count), 1)
  const logoutResponse = await client.post('/api/auth/logout')
  assert.equal(logoutResponse.status, 200)
  assert.equal((await client.get('/api/auth/me')).status, 401)
  await pg.close()
})

test('catalog additions require admin/manager or a granted sales user', async () => {
  const { pg, db } = await createTestDatabase()
  const sap = { enabled: false, testConnection: async () => ({ connected: false }) }
  const app = createApp({ db, sap, config: { NODE_ENV: 'test', CORS_ORIGIN: 'http://localhost', SAP_B1_BASE_URL: '', AUTH_COOKIE_NAME: 'finfast_perm_session', SESSION_TTL_HOURS: 8, ONLINE_WINDOW_MINUTES: 5 } })
  const admin = request.agent(app)
  await admin.post('/api/auth/login').send({ companyCode: 'FINFAST', username: 'sales', password: 'TestAdmin!2026' })
  await admin.post('/api/auth/change-password').send({ currentPassword: 'TestAdmin!2026', newPassword: '123456' })

  const salesUser = await admin.post('/api/users').send({ displayName: 'เซลส์คลัง', username: 'catalog-sales', role: 'sales', initialPassword: '123456789012' })
  assert.equal(salesUser.status, 201)
  assert.equal(salesUser.body.data.canManageProducts, false)

  const sales = request.agent(app)
  assert.equal((await sales.post('/api/auth/login').send({ companyCode: 'FINFAST', username: 'catalog-sales', password: '123456789012' })).status, 200)

  const deniedProduct = await sales.post('/api/products').send({ sku: 'SALES-DENY-1', name: 'ห้ามเพิ่มสินค้า', unit: 'ชิ้น', price: 10 })
  assert.equal(deniedProduct.status, 403)

  const granted = await admin.patch(`/api/users/${salesUser.body.data.id}`).send({ canManageProducts: true, version: salesUser.body.data.version })
  assert.equal(granted.status, 200)
  assert.equal(granted.body.data.canManageProducts, true)

  const allowedProduct = await sales.post('/api/products').send({ sku: 'SALES-ALLOW-1', name: 'เพิ่มได้แล้ว', unit: 'ชิ้น', price: 10 })
  assert.equal(allowedProduct.status, 201)

  const noPriceProduct = await sales.post('/api/products').send({ sku: 'SALES-NO-PRICE-1', name: 'สินค้ายังไม่มีราคา', unit: 'ชิ้น', price: null })
  assert.equal(noPriceProduct.status, 201)
  assert.equal(noPriceProduct.body.data.price, null)

  // Bulk import remains an admin/manager-only feature even for a granted sales user.
  const importDenied = await sales.post('/api/products/import').send({ items: [{ sku: 'X-1', name: 'x', unit: 'ชิ้น', price: 1 }] })
  assert.equal(importDenied.status, 403)

  // Demoting to viewer must clear the grant even when the caller omits the flag,
  // otherwise a later promotion back to sales silently re-arms catalog rights.
  const demotedWithoutFlag = await admin.patch(`/api/users/${salesUser.body.data.id}`).send({ role: 'viewer', version: granted.body.data.version })
  assert.equal(demotedWithoutFlag.status, 200)
  assert.equal(demotedWithoutFlag.body.data.canManageProducts, false)
  const repromoted = await admin.patch(`/api/users/${salesUser.body.data.id}`).send({ role: 'sales', version: demotedWithoutFlag.body.data.version })
  assert.equal(repromoted.status, 200)
  assert.equal(repromoted.body.data.canManageProducts, false, 'promotion back to sales must not restore a revoked grant')
  const blockedAfterRepromote = await sales.post('/api/products').send({ sku: 'SALES-DENY-3', name: 'ห้ามหลังเลื่อนกลับ', unit: 'ชิ้น', price: 10 })
  assert.equal(blockedAfterRepromote.status, 403)
  const regranted = await admin.patch(`/api/users/${salesUser.body.data.id}`).send({ canManageProducts: true, version: repromoted.body.data.version })
  assert.equal(regranted.status, 200)

  // Demoting to viewer clears the grant so catalog writes are blocked again.
  const demoted = await admin.patch(`/api/users/${salesUser.body.data.id}`).send({ role: 'viewer', canManageProducts: true, version: regranted.body.data.version })
  assert.equal(demoted.status, 200)
  assert.equal(demoted.body.data.canManageProducts, false)
  const blockedAfterDemote = await sales.post('/api/products').send({ sku: 'SALES-DENY-2', name: 'ห้ามอีกครั้ง', unit: 'ชิ้น', price: 10 })
  assert.equal(blockedAfterDemote.status, 403)
  await pg.close()
})

test('login sweeps from one origin are rate limited', async () => {
  const { pg, db } = await createTestDatabase()
  const sap = { enabled: false, testConnection: async () => ({ connected: false }) }
  const app = createApp({ db, sap, config: { NODE_ENV: 'test', CORS_ORIGIN: 'http://localhost', SAP_B1_BASE_URL: '', AUTH_COOKIE_NAME: 'finfast_rate_session', SESSION_TTL_HOURS: 8, ONLINE_WINDOW_MINUTES: 5 } })
  // Per-account lockout never fires for an attacker walking through usernames, and
  // every attempt burns a scrypt on the libuv threadpool.
  let limitedAfter = null
  for (let attempt = 1; attempt <= 40 && limitedAfter === null; attempt++) {
    const response = await request(app).post('/api/auth/login').send({ companyCode: 'FINFAST', username: `ghost-${attempt}`, password: 'wrong-password' })
    if (response.status === 429) limitedAfter = attempt
    else assert.equal(response.status, 401, `attempt ${attempt} should be rejected as bad credentials`)
  }
  assert.ok(limitedAfter, 'a username sweep must eventually be rate limited')
  assert.ok(limitedAfter > 5, `real users must not be limited this early (limited after ${limitedAfter})`)
  await pg.close()
})
