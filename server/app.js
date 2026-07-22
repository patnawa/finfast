import express from 'express'
import cors from 'cors'
import helmet from 'helmet'
import pinoHttp from 'pino-http'
import crypto from 'node:crypto'
import { z } from 'zod'
import Decimal from 'decimal.js'
import { resolveApprovalOutcome } from './approval-policy.js'
import { calculateQuoteTotalsExact } from './calculations.js'
import { createSessionToken, decoyCredentials, hashPassword, hashSessionToken, parseCookies, sessionCookie, validatePassword, verifyPassword } from './auth.js'
import { MENU_IDS, effectiveMenuPermissions, normalizeMenuPermissions } from './menu-permissions.js'
import { buildPromptPayPayload } from './promptpay.js'
import { deliverMessage } from './notifier.js'
import { buildEtaxInvoiceXml } from './etax.js'
import { isValidThaiTaxId, buildGeneralJournal, journalToCsv } from './accounting.js'

const uuid = z.string().uuid()
const quotationStatuses = ['draft', 'pending_approval', 'approved', 'sent', 'rejected', 'expired', 'cancelled']
const DECIMAL_TEXT = /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/
const decimalInput = ({ name, scale, min = null, max = null }) => z.preprocess(
  value => {
    if (typeof value === 'number') return Number.isFinite(value) ? String(value) : value
    return typeof value === 'string' ? value.trim() : value
  },
  z.string().regex(DECIMAL_TEXT, `${name} must be a decimal value`).superRefine((value, context) => {
    const parsed = new Decimal(value)
    if (!parsed.isFinite()) context.addIssue({ code: 'custom', message: `${name} must be finite` })
    if (parsed.decimalPlaces() > scale) context.addIssue({ code: 'custom', message: `${name} supports at most ${scale} decimal places` })
    if (min !== null && parsed.lt(min)) context.addIssue({ code: 'custom', message: `${name} is below the allowed minimum` })
    if (max !== null && parsed.gt(max)) context.addIssue({ code: 'custom', message: `${name} is above the allowed maximum` })
  }),
)
const optionalIsoDate = value => value ? z.iso.date().parse(value) : null
const optionalQuotationStatus = value => value ? z.enum(quotationStatuses).parse(value) : ''
const customerInput = z.object({
  id: z.string().uuid().optional(), name: z.string().trim().min(2).max(255),
  taxId: z.string().trim().max(20).optional().nullable(), phone: z.string().trim().max(50).optional().nullable(),
  email: z.string().trim().email().optional().nullable().or(z.literal('')), contact: z.string().trim().max(255).optional().nullable(),
  address: z.string().trim().max(2000).optional().nullable(), paymentTermsDays: z.coerce.number().int().min(0).max(3650).default(0),
  creditLimit: z.preprocess(value => value === '' || value === null || value === undefined ? null : value, decimalInput({ name: 'creditLimit', scale: 2, min: 0, max: '1000000000000' }).nullable()).optional(),
  creditHold: z.boolean().optional(),
  lineUserId: z.string().trim().max(64).optional().nullable(),
})
const quoteLineInput = z.object({
  productId: z.string().uuid().optional().nullable(), sku: z.string().max(80).optional().nullable(),
  description: z.string().min(1).max(1000),
  quantity: decimalInput({ name: 'quantity', scale: 4, min: '0.0001', max: '1000000' }),
  unit: z.string().min(1).max(50),
  unitPrice: decimalInput({ name: 'unitPrice', scale: 4, min: 0, max: '1000000' }),
  discountPercent: decimalInput({ name: 'discountPercent', scale: 4, min: 0, max: 100 }).default('0'),
  discountSteps: z.array(decimalInput({ name: 'discountStep', scale: 4, min: 0, max: 100 })).max(5).optional(),
  priceOverrideReason: z.string().trim().max(500).optional().nullable(),
  taxCode: z.string().max(30).optional().nullable(),
})
const customShippingInput = z.object({
  name: z.string().trim().min(2).max(255),
  description: z.string().trim().max(2000).optional().nullable(),
  amount: decimalInput({ name: 'shipping amount', scale: 2, min: 0, max: '1000000000000' }),
})
const quotationInput = z.object({
  issuerCompanyId: z.string().uuid().optional(),
  shippingRateId: z.string().uuid().optional().nullable(),
  shippingRateVersion: z.coerce.number().int().positive().optional().nullable(),
  customShipping: customShippingInput.optional().nullable(),
  skipApproval: z.boolean().default(false),
  taxInclusive: z.boolean().default(false),
  idempotencyKey: z.string().uuid().optional(),
  customer: customerInput, quoteDate: z.iso.date().transform(value => new Date(`${value}T00:00:00.000Z`)), validityDays: z.coerce.number().int().min(1).max(365).default(3),
  taxRate: decimalInput({ name: 'taxRate', scale: 4, min: 0, max: 100 }).default('7'), creditTerms: z.string().max(2000).optional().nullable(),
  deliveryTerms: z.string().max(2000).optional().nullable(), notes: z.string().max(5000).optional().nullable(),
  salesPersonName: z.string().max(255).optional(), lines: z.array(quoteLineInput).min(1).max(500),
})
const quotationUpdateInput = quotationInput.extend({ version: z.coerce.number().int().positive() })
const usernameField = z.string().trim().min(3).max(50).regex(/^[a-zA-Z0-9._-]+$/, 'ชื่อผู้ใช้ใช้ได้เฉพาะ a-z 0-9 . _ -')
const userInput = z.object({
  displayName: z.string().trim().min(2).max(255), username: usernameField,
  role: z.enum(['admin', 'manager', 'sales', 'viewer']), jobTitle: z.string().trim().max(120).optional().nullable(),
  phone: z.string().trim().max(50).optional().nullable(), sapEmployeeId: z.coerce.number().int().positive().optional().nullable(),
  canApproveQuotations: z.boolean().optional(), approvalLimit: z.coerce.number().min(0).max(Number.MAX_SAFE_INTEGER).optional().nullable(),
  canManageProducts: z.boolean().optional(),
  canBypassQuotationApproval: z.boolean().optional(),
  allowedPages: z.array(z.enum(MENU_IDS)).max(MENU_IDS.length).optional(),
})
const createUserInput = userInput.extend({ initialPassword: z.string().min(6).max(128) })
const loginInput = z.object({ companyCode: z.string().trim().min(2).max(30).default('FINFAST'), username: z.string().trim().min(1).max(50), password: z.string().min(1).max(128) })
const companyInput = z.object({
  legalName: z.string().trim().min(2).max(255), taxId: z.string().trim().max(20).nullable().default(null),
  address: z.string().trim().max(2000).nullable().default(null), phone: z.string().trim().max(50).nullable().default(null),
  email: z.string().trim().email().max(255).nullable().or(z.literal('')).default(''),
  website: z.string().trim().url().max(255).nullable().or(z.literal('')).default(''),
  currencyCode: z.string().trim().length(3).transform(value => value.toUpperCase()),
  defaultTaxRate: decimalInput({ name: 'defaultTaxRate', scale: 4, min: 0, max: 100 }),
  quotePrefix: z.string().trim().min(1).max(10).regex(/^[A-Za-z0-9-]+$/).transform(value => value.toUpperCase()),
  quotationFooter: z.string().trim().max(1000).nullable().default(null),
  promptpayId: z.string().trim().regex(/^[0-9-]*$/, 'PromptPay ID ต้องเป็นตัวเลข').max(20).nullable().or(z.literal('')).default(''),
  version: z.coerce.number().int().positive(),
})
const issuerCompanyFields = {
  companyCode: z.string().trim().min(2).max(30).regex(/^[A-Za-z0-9-]+$/).transform(value => value.toUpperCase()),
  legalName: z.string().trim().min(2).max(255),
  branchName: z.string().trim().max(255).nullable().default(null),
  taxId: z.string().trim().max(20).nullable().default(null),
  address: z.string().trim().max(2000).nullable().default(null),
  phone: z.string().trim().max(50).nullable().default(null),
  email: z.string().trim().email().max(255).nullable().or(z.literal('')).default(''),
  website: z.string().trim().url().max(255).nullable().or(z.literal('')).default(''),
  logoData: z.string().max(3000000).regex(/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/).nullable().default(null),
  quotationFooter: z.string().trim().max(1000).nullable().default(null),
  currencyCode: z.string().trim().length(3).transform(value => value.toUpperCase()).default('THB'),
  defaultTaxRate: decimalInput({ name: 'defaultTaxRate', scale: 4, min: 0, max: 100 }).default('7'),
  invoicePrefix: z.string().trim().min(1).max(10).regex(/^[A-Za-z0-9-]+$/).transform(value => value.toUpperCase()).default('INV'),
  receiptPrefix: z.string().trim().min(1).max(10).regex(/^[A-Za-z0-9-]+$/).transform(value => value.toUpperCase()).default('RE'),
  creditNotePrefix: z.string().trim().min(1).max(10).regex(/^[A-Za-z0-9-]+$/).transform(value => value.toUpperCase()).default('CN'),
  debitNotePrefix: z.string().trim().min(1).max(10).regex(/^[A-Za-z0-9-]+$/).transform(value => value.toUpperCase()).default('DN'),
  deliveryNotePrefix: z.string().trim().min(1).max(10).regex(/^[A-Za-z0-9-]+$/).transform(value => value.toUpperCase()).default('DL'),
  isDefault: z.boolean().default(false),
  active: z.boolean().default(true),
}
const issuerCompanyInput = z.object(issuerCompanyFields)
const issuerCompanyUpdateInput = z.object(issuerCompanyFields).extend({ version: z.coerce.number().int().positive() })
const nullableProductPrice = z.preprocess(
  value => value === '' || value === null || value === undefined ? null : value,
  decimalInput({ name: 'product price', scale: 4, min: 0, max: '1000000000000' }).nullable(),
)
const productInput = z.object({
  sku: z.string().trim().min(1).max(80).transform(value => value.toUpperCase()),
  sapItemCode: z.string().trim().max(50).optional().nullable(),
  name: z.string().trim().min(2).max(500),
  family: z.string().trim().min(1).max(255).default('สินค้าเพิ่มเอง'),
  category: z.string().trim().min(1).max(255).default('สินค้าอื่น ๆ'),
  size: z.string().trim().max(80).optional().nullable(),
  pn: z.string().trim().max(80).optional().nullable(),
  thickness: z.string().trim().max(80).optional().nullable(),
  unit: z.string().trim().min(1).max(50),
  price: nullableProductPrice,
  cost: nullableProductPrice,
  trackStock: z.boolean().default(false),
  reorderPoint: decimalInput({ name: 'reorderPoint', scale: 4, min: 0, max: '1000000000000' }).default('0'),
  initialStock: decimalInput({ name: 'initialStock', scale: 4, min: 0, max: '1000000000000' }).default('0'),
  imagePath: z.string().trim().max(500).optional().nullable(),
})
const productUpdateInput = productInput.omit({ initialStock: true }).partial().extend({ version: z.coerce.number().int().positive() })
const shippingRateFields = {
  code: z.string().trim().min(1).max(40).regex(/^[A-Za-z0-9._-]+$/, 'รหัสใช้ได้เฉพาะ a-z 0-9 . _ -').transform(value => value.toUpperCase()),
  name: z.string().trim().min(2).max(255),
  description: z.string().trim().max(2000).optional().nullable(),
  amount: decimalInput({ name: 'shipping amount', scale: 2, min: 0, max: '1000000000000' }),
  active: z.boolean().default(true),
}
const shippingRateInput = z.object(shippingRateFields)
const shippingRateUpdateInput = shippingRateInput.extend({ version: z.coerce.number().int().positive() })
const pdfDownloadInput = z.object({
  filename: z.string().trim().min(1).max(180),
  base64: z.string().min(8).max(7_000_000).regex(/^[A-Za-z0-9+/]+={0,2}$/),
})
const xlsxDownloadInput = z.object({
  filename: z.string().trim().min(1).max(180),
  base64: z.string().min(8).max(7_000_000).regex(/^[A-Za-z0-9+/]+={0,2}$/),
})

const parseLimit = (value, fallback, maximum) => z.coerce.number().int().min(1).max(maximum).default(fallback).parse(value)
const parseOffset = value => z.coerce.number().int().min(0).max(1_000_000).default(0).parse(value)

// Never write credentials or capability download tokens to the container log.
// Docker's json-file logs commonly live much longer than the session itself and
// are often copied to a central log system, so a restricted log file is not a
// sufficient secret boundary.
export const httpLoggerOptions = nodeEnv => ({
  level: nodeEnv === 'test' ? 'silent' : 'info',
  quietReqLogger: true,
  redact: {
    paths: ['req.headers.cookie', 'req.headers.authorization', 'res.headers["set-cookie"]'],
    censor: '[Redacted]',
  },
  autoLogging: {
    ignore: req => req.url === '/api/health' || /^\/api\/(?:pdf|xlsx)-downloads\/[^/?]+(?:[?#].*)?$/.test(req.url),
  },
})

const requireRoles = (...roles) => (req, _res, next) => {
  if (!req.context.user_id || !roles.includes(req.context.user_role)) return next(Object.assign(new Error('คุณไม่มีสิทธิ์ดำเนินการนี้'), { status: 403 }))
  next()
}

const requireMenuAccess = (...pages) => (req, _res, next) => {
  const allowed = req.context.allowed_pages || []
  if (!req.context.user_id || !pages.some(page => allowed.includes(page))) {
    return next(Object.assign(new Error('Admin ยังไม่ได้เปิดสิทธิ์เมนูนี้ให้คุณ'), { status: 403, code: 'menu_access_denied' }))
  }
  next()
}

// Catalog is shared master data: admin and manager may manage it by role, and a
// sales user may be granted the same via can_manage_products. Viewer never can.
const requireProductManagement = (req, _res, next) => {
  const role = req.context.user_role
  const allowed = ['admin', 'manager'].includes(role) || (role === 'sales' && req.context.can_manage_products)
  if (!req.context.user_id || !allowed) return next(Object.assign(new Error('คุณไม่มีสิทธิ์จัดการคลังสินค้า'), { status: 403 }))
  next()
}

const validateQuoteProducts = async (client, companyId, lines, context, customerId = null) => {
  const productIds = [...new Set(lines.map(line => line.productId).filter(Boolean))]
  if (!productIds.length) return lines
  const products = await client.query(
    'SELECT id,sku,name,unit,price,cost,version FROM products WHERE company_id=$1 AND active=true AND id=ANY($2::uuid[])',
    [companyId, productIds],
  )
  if (products.rowCount !== productIds.length) {
    throw Object.assign(new Error('พบสินค้าที่ไม่อยู่ในบริษัทนี้หรือถูกปิดใช้งาน'), { status: 400, code: 'invalid_reference' })
  }

  // A contract price for this customer becomes their effective catalog price.
  const contractPrices = new Map()
  if (customerId) {
    const cp = await client.query('SELECT product_id,price FROM customer_prices WHERE company_id=$1 AND customer_id=$2 AND product_id=ANY($3::uuid[])', [companyId, customerId, productIds])
    for (const row of cp.rows) contractPrices.set(row.product_id, new Decimal(String(row.price)))
  }
  const byId = new Map(products.rows.map(product => [product.id, product]))
  // Quoting a price the catalog does not carry is a financial decision, so it
  // is gated on a right only an admin can grant: the admin/manager roles, or
  // can_manage_products on a sales user. It deliberately does NOT demand a
  // written reason -- the editor has no field for one, and requiring a value the
  // UI cannot send blocks every off-catalog quotation outright.
  const canOverridePrice = ['admin', 'manager'].includes(context.user_role) || Boolean(context.can_manage_products)
  return lines.map(line => {
    if (!line.productId) return line
    const product = byId.get(line.productId)
    const requestedPrice = new Decimal(line.unitPrice)
    const catalogPrice = product.price === null || product.price === undefined ? null : new Decimal(String(product.price))
    const contractPrice = contractPrices.get(line.productId) ?? null
    const effectivePrice = contractPrice ?? catalogPrice
    const differsFromCatalog = effectivePrice === null || !requestedPrice.eq(effectivePrice)
    if (differsFromCatalog && !canOverridePrice) {
      const message = effectivePrice === null
        ? 'สินค้านี้ยังไม่มีราคาใน Catalog ต้องให้ผู้ที่ Admin มอบสิทธิ์จัดการคลังสินค้าเป็นผู้กำหนดราคา'
        : 'ราคาที่เสนอไม่ตรงกับราคาที่กำหนด ต้องให้ผู้ที่ Admin มอบสิทธิ์จัดการคลังสินค้าเป็นผู้กำหนดราคา'
      throw Object.assign(new Error(message), { status: 403, code: 'price_override_required' })
    }
    // Quoting below cost erodes margin, so it needs the same price-override right.
    const catalogCost = product.cost === null || product.cost === undefined ? null : new Decimal(String(product.cost))
    if (catalogCost !== null && requestedPrice.lt(catalogCost) && !canOverridePrice) {
      throw Object.assign(new Error('ราคาที่เสนอต่ำกว่าต้นทุนสินค้า ต้องให้ผู้ที่ได้รับสิทธิ์เป็นผู้อนุมัติราคา'), { status: 403, code: 'below_cost_price' })
    }

    return {
      ...line,
      sku: product.sku,
      // The UI may append an audited pipe length/standard to the catalog name;
      // arbitrary replacement text is never allowed to replace the master name.
      description: String(line.description || '').startsWith(product.name) ? line.description : product.name,
      unit: product.unit,
      unitPrice: (effectivePrice && !differsFromCatalog ? effectivePrice : requestedPrice).toFixed(4),
      productVersion: product.version,
    }
  })
}

const quotationRequestFingerprint = input => {
  const { idempotencyKey: _ignored, ...withoutKey } = input
  return crypto.createHash('sha256').update(JSON.stringify(withoutKey)).digest('hex')
}

const rejectUnsupportedTaxCodes = lines => {
  if (lines.some(line => line.taxCode)) {
    throw Object.assign(new Error('ยังไม่มี tax policy ของ taxCode นี้ กรุณาใช้ VAT rate ของเอกสารหรือกำหนด tax mapping ก่อน'), { status: 400, code: 'unsupported_tax_code' })
  }
}

const calculateQuoteTotalsForApi = (lines, taxRate, shippingAmount, options) => {
  try {
    return calculateQuoteTotalsExact(lines, taxRate, shippingAmount, options)
  } catch (error) {
    throw Object.assign(error, { status: 400, code: 'calculation_validation_error' })
  }
}

const nextSequence = async (client, companyId, type, period) => {
  const result = await client.query(`
    INSERT INTO document_sequences(company_id,document_type,period,next_number) VALUES($1,$2,$3,2)
    ON CONFLICT(company_id,document_type,period) DO UPDATE SET next_number=document_sequences.next_number+1,updated_at=now()
    RETURNING next_number-1 current_number`, [companyId, type, period])
  return result.rows[0].current_number
}

const customerDto = row => ({
  id: row.id, code: row.customer_code, sapCardCode: row.sap_card_code, name: row.name,
  taxId: row.tax_id, taxIdValid: isValidThaiTaxId(row.tax_id).valid, phone: row.phone, email: row.email, contact: row.contact_name,
  address: row.address, paymentTermsDays: row.payment_terms_days, active: row.active,
  creditLimit: row.credit_limit === null || row.credit_limit === undefined ? null : Number(row.credit_limit), creditHold: Boolean(row.credit_hold), lineUserId: row.line_user_id || null,
  archivedAt: row.archived_at, archiveReason: row.archive_reason,
  ...(row.quotation_count !== undefined ? { quotationCount: Number(row.quotation_count || 0) } : {}),
  ...(row.last_quotation_at !== undefined ? { lastQuotationAt: row.last_quotation_at } : {}),
  sapSyncStatus: row.sap_sync_status, version: row.version, createdAt: row.created_at, updatedAt: row.updated_at,
})
const customerSnapshot = row => ({
  id: row.id, code: row.customer_code, sapCardCode: row.sap_card_code, name: row.name,
  taxId: row.tax_id, phone: row.phone, email: row.email, contact: row.contact_name,
  address: row.address, paymentTermsDays: row.payment_terms_days,
})
const quotationCustomerSnapshot = (row, input, provided = {}) => {
  const snapshot = customerSnapshot(row)
  const nullableFields = ['taxId', 'phone', 'email', 'contact', 'address']
  if (Object.hasOwn(provided, 'name')) snapshot.name = input.name
  for (const field of nullableFields) if (Object.hasOwn(provided, field)) snapshot[field] = input[field] || null
  if (Object.hasOwn(provided, 'paymentTermsDays')) snapshot.paymentTermsDays = input.paymentTermsDays
  return snapshot
}
// issuer_snapshot freezes issuer text fields onto the document. Binary logo data
// lives once in document_assets and is resolved only by the detail endpoint.
const QUOTATION_LIST_FIELDS = [
  'id', 'company_id', 'quote_number', 'base_quote_number', 'revision_no', 'revised_from_id',
  'customer_id', 'customer_snapshot', 'quote_date', 'valid_until', 'status',
  'subtotal', 'discount_total', 'tax_rate', 'tax_total', 'grand_total', 'tax_inclusive',
  'shipping_rate_id', 'shipping_snapshot', 'shipping_amount',
  'sales_person_name', 'sales_person_title', 'issuer_company_id',
  'sap_doc_entry', 'sap_doc_num', 'sap_sync_status',
  'submitted_at', 'submitted_by', 'approved_at', 'approved_by',
  'approval_bypass',
  'created_by', 'created_at', 'updated_at', 'version',
]
const quotationListColumns = (alias = '') => {
  const prefix = alias ? `${alias}.` : ''
  return `${QUOTATION_LIST_FIELDS.map(field => prefix + field).join(',')},${prefix}issuer_snapshot->>'legalName' issuer_company_name`
}

const quoteDto = row => ({
  id: row.id, number: row.base_quote_number || row.quote_number, storageNumber: row.quote_number, revisionNo: Number(row.revision_no || 0), revisedFromId: row.revised_from_id || null, customer: row.customer_snapshot?.name || row.customer_name, customerId: row.customer_id,
  date: row.quote_date, validUntil: row.valid_until, total: Number(row.grand_total), status: row.status, taxInclusive: Boolean(row.tax_inclusive),
  shippingRateId: row.shipping_rate_id || null, shippingName: row.shipping_snapshot?.name || null, shippingAmount: Number(row.shipping_amount || 0),
  sapDocEntry: row.sap_doc_entry, sapDocNum: row.sap_doc_num, sapSyncStatus: row.sap_sync_status,
  issuerCompanyId: row.issuer_company_id, issuerCompanyName: row.issuer_snapshot?.legalName || row.issuer_company_name,
  salesPersonName: row.sales_person_name, salesPersonTitle: row.sales_person_title,
  createdBy: row.created_by, submittedAt: row.submitted_at, submittedBy: row.submitted_by,
  approvedAt: row.approved_at, approvedBy: row.approved_by,
  skipApproval: Boolean(row.approval_bypass),
  latestApprovalDecision: row.latest_approval_decision || null,
  latestApprovalBy: row.latest_approval_by || null,
  latestApprovalAt: row.latest_approval_at || null,
  latestApprovalNote: row.latest_approval_note || null,
  version: Number(row.version), createdAt: row.created_at, updatedAt: row.updated_at,
})
const userDto = row => ({
  id: row.id, displayName: row.display_name, username: row.username, role: row.role, jobTitle: row.job_title,
  phone: row.phone, sapEmployeeId: row.sap_employee_id, active: row.active, lastLoginAt: row.last_login_at,
  lastSeenAt: row.last_seen_at, online: Boolean(row.online), hasPassword: Boolean(row.password_hash), mustChangePassword: Boolean(row.password_reset_required),
  canApproveQuotations: Boolean(row.can_approve_quotations), canManageProducts: Boolean(row.can_manage_products), canBypassQuotationApproval: Boolean(row.can_bypass_quotation_approval), approvalLimit: row.quotation_approval_limit === null || row.quotation_approval_limit === undefined ? null : Number(row.quotation_approval_limit),
  allowedPages: effectiveMenuPermissions(row),
  version: row.version, createdAt: row.created_at, updatedAt: row.updated_at,
})
const approvalSettingsDto = row => ({
  enabled: row.enabled, allowSelfApproval: row.allow_self_approval,
  requireRejectionNote: row.require_rejection_note, approvalRequiredFrom: Number(row.approval_required_from || 0),
  version: row.version, updatedAt: row.updated_at,
})
const companyDto = row => ({
  id: row.id, code: row.company_code, legalName: row.legal_name, taxId: row.tax_id,
  address: row.address, phone: row.phone, email: row.email, website: row.website,
  currencyCode: row.currency_code, defaultTaxRate: Number(row.default_tax_rate), quotePrefix: row.quote_prefix,
  quotationFooter: row.quotation_footer, promptpayId: row.promptpay_id || null, version: row.version, createdAt: row.created_at, updatedAt: row.updated_at,
})
const issuerCompanyDto = row => ({
  id: row.id, companyCode: row.company_code, legalName: row.legal_name, branchName: row.branch_name,
  taxId: row.tax_id, address: row.address, phone: row.phone, email: row.email, website: row.website,
  logoData: row.resolved_logo_data ?? row.logo_data ?? null, quotationFooter: row.quotation_footer, currencyCode: row.currency_code,
  defaultTaxRate: Number(row.default_tax_rate), isDefault: row.is_default, active: row.active,
  invoicePrefix: row.invoice_prefix, receiptPrefix: row.receipt_prefix, creditNotePrefix: row.credit_note_prefix, debitNotePrefix: row.debit_note_prefix, deliveryNotePrefix: row.delivery_note_prefix,
  version: row.version, createdAt: row.created_at, updatedAt: row.updated_at,
})
const issuerSnapshot = row => ({
  id: row.id, companyCode: row.company_code, legalName: row.legal_name, branchName: row.branch_name,
  taxId: row.tax_id, address: row.address, phone: row.phone, email: row.email, website: row.website,
  logoAssetId: row.logo_asset_id || null, quotationFooter: row.quotation_footer, currencyCode: row.currency_code,
  defaultTaxRate: Number(row.default_tax_rate),
})
const issuerAuditDto = row => ({
  ...issuerCompanyDto(row),
  logoData: undefined,
  hasLogo: Boolean(row.resolved_logo_data || row.logo_data || row.logo_asset_id),
})
const storeLogoAsset = async (client, companyId, logoData) => {
  if (!logoData) return null
  const contentType = logoData.match(/^data:([^;]+);base64,/)?.[1] || 'image/png'
  const contentHash = crypto.createHash('sha256').update(logoData).digest('hex')
  // Legacy backfills used a deterministic migration-only hash so the migration
  // can run in lightweight PostgreSQL test engines. Match the immutable payload
  // as a fallback to avoid creating a second copy on the first later edit.
  const existing = await client.query(`SELECT id FROM document_assets
    WHERE company_id=$1 AND kind='issuer_logo' AND (content_hash=$2 OR data=$3)
    LIMIT 1`, [companyId, contentHash, logoData])
  if (existing.rowCount) return existing.rows[0].id
  const result = await client.query(`INSERT INTO document_assets(company_id,kind,content_type,content_hash,data)
    VALUES($1,'issuer_logo',$2,$3,$4)
    ON CONFLICT(company_id,kind,content_hash) DO UPDATE SET data=EXCLUDED.data
    RETURNING id`, [companyId, contentType, contentHash, logoData])
  return result.rows[0].id
}
const hydrateIssuerSnapshot = async (db, companyId, snapshot) => {
  if (!snapshot || snapshot.logoData || !snapshot.logoAssetId) return snapshot
  const asset = await db.query(`SELECT data FROM document_assets
    WHERE id=$1 AND company_id=$2 AND kind='issuer_logo'`, [snapshot.logoAssetId, companyId])
  return { ...snapshot, logoData: asset.rows[0]?.data || null }
}
const productDto = row => {
  const price = row.price === null || row.price === undefined ? null : Number(row.price)
  const cost = row.cost === null || row.cost === undefined ? null : Number(row.cost)
  const stockOnHand = Number(row.stock_on_hand || 0)
  const reorderPoint = Number(row.reorder_point || 0)
  const margin = price !== null && cost !== null ? Number((price - cost).toFixed(4)) : null
  const marginPercent = price !== null && cost !== null && price > 0 ? Number((((price - cost) / price) * 100).toFixed(2)) : null
  return {
    id: row.id, sku: row.sku, sapItemCode: row.sap_item_code, name: row.name,
    family: row.family, category: row.category, size: row.size, pn: row.pn, thickness: row.thickness,
    unit: row.unit, price, cost, margin, marginPercent, sourceDocument: row.source_document,
    trackStock: Boolean(row.track_stock), stockOnHand, reorderPoint,
    lowStock: Boolean(row.track_stock) && stockOnHand <= reorderPoint,
    sourcePage: row.source_page, image: row.image_path || '/assets/products/pe100.png',
    active: row.active, version: row.version, createdAt: row.created_at, updatedAt: row.updated_at,
  }
}
const shippingRateDto = row => ({
  id: row.id, code: row.code, name: row.name, description: row.description,
  amount: Number(row.amount), active: row.active, version: Number(row.version),
  createdAt: row.created_at, updatedAt: row.updated_at,
})
const shippingRateSnapshot = row => ({
  id: row.id, code: row.code, name: row.name, description: row.description,
  amount: Number(row.amount), version: Number(row.version),
})

const resolveShippingRate = async (client, companyId, shippingRateId, expectedVersion = null, customShipping = null, currentQuotation = null) => {
  if (shippingRateId && customShipping) throw Object.assign(new Error('กรุณาเลือกค่าขนส่งจากตารางหรือกำหนดเองเพียงแบบเดียว'), { status: 400 })
  if (!shippingRateId && customShipping) {
    return {
      id: null,
      snapshot: {
        id: null, code: 'CUSTOM', name: customShipping.name,
        description: customShipping.description || null,
        amount: String(customShipping.amount), custom: true,
      },
      amount: String(customShipping.amount),
    }
  }
  if (!shippingRateId) return { id: null, snapshot: null, amount: 0 }
  const result = await client.query('SELECT * FROM shipping_rates WHERE id=$1 AND company_id=$2', [shippingRateId, companyId])
  if (!result.rowCount) throw Object.assign(new Error('ไม่พบค่าขนส่งที่เลือก'), { status: 400, code: 'invalid_reference' })
  const rate = result.rows[0]
  if (currentQuotation?.shipping_rate_id === rate.id) {
    return {
      id: rate.id,
      snapshot: currentQuotation.shipping_snapshot || shippingRateSnapshot(rate),
      amount: String(currentQuotation.shipping_amount || 0),
    }
  }
  if (!rate.active) {
    throw Object.assign(new Error('ค่าขนส่งที่เลือกถูกปิดใช้งานแล้ว'), { status: 409 })
  }
  if (expectedVersion && Number(rate.version) !== Number(expectedVersion)) throw Object.assign(new Error('ราคาค่าขนส่งมีการเปลี่ยนแปลง กรุณาโหลดรายการล่าสุดแล้วเลือกใหม่'), { status: 409 })
  return { id: rate.id, snapshot: shippingRateSnapshot(rate), amount: String(rate.amount) }
}

// ── Invoices (ใบแจ้งหนี้ / ใบกำกับภาษี) ──────────────────────────────────────
// Reuses the quotation line shape and money engine verbatim; differs only in
// the header dates (invoiceDate/dueDays), an optional source quotation link and
// the absence of an approval workflow. Numbers are issued on finalisation, so a
// draft carries invoice_number = NULL.
const invoiceInput = z.object({
  issuerCompanyId: z.string().uuid().optional(),
  shippingRateId: z.string().uuid().optional().nullable(),
  shippingRateVersion: z.coerce.number().int().positive().optional().nullable(),
  customShipping: customShippingInput.optional().nullable(),
  taxInclusive: z.boolean().default(false),
  idempotencyKey: z.string().uuid().optional(),
  sourceQuotationId: z.string().uuid().optional().nullable(),
  overrideCredit: z.boolean().default(false),
  customer: customerInput,
  invoiceDate: z.iso.date().transform(value => new Date(`${value}T00:00:00.000Z`)),
  taxDate: z.iso.date().optional().nullable(),
  dueDays: z.coerce.number().int().min(0).max(365).default(30),
  taxRate: decimalInput({ name: 'taxRate', scale: 4, min: 0, max: 100 }).default('7'),
  creditTerms: z.string().max(2000).optional().nullable(),
  deliveryTerms: z.string().max(2000).optional().nullable(),
  notes: z.string().max(5000).optional().nullable(),
  salesPersonName: z.string().max(255).optional(),
  lines: z.array(quoteLineInput).min(1).max(500),
})
const invoiceUpdateInput = invoiceInput.extend({ version: z.coerce.number().int().positive() })

const receiptInput = z.object({
  invoiceId: z.string().uuid(),
  receiptDate: z.iso.date().transform(value => new Date(`${value}T00:00:00.000Z`)),
  paymentMethod: z.enum(['cash', 'transfer', 'cheque', 'credit_card', 'other']).default('cash'),
  paymentReference: z.string().trim().max(255).optional().nullable(),
  appliedAmount: decimalInput({ name: 'appliedAmount', scale: 2, min: '0.01', max: '1000000000000' }),
  withholdingTaxAmount: decimalInput({ name: 'withholdingTaxAmount', scale: 2, min: 0, max: '1000000000000' }).default('0'),
  note: z.string().max(2000).optional().nullable(),
  idempotencyKey: z.string().uuid().optional(),
})

const noteInput = z.object({
  invoiceId: z.string().uuid(),
  noteType: z.enum(['credit', 'debit']),
  noteDate: z.iso.date().transform(value => new Date(`${value}T00:00:00.000Z`)),
  reason: z.string().trim().min(1).max(500),
  taxRate: decimalInput({ name: 'taxRate', scale: 4, min: 0, max: 100 }).default('7'),
  taxInclusive: z.boolean().default(false),
  idempotencyKey: z.string().uuid().optional(),
  lines: z.array(quoteLineInput).min(1).max(500),
})

const deliveryLineInput = z.object({
  productId: z.string().uuid().optional().nullable(),
  sku: z.string().max(80).optional().nullable(),
  description: z.string().min(1).max(1000),
  quantity: decimalInput({ name: 'quantity', scale: 4, min: '0.0001', max: '1000000' }),
  unit: z.string().min(1).max(50),
})
const deliveryNoteInput = z.object({
  issuerCompanyId: z.string().uuid().optional(),
  invoiceId: z.string().uuid().optional().nullable(),
  customer: customerInput,
  deliveryDate: z.iso.date().transform(value => new Date(`${value}T00:00:00.000Z`)),
  recipientName: z.string().trim().max(255).optional().nullable(),
  vehicleNote: z.string().trim().max(255).optional().nullable(),
  note: z.string().max(2000).optional().nullable(),
  idempotencyKey: z.string().uuid().optional(),
  lines: z.array(deliveryLineInput).min(1).max(500),
})

const INVOICE_LIST_FIELDS = [
  'id', 'company_id', 'invoice_number', 'issuer_company_id', 'issuer_snapshot',
  'customer_id', 'customer_snapshot', 'source_quotation_id', 'invoice_date', 'due_date', 'status',
  'subtotal', 'discount_total', 'tax_rate', 'tax_total', 'grand_total', 'tax_inclusive', 'paid_amount',
  'credit_note_total', 'debit_note_total',
  'shipping_rate_id', 'shipping_snapshot', 'shipping_amount',
  'sales_person_name', 'sales_person_title', 'credit_terms', 'delivery_terms', 'notes',
  'issued_at', 'issued_by', 'voided_at', 'voided_by', 'void_reason',
  'created_by', 'created_at', 'updated_at', 'version',
]
const toIsoDate = value => (value instanceof Date ? value.toISOString().slice(0, 10) : String(value || '').slice(0, 10))
const invoiceListColumns = (alias = '') => {
  const prefix = alias ? `${alias}.` : ''
  return `${INVOICE_LIST_FIELDS.map(field => prefix + field).join(',')},${prefix}issuer_snapshot->>'legalName' issuer_company_name`
}
const invoiceEffectiveOwed = row =>
  new Decimal(String(row.grand_total)).plus(String(row.debit_note_total || 0)).minus(String(row.credit_note_total || 0))
const invoiceDto = row => {
  const outstanding = Decimal.max(0, invoiceEffectiveOwed(row).minus(String(row.paid_amount || 0)))
  const overdue = ['issued', 'partially_paid'].includes(row.status) && outstanding.gt(0) && row.due_date && toIsoDate(row.due_date) < new Date().toISOString().slice(0, 10)
  return {
    id: row.id, number: row.invoice_number, storageNumber: row.invoice_number, status: row.status,
    customer: row.customer_snapshot?.name || row.customer_name, customerId: row.customer_id,
    sourceQuotationId: row.source_quotation_id || null,
    invoiceDate: row.invoice_date, dueDate: row.due_date, overdue,
    subtotal: Number(row.subtotal), discountTotal: Number(row.discount_total),
    shippingRateId: row.shipping_rate_id || null, shippingName: row.shipping_snapshot?.name || null, shippingAmount: Number(row.shipping_amount || 0),
    taxRate: Number(row.tax_rate), taxTotal: Number(row.tax_total), grandTotal: Number(row.grand_total), total: Number(row.grand_total),
    taxInclusive: Boolean(row.tax_inclusive),
    paidAmount: Number(row.paid_amount || 0),
    creditNoteTotal: Number(row.credit_note_total || 0), debitNoteTotal: Number(row.debit_note_total || 0),
    outstanding: Number(outstanding.toFixed(2)),
    issuerCompanyId: row.issuer_company_id, issuerCompanyName: row.issuer_snapshot?.legalName || row.issuer_company_name,
    salesPersonName: row.sales_person_name, salesPersonTitle: row.sales_person_title,
    creditTerms: row.credit_terms, deliveryTerms: row.delivery_terms, notes: row.notes,
    issuedAt: row.issued_at, voidedAt: row.voided_at, voidReason: row.void_reason,
    createdBy: row.created_by, version: Number(row.version), createdAt: row.created_at, updatedAt: row.updated_at,
  }
}
const noteDto = row => ({
  id: row.id, number: row.note_number, noteType: row.note_type, status: row.status,
  invoiceId: row.invoice_id, invoiceNumber: row.invoice_snapshot?.invoiceNumber || null,
  customer: row.customer_snapshot?.name || row.customer_name, customerId: row.customer_id,
  noteDate: row.note_date, reason: row.reason,
  subtotal: Number(row.subtotal), discountTotal: Number(row.discount_total),
  taxRate: Number(row.tax_rate), taxTotal: Number(row.tax_total), grandTotal: Number(row.grand_total), total: Number(row.grand_total),
  taxInclusive: Boolean(row.tax_inclusive),
  issuerCompanyId: row.issuer_company_id, issuerCompanyName: row.issuer_snapshot?.legalName || row.issuer_company_name,
  salesPersonName: row.sales_person_name, salesPersonTitle: row.sales_person_title,
  voidedAt: row.voided_at, voidReason: row.void_reason,
  createdBy: row.created_by, version: Number(row.version), createdAt: row.created_at, updatedAt: row.updated_at,
})
const receiptDto = row => ({
  id: row.id, number: row.receipt_number, status: row.status,
  invoiceId: row.invoice_id, invoiceNumber: row.invoice_snapshot?.invoiceNumber || null,
  customer: row.customer_snapshot?.name || row.customer_name, customerId: row.customer_id,
  receiptDate: row.receipt_date, paymentMethod: row.payment_method, paymentReference: row.payment_reference,
  appliedAmount: Number(row.applied_amount), withholdingTaxRate: Number(row.withholding_tax_rate),
  withholdingTaxAmount: Number(row.withholding_tax_amount), netAmount: Number(row.net_amount), total: Number(row.applied_amount),
  issuerCompanyId: row.issuer_company_id, issuerCompanyName: row.issuer_snapshot?.legalName || row.issuer_company_name,
  salesPersonName: row.sales_person_name, salesPersonTitle: row.sales_person_title,
  note: row.note, voidedAt: row.voided_at, voidReason: row.void_reason,
  createdBy: row.created_by, version: Number(row.version), createdAt: row.created_at, updatedAt: row.updated_at,
})
const deliveryNoteDto = row => ({
  id: row.id, number: row.delivery_number, status: row.status,
  invoiceId: row.invoice_id || null, invoiceNumber: row.invoice_snapshot?.invoiceNumber || null,
  customer: row.customer_snapshot?.name || row.customer_name, customerId: row.customer_id,
  deliveryDate: row.delivery_date, recipientName: row.recipient_name, vehicleNote: row.vehicle_note, note: row.note,
  issuerCompanyId: row.issuer_company_id, issuerCompanyName: row.issuer_snapshot?.legalName || row.issuer_company_name,
  salesPersonName: row.sales_person_name, salesPersonTitle: row.sales_person_title,
  deliveredAt: row.delivered_at, voidedAt: row.voided_at, voidReason: row.void_reason,
  createdBy: row.created_by, version: Number(row.version), createdAt: row.created_at, updatedAt: row.updated_at,
})
// ── Accounts payable schemas / DTOs ─────────────────────────────────────────
const supplierInput = z.object({
  name: z.string().trim().min(2).max(255),
  taxId: z.string().trim().max(20).optional().nullable(),
  branchName: z.string().trim().max(255).optional().nullable(),
  address: z.string().trim().max(2000).optional().nullable(),
  phone: z.string().trim().max(50).optional().nullable(),
  email: z.string().trim().email().max(255).optional().nullable().or(z.literal('')),
  contact: z.string().trim().max(255).optional().nullable(),
})
const supplierUpdateInput = supplierInput.extend({ version: z.coerce.number().int().positive(), active: z.boolean().optional() })
const supplierBillInput = z.object({
  supplierId: z.string().uuid(),
  billNumber: z.string().trim().min(1).max(80),
  billDate: z.iso.date().transform(value => new Date(`${value}T00:00:00.000Z`)),
  dueDays: z.coerce.number().int().min(0).max(365).default(0),
  description: z.string().trim().max(1000).optional().nullable(),
  subtotal: decimalInput({ name: 'subtotal', scale: 2, min: 0, max: '1000000000000' }),
  taxRate: decimalInput({ name: 'taxRate', scale: 4, min: 0, max: 100 }).default('7'),
})
const whtCertInput = z.object({
  supplierId: z.string().uuid(),
  billId: z.string().uuid().optional().nullable(),
  certDate: z.iso.date().transform(value => new Date(`${value}T00:00:00.000Z`)),
  taxForm: z.enum(['pnd3', 'pnd53']),
  incomeType: z.string().trim().min(1).max(255),
  baseAmount: decimalInput({ name: 'baseAmount', scale: 2, min: 0, max: '1000000000000' }),
  whtRate: decimalInput({ name: 'whtRate', scale: 4, min: 0, max: 100 }),
  note: z.string().trim().max(2000).optional().nullable(),
})
const supplierDto = row => ({
  id: row.id, code: row.supplier_code, name: row.name, taxId: row.tax_id, taxIdValid: isValidThaiTaxId(row.tax_id).valid, branchName: row.branch_name,
  address: row.address, phone: row.phone, email: row.email, contact: row.contact_name, active: row.active,
  version: row.version, createdAt: row.created_at, updatedAt: row.updated_at,
})
const supplierSnapshot = row => ({ id: row.id, code: row.supplier_code, name: row.name, taxId: row.tax_id, branchName: row.branch_name, address: row.address })
const supplierBillDto = row => ({
  id: row.id, supplierId: row.supplier_id, supplier: row.supplier_snapshot?.name || row.supplier_name,
  billNumber: row.bill_number, billDate: row.bill_date, dueDate: row.due_date, description: row.description,
  subtotal: Number(row.subtotal), taxRate: Number(row.tax_rate), taxTotal: Number(row.tax_total), grandTotal: Number(row.grand_total), total: Number(row.grand_total),
  paidAmount: Number(row.paid_amount || 0), outstanding: Number((Number(row.grand_total) - Number(row.paid_amount || 0)).toFixed(2)), status: row.status,
  note: row.note, version: Number(row.version), createdAt: row.created_at, updatedAt: row.updated_at,
})
const whtCertDto = row => ({
  id: row.id, number: row.cert_number, supplierId: row.supplier_id, supplier: row.supplier_snapshot?.name || row.supplier_name,
  billId: row.bill_id || null, certDate: row.cert_date, taxForm: row.tax_form, incomeType: row.income_type,
  baseAmount: Number(row.base_amount), whtRate: Number(row.wht_rate), whtAmount: Number(row.wht_amount), total: Number(row.wht_amount),
  status: row.status, note: row.note, voidedAt: row.voided_at, voidReason: row.void_reason,
  version: Number(row.version), createdAt: row.created_at, updatedAt: row.updated_at,
})
const recurringInput = z.object({
  name: z.string().trim().min(1).max(255),
  issuerCompanyId: z.string().uuid().optional(),
  customerId: z.string().uuid(),
  taxRate: decimalInput({ name: 'taxRate', scale: 4, min: 0, max: 100 }).default('7'),
  taxInclusive: z.boolean().default(false),
  dueDays: z.coerce.number().int().min(0).max(365).default(30),
  interval: z.enum(['monthly', 'quarterly', 'yearly']).default('monthly'),
  startDate: z.iso.date(),
  lines: z.array(quoteLineInput).min(1).max(500),
})
const recurringUpdateInput = z.object({
  active: z.boolean().optional(),
  nextRunDate: z.iso.date().optional(),
  version: z.coerce.number().int().positive(),
})
const recurringDto = row => ({
  id: row.id, name: row.name, issuerCompanyId: row.issuer_company_id, customerId: row.customer_id,
  taxRate: Number(row.tax_rate), taxInclusive: Boolean(row.tax_inclusive), dueDays: row.due_days, interval: row.interval,
  nextRunDate: row.next_run_date, active: row.active, lastGeneratedAt: row.last_generated_at, generatedCount: row.generated_count,
  lineCount: Array.isArray(row.lines) ? row.lines.length : 0, version: Number(row.version), createdAt: row.created_at, updatedAt: row.updated_at,
})
const poLineInput = z.object({
  productId: z.string().uuid().optional().nullable(),
  sku: z.string().max(80).optional().nullable(),
  description: z.string().min(1).max(1000),
  quantity: decimalInput({ name: 'quantity', scale: 4, min: '0.0001', max: '1000000' }),
  unit: z.string().min(1).max(50),
  unitCost: decimalInput({ name: 'unitCost', scale: 4, min: 0, max: '1000000' }).default('0'),
})
const poInput = z.object({
  supplierId: z.string().uuid(),
  orderDate: z.iso.date().transform(value => new Date(`${value}T00:00:00.000Z`)),
  expectedDays: z.coerce.number().int().min(0).max(365).default(7),
  taxRate: decimalInput({ name: 'taxRate', scale: 4, min: 0, max: 100 }).default('7'),
  note: z.string().max(2000).optional().nullable(),
  status: z.enum(['draft', 'ordered']).default('ordered'),
  lines: z.array(poLineInput).min(1).max(500),
})
const poDto = row => ({
  id: row.id, number: row.po_number, supplierId: row.supplier_id, supplier: row.supplier_snapshot?.name || row.supplier_name,
  orderDate: row.order_date, expectedDate: row.expected_date, status: row.status,
  subtotal: Number(row.subtotal), taxRate: Number(row.tax_rate), taxTotal: Number(row.tax_total), grandTotal: Number(row.grand_total), total: Number(row.grand_total),
  note: row.note, receivedAt: row.received_at, billId: row.bill_id || null, version: Number(row.version), createdAt: row.created_at, updatedAt: row.updated_at,
})
const advanceRecurrence = (iso, interval) => {
  const date = new Date(`${iso instanceof Date ? iso.toISOString().slice(0, 10) : String(iso).slice(0, 10)}T00:00:00.000Z`)
  date.setUTCMonth(date.getUTCMonth() + (interval === 'monthly' ? 1 : interval === 'quarterly' ? 3 : 12))
  return date.toISOString().slice(0, 10)
}
const ROLE_TITLE_TH = { admin: 'ผู้ดูแลระบบ', manager: 'ผู้จัดการ', sales: 'ฝ่ายขาย', viewer: 'ดูข้อมูลเท่านั้น' }

// Append a stock movement and roll the product balance forward atomically. Only
// stock-tracked products move; others return null so callers can no-op safely.
const applyStockMovement = async (client, { companyId, productId, quantity, type, reason = null, referenceType = null, referenceId = null, userId = null }) => {
  const locked = await client.query('SELECT track_stock,stock_on_hand FROM products WHERE id=$1 AND company_id=$2 FOR UPDATE', [productId, companyId])
  if (!locked.rowCount || !locked.rows[0].track_stock) return null
  const delta = new Decimal(String(quantity))
  if (delta.isZero()) return new Decimal(String(locked.rows[0].stock_on_hand))
  const newBalance = new Decimal(String(locked.rows[0].stock_on_hand)).plus(delta)
  await client.query('UPDATE products SET stock_on_hand=$2,updated_at=now() WHERE id=$1', [productId, newBalance.toFixed(4)])
  await client.query('INSERT INTO stock_movements(company_id,product_id,movement_type,quantity,balance_after,reason,reference_type,reference_id,created_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)', [companyId, productId, type, delta.toFixed(4), newBalance.toFixed(4), reason, referenceType, referenceId, userId])
  return newBalance
}

// Open receivables and overdue amount for a customer, from issued/partly-paid invoices.
const customerCreditExposure = async (client, companyId, customerId) => {
  const result = await client.query(`SELECT
      coalesce(sum(grand_total + debit_note_total - credit_note_total - paid_amount),0) exposure,
      coalesce(sum(CASE WHEN due_date < current_date THEN grand_total + debit_note_total - credit_note_total - paid_amount ELSE 0 END),0) overdue
    FROM invoices WHERE company_id=$1 AND customer_id=$2 AND status IN ('issued','partially_paid')`, [companyId, customerId])
  return { exposure: new Decimal(String(result.rows[0].exposure)), overdue: new Decimal(String(result.rows[0].overdue)) }
}
const assertCustomerCredit = async (client, companyId, customer, newInvoiceGrand, context, overrideCredit) => {
  const canOverride = overrideCredit && ['admin', 'manager'].includes(context.user_role)
  if (customer.credit_hold && !canOverride) {
    throw Object.assign(new Error('ลูกค้ารายนี้ถูกระงับเครดิต (credit hold) ไม่สามารถออกใบแจ้งหนี้ได้'), { status: 409, code: 'credit_hold' })
  }
  if (customer.credit_limit !== null && customer.credit_limit !== undefined) {
    const { exposure } = await customerCreditExposure(client, companyId, customer.id)
    const projected = exposure.plus(String(newInvoiceGrand))
    if (projected.gt(String(customer.credit_limit)) && !canOverride) {
      throw Object.assign(new Error(`เกินวงเงินเครดิต (วงเงิน ${Number(customer.credit_limit).toLocaleString('th-TH')} · ค้างอยู่ ${exposure.toFixed(2)} บาท)`), { status: 409, code: 'credit_limit_exceeded' })
    }
  }
}

export function createApp({ db, config, sap }) {
  const app = express()
  // Generated documents wait in memory until the browser fetches them. Mobile
  // download managers request the link without the session cookie, so the token
  // itself is the capability: 256 bits of randomness, one document, 30 minutes.
  // The caps below are what keep a logged-in client from pinning the heap; both
  // kinds share one store so either request type prunes the other's leftovers.
  const DOWNLOAD_TTL_MS = 30 * 60 * 1000
  const MAX_DOWNLOADS_PER_USER = 5
  const MAX_PENDING_DOWNLOADS = 60
  const MAX_PENDING_BYTES = 80_000_000
  const pendingDownloads = new Map()
  const prunePendingDownloads = () => {
    const now = Date.now()
    for (const [token, download] of pendingDownloads) {
      if (download.expiresAt <= now) pendingDownloads.delete(token)
    }
  }
  // Map iteration is insertion-ordered, so evicting from the front always drops
  // the oldest entry first.
  const rememberDownload = download => {
    prunePendingDownloads()
    const mine = []
    for (const [token, entry] of pendingDownloads) {
      if (entry.userId === download.userId) mine.push(token)
    }
    for (const token of mine.slice(0, Math.max(0, mine.length - (MAX_DOWNLOADS_PER_USER - 1)))) {
      pendingDownloads.delete(token)
    }
    let bytes = download.buffer.length
    for (const entry of pendingDownloads.values()) bytes += entry.buffer.length
    for (const [token, entry] of pendingDownloads) {
      if (pendingDownloads.size < MAX_PENDING_DOWNLOADS && bytes <= MAX_PENDING_BYTES) break
      pendingDownloads.delete(token)
      bytes -= entry.buffer.length
    }
    const token = createSessionToken()
    pendingDownloads.set(token, { ...download, expiresAt: Date.now() + DOWNLOAD_TTL_MS })
    return token
  }
  app.disable('x-powered-by')
  if (config.TRUST_PROXY) app.set('trust proxy', config.TRUST_PROXY)
  app.use(helmet({
    contentSecurityPolicy: config.NODE_ENV === 'production'
      ? { directives: config.HTTPS_ONLY ? {} : { 'upgrade-insecure-requests': null } }
      : false,
    strictTransportSecurity: config.HTTPS_ONLY
      ? { maxAge: 31_536_000, includeSubDomains: true, preload: false }
      : false,
  }))
  const corsOrigins = config.CORS_ORIGIN.split(',').map(value => value.trim()).filter(Boolean)
  app.use(cors({ origin: corsOrigins, credentials: true }))
  // SameSite=Lax cookies still accompany top-level cross-site POST navigations,
  // so CORS alone does not stop a forged form from reaching state-changing
  // routes. Browsers always attach Origin to cross-origin state-changing
  // requests, so a present Origin that is neither this host, the public base
  // URL, nor a CORS-allowed origin marks a forged request. Requests without an
  // Origin header come from non-browser clients (curl, mobile download
  // managers) that carry no ambient session cookie, so they need no CSRF check.
  const publicOrigin = (() => {
    try { return config.PUBLIC_BASE_URL ? new URL(config.PUBLIC_BASE_URL).origin : null } catch { return null }
  })()
  app.use('/api', (req, _res, next) => {
    if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return next()
    const origin = req.get('origin')
    if (!origin) return next()
    const host = req.get('host')
    if (host && origin === `${req.protocol}://${host}`) return next()
    if (origin === publicOrigin || corsOrigins.includes(origin)) return next()
    return next(Object.assign(new Error('คำขอถูกปฏิเสธเนื่องจากแหล่งที่มา (Origin) ของคำขอไม่ได้รับอนุญาต'), { status: 403 }))
  })
  app.use(express.json({ limit: '8mb' }))
  app.use(pinoHttp(httpLoggerOptions(config.NODE_ENV)))
  // Authenticated JSON must never be reused as an empty 304 response. Besides
  // preventing blank screens after refresh, this avoids leaking stale tenant data.
  app.use('/api', (_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store')
    next()
  })

  app.get('/api/health', async (_req, res, next) => {
    try { await db.query('SELECT 1'); res.json({ status: 'ok', database: 'connected', sapEnabled: sap.enabled, time: new Date().toISOString() }) }
    catch (error) { next(error) }
  })

  if (config.HTTPS_ONLY) app.use((req, res, next) => {
    if (req.secure) return next()
    const target = new URL(req.originalUrl, config.PUBLIC_BASE_URL)
    return res.redirect(308, target.toString())
  })

  const cookieName = config.AUTH_COOKIE_NAME || 'finfast_session'
  const sessionTtlHours = config.SESSION_TTL_HOURS || 8
  const cookieSecure = Boolean(config.COOKIE_SECURE || config.HTTPS_ONLY)

  // Per-account lockout never trips for an attacker who sweeps usernames, and each
  // attempt costs a scrypt (~16 MB + CPU) on the small libuv threadpool. Cap the
  // attempts an origin can spend. The window is generous enough for a shared
  // office IP where several people sign in at once.
  const LOGIN_WINDOW_MS = 60 * 1000
  const MAX_LOGIN_ATTEMPTS_PER_ORIGIN = 30
  const loginAttempts = new Map()
  const loginRateLimited = origin => {
    const now = Date.now()
    for (const [key, times] of loginAttempts) {
      const live = times.filter(at => at > now - LOGIN_WINDOW_MS)
      if (live.length) loginAttempts.set(key, live)
      else loginAttempts.delete(key)
    }
    const recent = loginAttempts.get(origin) || []
    recent.push(now)
    loginAttempts.set(origin, recent)
    return recent.length > MAX_LOGIN_ATTEMPTS_PER_ORIGIN
  }

  app.post('/api/auth/login', async (req, res, next) => {
    try {
      if (loginRateLimited(req.ip || 'unknown')) throw Object.assign(new Error('พยายามเข้าสู่ระบบบ่อยเกินไป กรุณารอสักครู่แล้วลองใหม่'), { status: 429 })
      const input = loginInput.parse(req.body)
      const result = await db.query(`SELECT u.*,c.company_code,c.legal_name company_name FROM users u JOIN companies c ON c.id=u.company_id WHERE c.company_code=$1 AND lower(u.username)=lower($2) AND u.deleted_at IS NULL`, [input.companyCode.toUpperCase(), input.username])
      const user = result.rows[0]
      if (!user || !user.active) {
        // Spend the same scrypt work a real account would, so the reply time does
        // not separate "no such user" from "wrong password".
        await verifyPassword(input.password, decoyCredentials.salt, decoyCredentials.hash)
        throw Object.assign(new Error('ชื่อผู้ใช้หรือรหัสผ่านไม่ถูกต้อง'), { status: 401 })
      }
      if (user.locked_until && new Date(user.locked_until) > new Date()) throw Object.assign(new Error('บัญชีถูกล็อกชั่วคราว กรุณาลองใหม่ภายหลัง'), { status: 429 })
      const valid = await verifyPassword(input.password, user.password_salt, user.password_hash)
      if (!valid) {
        await db.query(`UPDATE users SET failed_login_attempts=failed_login_attempts+1,locked_until=CASE WHEN failed_login_attempts+1>=5 THEN now()+interval '15 minutes' ELSE locked_until END WHERE id=$1`, [user.id])
        await db.query(`INSERT INTO audit_logs(company_id,user_id,action,entity_type,entity_id,after_data,ip_address,user_agent) VALUES($1,$2,'login_failed','authentication',$2,$3,$4,$5)`, [user.company_id, user.id, { username: user.username }, req.ip || null, String(req.get('user-agent') || '').slice(0, 1000) || null])
        throw Object.assign(new Error('ชื่อผู้ใช้หรือรหัสผ่านไม่ถูกต้อง'), { status: 401 })
      }
      const token = createSessionToken()
      const expiresAt = new Date(Date.now() + sessionTtlHours * 60 * 60 * 1000)
      await db.transaction(async client => {
        await client.query('UPDATE users SET failed_login_attempts=0,locked_until=NULL,last_login_at=now(),last_seen_at=now() WHERE id=$1', [user.id])
        await client.query(`INSERT INTO user_sessions(user_id,token_hash,expires_at,ip_address,user_agent) VALUES($1,$2,$3,$4,$5)`, [user.id, hashSessionToken(token), expiresAt, req.ip || null, String(req.get('user-agent') || '').slice(0,500) || null])
        await client.query('DELETE FROM user_sessions WHERE expires_at < now() OR revoked_at < now()-interval \'7 days\'')
        await client.query(`INSERT INTO audit_logs(company_id,user_id,action,entity_type,entity_id,after_data,ip_address,user_agent) VALUES($1,$2,'login_success','authentication',$2,$3,$4,$5)`, [user.company_id, user.id, { sessionExpiresAt: expiresAt }, req.ip || null, String(req.get('user-agent') || '').slice(0, 1000) || null])
      })
      res.setHeader('Set-Cookie', sessionCookie({ name: cookieName, token, maxAge: sessionTtlHours * 60 * 60, secure: cookieSecure || req.secure }))
      res.json({ data: { ...userDto({ ...user, last_seen_at: new Date(), online: true }), companyCode: user.company_code, companyName: user.company_name } })
    } catch (error) { next(error) }
  })

  // Download links are opened by mobile download managers (Android DownloadManager,
  // Samsung Internet, iOS Safari's downloader) that fetch the URL WITHOUT the session
  // cookie, so these GET routes must sit in front of the auth middleware. The token is
  // a single-purpose 256-bit random capability that expires after 30 minutes.
  const sendPendingDownload = (req, res, kind) => {
    prunePendingDownloads()
    const download = pendingDownloads.get(req.params.token)
    if (!download || download.kind !== kind) throw Object.assign(new Error('ลิงก์ดาวน์โหลดหมดอายุหรือไม่ถูกต้อง'), { status: 404 })
    const asciiFilename = download.filename.replace(/[^\x20-\x7e]|["\\]/g, '_')
    const utf8Filename = encodeURIComponent(download.filename).replace(/['()]/g, character => `%${character.charCodeAt(0).toString(16).toUpperCase()}`)
    res.setHeader('Content-Type', download.contentType)
    res.setHeader('Content-Disposition', `attachment; filename="${asciiFilename}"; filename*=UTF-8''${utf8Filename}`)
    res.setHeader('Content-Length', download.buffer.length)
    res.send(download.buffer)
  }

  app.get('/api/pdf-downloads/:token', (req, res, next) => {
    try { sendPendingDownload(req, res, 'pdf') } catch (error) { next(error) }
  })

  app.get('/api/xlsx-downloads/:token', (req, res, next) => {
    try { sendPendingDownload(req, res, 'xlsx') } catch (error) { next(error) }
  })

  app.use('/api', async (req, _res, next) => {
    try {
      // The customer portal (PIN session) and public share links carry their own
      // auth (session cookie / token), so skip staff auth for them.
      if (req.path.startsWith('/portal') || req.path.startsWith('/public')) return next()
      const token = parseCookies(req.headers.cookie)[cookieName] || String(req.get('authorization') || '').replace(/^Bearer\s+/i, '')
      if (!token) throw Object.assign(new Error('กรุณาเข้าสู่ระบบ'), { status: 401 })
      const result = await db.query(`SELECT s.id session_id,s.last_seen_at session_last_seen,u.*,c.company_code,c.legal_name company_name,c.default_tax_rate,c.quote_prefix
        FROM user_sessions s JOIN users u ON u.id=s.user_id JOIN companies c ON c.id=u.company_id
        WHERE s.token_hash=$1 AND s.revoked_at IS NULL AND s.expires_at>now() AND u.active=true AND u.deleted_at IS NULL`, [hashSessionToken(token)])
      if (!result.rowCount) throw Object.assign(new Error('Session หมดอายุ กรุณาเข้าสู่ระบบใหม่'), { status: 401 })
      const row = result.rows[0]
      req.context = { company_id: row.company_id, company_code: row.company_code, default_tax_rate: row.default_tax_rate, quote_prefix: row.quote_prefix, user_id: row.id, display_name: row.display_name, job_title: row.job_title, user_role: row.role, can_approve_quotations: row.can_approve_quotations, can_manage_products: row.can_manage_products, can_bypass_quotation_approval: row.can_bypass_quotation_approval, allowed_pages: effectiveMenuPermissions(row), quotation_approval_limit: row.quotation_approval_limit === null ? null : Number(row.quotation_approval_limit), session_id: row.session_id }
      req.authUser = row
      // A busy page can call several endpoints at once.  Updating presence for every
      // request needlessly consumes pool connections and locks the same user rows.
      // One atomic heartbeat per minute is enough for the five-minute online window.
      await db.query(`WITH touched_session AS (
        UPDATE user_sessions SET last_seen_at=now()
        WHERE id=$1 AND last_seen_at < now()-interval '1 minute'
        RETURNING user_id
      )
      UPDATE users SET last_seen_at=now()
      WHERE id=$2 AND EXISTS (SELECT 1 FROM touched_session)`, [row.session_id, row.id])
      if (row.password_reset_required && !['/auth/me','/auth/logout','/auth/change-password'].includes(req.path)) throw Object.assign(new Error('กรุณาเปลี่ยนรหัสผ่านก่อนใช้งานระบบ'), { status: 403, code: 'password_change_required' })
      next()
    } catch (error) { next(error) }
  })

  app.get('/api/auth/me', (req, res) => res.json({ data: { ...userDto({ ...req.authUser, online: true }), companyCode: req.authUser.company_code, companyName: req.authUser.company_name } }))

  app.post('/api/pdf-downloads', (req, res, next) => {
    try {
      const input = pdfDownloadInput.parse(req.body)
      const buffer = Buffer.from(input.base64, 'base64')
      if (buffer.length > 5_000_000 || buffer.subarray(0, 5).toString('ascii') !== '%PDF-') {
        throw Object.assign(new Error('ไฟล์ที่ส่งมาไม่ใช่ PDF ที่ถูกต้อง'), { status: 400 })
      }
      const safeName = input.filename
        .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '-')
        .replace(/\s+/g, ' ')
        .trim()
      const filename = /\.pdf$/i.test(safeName) ? safeName : `${safeName}.pdf`
      const token = rememberDownload({
        buffer,
        filename,
        kind: 'pdf',
        contentType: 'application/pdf',
        userId: req.context.user_id,
      })
      res.status(201).json({ data: { url: `/api/pdf-downloads/${encodeURIComponent(token)}`, filename } })
    } catch (error) { next(error) }
  })

  app.post('/api/xlsx-downloads', (req, res, next) => {
    try {
      const input = xlsxDownloadInput.parse(req.body)
      const buffer = Buffer.from(input.base64, 'base64')
      const isZipContainer = buffer.length >= 4
        && buffer[0] === 0x50
        && buffer[1] === 0x4b
        && buffer[2] === 0x03
        && buffer[3] === 0x04
      if (buffer.length > 5_000_000 || !isZipContainer) {
        throw Object.assign(new Error('ไฟล์ที่ส่งมาไม่ใช่ Excel ที่ถูกต้อง'), { status: 400 })
      }
      const safeName = input.filename
        .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '-')
        .replace(/\s+/g, ' ')
        .trim()
      const filename = /\.xlsx$/i.test(safeName) ? safeName : `${safeName}.xlsx`
      const token = rememberDownload({
        buffer,
        filename,
        kind: 'xlsx',
        contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        userId: req.context.user_id,
      })
      res.status(201).json({ data: { url: `/api/xlsx-downloads/${encodeURIComponent(token)}`, filename } })
    } catch (error) { next(error) }
  })

  app.post('/api/auth/logout', async (req, res, next) => {
    try {
      await db.transaction(async client => {
        await client.query('UPDATE user_sessions SET revoked_at=now() WHERE id=$1', [req.context.session_id])
        await client.query(`INSERT INTO audit_logs(company_id,user_id,action,entity_type,entity_id,after_data,ip_address,user_agent) VALUES($1,$2,'logout','authentication',$2,$3,$4,$5)`, [req.context.company_id, req.context.user_id, { sessionId: req.context.session_id }, req.ip || null, String(req.get('user-agent') || '').slice(0, 1000) || null])
      })
      res.setHeader('Set-Cookie', sessionCookie({ name: cookieName, secure: cookieSecure || req.secure }))
      res.json({ success: true })
    } catch (error) { next(error) }
  })

  app.post('/api/auth/change-password', async (req, res, next) => {
    try {
      const input = z.object({ currentPassword: z.string().min(1).max(128), newPassword: z.string().min(6).max(128) }).parse(req.body)
      validatePassword(input.newPassword)
      const user = await db.query('SELECT * FROM users WHERE id=$1', [req.context.user_id])
      if (!await verifyPassword(input.currentPassword, user.rows[0].password_salt, user.rows[0].password_hash)) throw Object.assign(new Error('รหัสผ่านปัจจุบันไม่ถูกต้อง'), { status: 400 })
      const credentials = await hashPassword(input.newPassword)
      await db.transaction(async client => {
        await client.query('UPDATE users SET password_hash=$2,password_salt=$3,password_changed_at=now(),password_reset_required=false,failed_login_attempts=0,locked_until=NULL,version=version+1 WHERE id=$1', [req.context.user_id, credentials.hash, credentials.salt])
        await client.query('UPDATE user_sessions SET revoked_at=now() WHERE user_id=$1 AND id<>$2', [req.context.user_id, req.context.session_id])
        await client.query(`INSERT INTO audit_logs(company_id,user_id,action,entity_type,entity_id,after_data,ip_address,user_agent) VALUES($1,$2,'change_password','authentication',$2,$3,$4,$5)`, [req.context.company_id, req.context.user_id, { otherSessionsRevoked: true }, req.ip || null, String(req.get('user-agent') || '').slice(0, 1000) || null])
      })
      res.json({ success: true })
    } catch (error) { next(error) }
  })

  app.get('/api/company', async (req, res, next) => {
    try {
      const result = await db.query('SELECT * FROM companies WHERE id=$1', [req.context.company_id])
      if (!result.rowCount) throw Object.assign(new Error('ไม่พบข้อมูลบริษัท'), { status: 404 })
      // The quotation editor needs the approval switch to know whether to offer
      // "ส่งอนุมัติ" at all. /api/approval-settings is gated behind the approvals
      // menu, which the people who create quotations generally do not have, so
      // the switch travels with the company profile everyone already loads.
      const policy = await db.query('SELECT enabled,approval_required_from FROM approval_settings WHERE company_id=$1', [req.context.company_id])
      res.json({
        data: {
          ...companyDto(result.rows[0]),
          approvalPolicy: {
            enabled: Boolean(policy.rows[0]?.enabled),
            requiredFrom: Number(policy.rows[0]?.approval_required_from ?? 0),
          },
        },
      })
    } catch (error) { next(error) }
  })

  app.get('/api/dashboard', requireMenuAccess('dashboard'), async (req, res, next) => {
    try {
      const ownOnly = req.context.user_role === 'sales'
      const dashboardParams = [req.context.company_id, ownOnly, req.context.user_id]
      const summary = await db.query(`WITH latest AS (
        SELECT DISTINCT ON (COALESCE(base_quote_number,quote_number)) *
        FROM quotations WHERE company_id=$1 AND ($2::boolean=false OR created_by=$3)
        ORDER BY COALESCE(base_quote_number,quote_number),revision_no DESC,created_at DESC
      ) SELECT
        count(*) FILTER (WHERE quote_date >= date_trunc('month',CURRENT_DATE)::date AND quote_date < (date_trunc('month',CURRENT_DATE)+interval '1 month')::date) quotes_this_month,
        count(*) FILTER (WHERE quote_date >= (date_trunc('month',CURRENT_DATE)-interval '1 month')::date AND quote_date < date_trunc('month',CURRENT_DATE)::date) quotes_previous_month,
        COALESCE(sum(grand_total) FILTER (WHERE quote_date >= date_trunc('month',CURRENT_DATE)::date AND quote_date < (date_trunc('month',CURRENT_DATE)+interval '1 month')::date AND status NOT IN ('rejected','cancelled')),0) value_this_month,
        count(*) FILTER (WHERE status IN ('draft','pending_approval','approved','sent')) follow_up_count
        FROM latest`, dashboardParams)
      // Approval rate is measured from the immutable approval-decision trail (by
      // decision time), so a quotation stays counted even after it moves on to 'sent'.
      const closing = await db.query(`SELECT
        count(*) FILTER (WHERE d.decided_at >= CURRENT_DATE-interval '30 days' AND d.decision='approved') approved_current,
        count(*) FILTER (WHERE d.decided_at >= CURRENT_DATE-interval '30 days') decided_current,
        count(*) FILTER (WHERE d.decided_at >= CURRENT_DATE-interval '60 days' AND d.decided_at < CURRENT_DATE-interval '30 days' AND d.decision='approved') approved_previous,
        count(*) FILTER (WHERE d.decided_at >= CURRENT_DATE-interval '60 days' AND d.decided_at < CURRENT_DATE-interval '30 days') decided_previous
        FROM quotation_approval_decisions d JOIN quotations q ON q.id=d.quotation_id
        WHERE q.company_id=$1 AND ($2::boolean=false OR q.created_by=$3)`, dashboardParams)
      const products = await db.query('SELECT count(*) count FROM products WHERE company_id=$1 AND active=true', [req.context.company_id])
      const recent = await db.query(`WITH latest AS (
        SELECT DISTINCT ON (COALESCE(base_quote_number,quote_number)) ${quotationListColumns()} FROM quotations
        WHERE company_id=$1 AND ($2::boolean=false OR created_by=$3)
        ORDER BY COALESCE(base_quote_number,quote_number),revision_no DESC,created_at DESC
      ) SELECT q.*,c.name customer_name FROM latest q JOIN customers c ON c.id=q.customer_id ORDER BY q.updated_at DESC,q.created_at DESC LIMIT 4`, dashboardParams)
      const onlineMinutes = config.ONLINE_WINDOW_MINUTES || 5
      const onlineUsers = await db.query(`SELECT u.id,u.display_name,u.role,u.job_title,u.last_seen_at
        FROM users u WHERE u.company_id=$1 AND u.active=true AND u.deleted_at IS NULL AND EXISTS(
          SELECT 1 FROM user_sessions s WHERE s.user_id=u.id AND s.revoked_at IS NULL AND s.expires_at>now() AND s.last_seen_at>now()-($2::text||' minutes')::interval
        ) ORDER BY u.display_name`, [req.context.company_id, onlineMinutes])
      const values = summary.rows[0]
      const close = closing.rows[0]
      // null (not 0) when there are no decisions in the window — 0% would misleadingly
      // read as "everything rejected" instead of "no data yet".
      const rate = (approved, decided) => Number(decided) ? Math.round(Number(approved) * 1000 / Number(decided)) / 10 : null
      const currentCloseRate = rate(close.approved_current, close.decided_current)
      const previousCloseRate = rate(close.approved_previous, close.decided_previous)
      const closeRateChange = currentCloseRate === null || previousCloseRate === null ? null : Math.round((currentCloseRate - previousCloseRate) * 10) / 10
      const recentQuotations = recent.rows.map(quoteDto)
      res.json({ data: {
        generatedAt: new Date().toISOString(),
        quotesThisMonth: Number(values.quotes_this_month),
        quotesPreviousMonth: Number(values.quotes_previous_month),
        valueThisMonth: Number(values.value_this_month),
        followUpCount: Number(values.follow_up_count),
        activeProducts: Number(products.rows[0].count),
        closeRate30Days: currentCloseRate,
        closeRatePrevious30Days: previousCloseRate,
        closeRateChange,
        decidedCount30Days: Number(close.decided_current),
        latestQuotationValue: recentQuotations[0]?.total || 0,
        recentQuotations,
        onlineWindowMinutes: onlineMinutes,
        onlineUsers: onlineUsers.rows.map(user => ({ id: user.id, displayName: user.display_name, role: user.role, jobTitle: user.job_title, lastSeenAt: user.last_seen_at })),
      } })
    } catch (error) { next(error) }
  })

  app.patch('/api/company', requireRoles('admin', 'manager'), requireMenuAccess('company'), async (req, res, next) => {
    try {
      const input = companyInput.parse(req.body)
      const updated = await db.transaction(async client => {
        const before = await client.query('SELECT * FROM companies WHERE id=$1 FOR UPDATE', [req.context.company_id])
        if (!before.rowCount) throw Object.assign(new Error('ไม่พบข้อมูลบริษัท'), { status: 404 })
        const result = await client.query(`UPDATE companies SET legal_name=$2,tax_id=$3,address=$4,phone=$5,email=$6,website=$7,currency_code=$8,default_tax_rate=$9,quote_prefix=$10,quotation_footer=$11,promptpay_id=$13,version=version+1 WHERE id=$1 AND version=$12 RETURNING *`, [req.context.company_id, input.legalName, input.taxId || null, input.address || null, input.phone || null, input.email || null, input.website || null, input.currencyCode, input.defaultTaxRate, input.quotePrefix, input.quotationFooter || null, input.version, input.promptpayId || null])
        if (!result.rowCount) throw Object.assign(new Error('ข้อมูลบริษัทถูกแก้ไขโดยผู้ใช้อื่น กรุณาโหลดใหม่'), { status: 409 })
        await client.query(`INSERT INTO audit_logs(company_id,user_id,action,entity_type,entity_id,before_data,after_data) VALUES($1,$2,'update','company',$1,$3,$4)`, [req.context.company_id, req.context.user_id, before.rows[0], result.rows[0]])
        return result.rows[0]
      })
      res.json({ data: companyDto(updated) })
    } catch (error) { next(error) }
  })

  app.get('/api/issuer-companies', async (req, res, next) => {
    try {
      const result = await db.query(`SELECT i.*,COALESCE(a.data,i.logo_data) resolved_logo_data
        FROM issuer_companies i LEFT JOIN document_assets a ON a.id=i.logo_asset_id AND a.company_id=i.tenant_company_id
        WHERE i.tenant_company_id=$1 AND i.active=true ORDER BY i.is_default DESC,i.legal_name`, [req.context.company_id])
      res.json({ data: result.rows.map(issuerCompanyDto), count: result.rowCount })
    } catch (error) { next(error) }
  })

  app.post('/api/issuer-companies', requireRoles('admin', 'manager'), requireMenuAccess('company'), async (req, res, next) => {
    try {
      const input = issuerCompanyInput.parse(req.body)
      const created = await db.transaction(async client => {
        const count = await client.query('SELECT count(*) count FROM issuer_companies WHERE tenant_company_id=$1 AND active=true', [req.context.company_id])
        const makeDefault = input.isDefault || Number(count.rows[0].count) === 0
        if (makeDefault && !input.active) throw Object.assign(new Error('บริษัทเริ่มต้นต้องเปิดใช้งานอยู่'), { status: 400 })
        if (makeDefault) await client.query('UPDATE issuer_companies SET is_default=false WHERE tenant_company_id=$1', [req.context.company_id])
        const logoAssetId = await storeLogoAsset(client, req.context.company_id, input.logoData)
        const result = await client.query(`INSERT INTO issuer_companies(tenant_company_id,company_code,legal_name,branch_name,tax_id,address,phone,email,website,logo_data,logo_asset_id,quotation_footer,currency_code,default_tax_rate,is_default,active,invoice_prefix,receipt_prefix,credit_note_prefix,debit_note_prefix,delivery_note_prefix,created_by,updated_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,NULL,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$21) RETURNING *`, [req.context.company_id, input.companyCode, input.legalName, input.branchName || null, input.taxId || null, input.address || null, input.phone || null, input.email || null, input.website || null, logoAssetId, input.quotationFooter || null, input.currencyCode, input.defaultTaxRate, makeDefault, input.active, input.invoicePrefix, input.receiptPrefix, input.creditNotePrefix, input.debitNotePrefix, input.deliveryNotePrefix, req.context.user_id])
        const createdRow = { ...result.rows[0], resolved_logo_data: input.logoData || null }
        await client.query(`INSERT INTO audit_logs(company_id,user_id,action,entity_type,entity_id,after_data) VALUES($1,$2,'create','issuer_company',$3,$4)`, [req.context.company_id, req.context.user_id, result.rows[0].id, issuerAuditDto(createdRow)])
        return createdRow
      })
      res.status(201).json({ data: issuerCompanyDto(created) })
    } catch (error) { next(error) }
  })

  app.patch('/api/issuer-companies/:id', requireRoles('admin', 'manager'), requireMenuAccess('company'), async (req, res, next) => {
    try {
      const id = uuid.parse(req.params.id); const input = issuerCompanyUpdateInput.parse(req.body)
      const updated = await db.transaction(async client => {
        const before = await client.query(`SELECT i.*,COALESCE(a.data,i.logo_data) resolved_logo_data
          FROM issuer_companies i LEFT JOIN document_assets a ON a.id=i.logo_asset_id AND a.company_id=i.tenant_company_id
          WHERE i.id=$1 AND i.tenant_company_id=$2 FOR UPDATE OF i`, [id, req.context.company_id])
        if (!before.rowCount) throw Object.assign(new Error('ไม่พบข้อมูลบริษัทผู้ออกเอกสาร'), { status: 404 })
        if (input.isDefault && !input.active) throw Object.assign(new Error('บริษัทเริ่มต้นต้องเปิดใช้งานอยู่'), { status: 400 })
        if (before.rows[0].is_default && (!input.isDefault || !input.active)) throw Object.assign(new Error('กรุณากำหนดบริษัทอื่นเป็นค่าเริ่มต้นก่อนปิดบริษัทนี้'), { status: 409 })
        if (input.isDefault) await client.query('UPDATE issuer_companies SET is_default=false WHERE tenant_company_id=$1 AND id<>$2', [req.context.company_id, id])
        const logoAssetId = await storeLogoAsset(client, req.context.company_id, input.logoData)
        const result = await client.query(`UPDATE issuer_companies SET company_code=$3,legal_name=$4,branch_name=$5,tax_id=$6,address=$7,phone=$8,email=$9,website=$10,logo_data=NULL,logo_asset_id=$11,quotation_footer=$12,currency_code=$13,default_tax_rate=$14,is_default=$15,active=$16,invoice_prefix=$17,receipt_prefix=$18,credit_note_prefix=$19,debit_note_prefix=$20,delivery_note_prefix=$21,updated_by=$22,version=version+1 WHERE id=$1 AND tenant_company_id=$2 AND version=$23 RETURNING *`, [id, req.context.company_id, input.companyCode, input.legalName, input.branchName || null, input.taxId || null, input.address || null, input.phone || null, input.email || null, input.website || null, logoAssetId, input.quotationFooter || null, input.currencyCode, input.defaultTaxRate, input.isDefault, input.active, input.invoicePrefix, input.receiptPrefix, input.creditNotePrefix, input.debitNotePrefix, input.deliveryNotePrefix, req.context.user_id, input.version])
        if (!result.rowCount) throw Object.assign(new Error('ข้อมูลบริษัทถูกแก้ไขโดยผู้ใช้อื่น กรุณาโหลดใหม่'), { status: 409 })
        const updatedRow = { ...result.rows[0], resolved_logo_data: input.logoData || null }
        await client.query(`INSERT INTO audit_logs(company_id,user_id,action,entity_type,entity_id,before_data,after_data) VALUES($1,$2,'update','issuer_company',$3,$4,$5)`, [req.context.company_id, req.context.user_id, id, issuerAuditDto(before.rows[0]), issuerAuditDto(updatedRow)])
        return updatedRow
      })
      res.json({ data: issuerCompanyDto(updated) })
    } catch (error) { next(error) }
  })

  app.get('/api/customers', async (req, res, next) => {
    try {
      const search = String(req.query.search || '').trim(); const limit = parseLimit(req.query.limit, 50, 500)
      const status = z.enum(['active', 'inactive', 'all']).catch('active').parse(req.query.status)
      const result = await db.query(`SELECT c.*,count(q.id)::integer quotation_count,max(q.quote_date) last_quotation_at
        FROM customers c LEFT JOIN quotations q ON q.customer_id=c.id AND ($4::boolean=false OR q.created_by=$5)
        WHERE c.company_id=$1
          AND ($2='all' OR ($2='active' AND c.active=true) OR ($2='inactive' AND c.active=false))
          AND ($3='' OR concat_ws(' ',c.name,c.customer_code,c.sap_card_code,c.tax_id,c.phone,c.email,c.contact_name,c.address) ILIKE '%'||$3||'%')
        GROUP BY c.id ORDER BY c.active DESC,c.name LIMIT $6`, [req.context.company_id, status, search, req.context.user_role === 'sales', req.context.user_id, limit])
      res.json({ data: result.rows.map(customerDto), count: result.rowCount })
    } catch (error) { next(error) }
  })

  app.post('/api/customers', requireRoles('admin', 'manager', 'sales'), requireMenuAccess('customers'), async (req, res, next) => {
    try {
      const input = customerInput.parse(req.body)
      const customer = await db.transaction(async client => {
        const no = await nextSequence(client, req.context.company_id, 'customer', 'ALL')
        const code = `CUST-${String(no).padStart(4, '0')}`
        const result = await client.query(`INSERT INTO customers(company_id,customer_code,name,tax_id,phone,email,contact_name,address,payment_terms_days,created_by,updated_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$10) RETURNING *`, [req.context.company_id, code, input.name, input.taxId || null, input.phone || null, input.email || null, input.contact || null, input.address || null, input.paymentTermsDays, req.context.user_id])
        await client.query(`INSERT INTO audit_logs(company_id,user_id,action,entity_type,entity_id,after_data) VALUES($1,$2,'create','customer',$3,$4)`, [req.context.company_id, req.context.user_id, result.rows[0].id, result.rows[0]])
        return result.rows[0]
      })
      res.status(201).json({ data: customerDto(customer) })
    } catch (error) { next(error) }
  })

  app.get('/api/users', requireRoles('admin', 'manager'), requireMenuAccess('users'), async (req, res, next) => {
    try {
      const search = String(req.query.search || '').trim()
      const onlineMinutes = config.ONLINE_WINDOW_MINUTES || 5
      const result = await db.query(`SELECT u.*,EXISTS(SELECT 1 FROM user_sessions s WHERE s.user_id=u.id AND s.revoked_at IS NULL AND s.expires_at>now() AND s.last_seen_at>now()-($3::text||' minutes')::interval) online FROM users u WHERE u.company_id=$1 AND u.deleted_at IS NULL AND ($2='' OR u.display_name ILIKE '%'||$2||'%' OR u.username ILIKE '%'||$2||'%' OR COALESCE(u.job_title,'') ILIKE '%'||$2||'%') ORDER BY online DESC,u.active DESC,u.display_name`, [req.context.company_id, search, onlineMinutes])
      res.json({ data: result.rows.map(userDto), count: result.rowCount, currentUser: { id: req.context.user_id, role: req.context.user_role } })
    } catch (error) { next(error) }
  })

  app.post('/api/users', requireRoles('admin', 'manager'), requireMenuAccess('users'), async (req, res, next) => {
    try {
      const input = createUserInput.parse(req.body)
      validatePassword(input.initialPassword)
      if (req.context.user_role === 'manager' && ['admin', 'manager'].includes(input.role)) throw Object.assign(new Error('Manager ไม่สามารถสร้าง Admin หรือ Manager ได้'), { status: 403 })
      if (req.context.user_role !== 'admin' && (Object.hasOwn(input, 'canApproveQuotations') || Object.hasOwn(input, 'approvalLimit') || Object.hasOwn(input, 'canManageProducts') || Object.hasOwn(input, 'canBypassQuotationApproval') || Object.hasOwn(input, 'allowedPages'))) throw Object.assign(new Error('เฉพาะ Admin เท่านั้นที่กำหนดสิทธิ์อนุมัติ วงเงิน สิทธิ์ข้ามอนุมัติ สิทธิ์คลังสินค้า และสิทธิ์เมนูได้'), { status: 403 })
      if (input.canApproveQuotations && !['admin', 'manager'].includes(input.role)) throw Object.assign(new Error('สิทธิ์อนุมัติกำหนดได้เฉพาะ Admin หรือ Manager'), { status: 400 })
      if (input.canApproveQuotations && input.role === 'manager' && input.approvalLimit == null) throw Object.assign(new Error('กรุณากำหนดวงเงินอนุมัติสำหรับ Manager'), { status: 400 })
      const menuPermissions = normalizeMenuPermissions(input.role, input.allowedPages)
      const credentials = await hashPassword(input.initialPassword)
      const created = await db.transaction(async client => {
        const result = await client.query(`INSERT INTO users(company_id,username,display_name,role,job_title,phone,sap_employee_id,password_hash,password_salt,password_changed_at,password_reset_required,can_approve_quotations,quotation_approval_limit,can_manage_products,can_bypass_quotation_approval,menu_permissions) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,now(),false,$10,$11,$12,$13,$14) RETURNING *`, [req.context.company_id, input.username.toLowerCase(), input.displayName, input.role, input.jobTitle || null, input.phone || null, input.sapEmployeeId || null, credentials.hash, credentials.salt, Boolean(input.canApproveQuotations), input.canApproveQuotations ? input.approvalLimit ?? null : null, input.role === 'sales' ? Boolean(input.canManageProducts) : false, input.role !== 'viewer' ? Boolean(input.canBypassQuotationApproval) : false, menuPermissions])
        await client.query(`INSERT INTO audit_logs(company_id,user_id,action,entity_type,entity_id,after_data) VALUES($1,$2,'create','user',$3,$4)`, [req.context.company_id, req.context.user_id, result.rows[0].id, userDto(result.rows[0])])
        return result.rows[0]
      })
      res.status(201).json({ data: userDto(created) })
    } catch (error) { next(error) }
  })

  app.patch('/api/users/:id', requireRoles('admin', 'manager'), requireMenuAccess('users'), async (req, res, next) => {
    try {
      const id = uuid.parse(req.params.id)
      const input = userInput.partial().extend({ active: z.boolean().optional(), version: z.coerce.number().int().positive() }).parse(req.body)
      if (req.context.user_role === 'manager' && input.role && ['admin', 'manager'].includes(input.role)) throw Object.assign(new Error('Manager ไม่สามารถกำหนดสิทธิ์ระดับนี้ได้'), { status: 403 })
      if (req.context.user_role !== 'admin' && (Object.hasOwn(input, 'canApproveQuotations') || Object.hasOwn(input, 'approvalLimit') || Object.hasOwn(input, 'canManageProducts') || Object.hasOwn(input, 'canBypassQuotationApproval') || Object.hasOwn(input, 'allowedPages'))) throw Object.assign(new Error('เฉพาะ Admin เท่านั้นที่กำหนดสิทธิ์อนุมัติ วงเงิน สิทธิ์ข้ามอนุมัติ สิทธิ์คลังสินค้า และสิทธิ์เมนูได้'), { status: 403 })
      if (id === req.context.user_id && input.active === false) throw Object.assign(new Error('ไม่สามารถปิดบัญชีของตนเองได้'), { status: 400 })
      const updated = await db.transaction(async client => {
        const before = await client.query('SELECT * FROM users WHERE id=$1 AND company_id=$2 AND deleted_at IS NULL', [id, req.context.company_id])
        if (!before.rowCount) throw Object.assign(new Error('ไม่พบผู้ใช้'), { status: 404 })
        if (req.context.user_role === 'manager' && ['admin', 'manager'].includes(before.rows[0].role)) throw Object.assign(new Error('Manager ไม่สามารถแก้ไขบัญชี Admin หรือ Manager ได้'), { status: 403 })
        if (before.rows[0].role === 'admin' && before.rows[0].active && (input.active === false || (input.role && input.role !== 'admin'))) {
          const admins = await client.query("SELECT count(*) count FROM users WHERE company_id=$1 AND role='admin' AND active=true AND deleted_at IS NULL", [req.context.company_id])
          if (Number(admins.rows[0].count) <= 1) throw Object.assign(new Error('ต้องมี Admin ที่เปิดใช้งานอย่างน้อย 1 คน'), { status: 409 })
        }
        const effectiveRole = input.role || before.rows[0].role
        if (Object.hasOwn(input, 'allowedPages')) input.allowedPages = normalizeMenuPermissions(effectiveRole, input.allowedPages)
        else if (Object.hasOwn(input, 'role')) input.allowedPages = null
        if (!['admin', 'manager'].includes(effectiveRole)) {
          input.canApproveQuotations = false
          input.approvalLimit = null
        }
        // Product management is only ever consulted for the sales role; keep the flag
        // cleared for admin/manager (covered by role) and viewer (read-only). Assign
        // unconditionally, like the approval flags above: gating this on the caller
        // having sent the field left a demoted viewer holding the grant, ready to be
        // re-armed silently by any later promotion back to sales.
        if (effectiveRole !== 'sales') input.canManageProducts = false
        // Viewers cannot create quotations. Clear the grant on demotion so a later
        // promotion cannot silently restore authority that Admin did not reassign.
        if (effectiveRole === 'viewer') input.canBypassQuotationApproval = false
        const effectiveCanApprove = Object.hasOwn(input, 'canApproveQuotations') ? input.canApproveQuotations : before.rows[0].can_approve_quotations
        const effectiveLimit = Object.hasOwn(input, 'approvalLimit') ? input.approvalLimit : before.rows[0].quotation_approval_limit
        if (effectiveCanApprove && effectiveRole === 'manager' && effectiveLimit == null) throw Object.assign(new Error('กรุณากำหนดวงเงินอนุมัติสำหรับ Manager'), { status: 400 })
        const values = [id, req.context.company_id, input.version]
        const assignments = []
        const fields = [
          ['displayName', 'display_name', value => value], ['username', 'username', value => value.toLowerCase()],
          ['role', 'role', value => value], ['jobTitle', 'job_title', value => value || null],
          ['phone', 'phone', value => value || null], ['sapEmployeeId', 'sap_employee_id', value => value ?? null],
          ['canApproveQuotations', 'can_approve_quotations', value => Boolean(value)], ['approvalLimit', 'quotation_approval_limit', value => value ?? null],
          ['canManageProducts', 'can_manage_products', value => Boolean(value)],
          ['canBypassQuotationApproval', 'can_bypass_quotation_approval', value => Boolean(value)],
          ['allowedPages', 'menu_permissions', value => value],
          ['active', 'active', value => value],
        ]
        for (const [key, column, transform] of fields) {
          if (!Object.hasOwn(input, key)) continue
          values.push(transform(input[key])); assignments.push(`${column}=$${values.length}`)
        }
        if (!assignments.length) throw Object.assign(new Error('ไม่มีข้อมูลที่ต้องแก้ไข'), { status: 400 })
        const result = await client.query(`UPDATE users SET ${assignments.join(',')},version=version+1 WHERE id=$1 AND company_id=$2 AND version=$3 AND deleted_at IS NULL RETURNING *`, values)
        if (!result.rowCount) throw Object.assign(new Error('ข้อมูลผู้ใช้ถูกแก้ไขโดยบุคคลอื่น กรุณาโหลดใหม่'), { status: 409 })
        await client.query(`INSERT INTO audit_logs(company_id,user_id,action,entity_type,entity_id,before_data,after_data) VALUES($1,$2,'update','user',$3,$4,$5)`, [req.context.company_id, req.context.user_id, id, userDto(before.rows[0]), userDto(result.rows[0])])
        return result.rows[0]
      })
      res.json({ data: userDto(updated) })
    } catch (error) { next(error) }
  })

  app.delete('/api/users/:id', requireRoles('admin', 'manager'), requireMenuAccess('users'), async (req, res, next) => {
    try {
      const id = uuid.parse(req.params.id)
      if (id === req.context.user_id) throw Object.assign(new Error('ไม่สามารถลบบัญชีของตนเองได้'), { status: 400 })
      await db.transaction(async client => {
        const target = await client.query('SELECT * FROM users WHERE id=$1 AND company_id=$2 AND deleted_at IS NULL FOR UPDATE', [id, req.context.company_id])
        if (!target.rowCount) throw Object.assign(new Error('ไม่พบผู้ใช้'), { status: 404 })
        const user = target.rows[0]
        if (req.context.user_role === 'manager' && ['admin', 'manager'].includes(user.role)) throw Object.assign(new Error('Manager ไม่สามารถลบบัญชี Admin หรือ Manager ได้'), { status: 403 })
        if (user.role === 'admin' && user.active) {
          const admins = await client.query("SELECT count(*) count FROM users WHERE company_id=$1 AND role='admin' AND active=true AND deleted_at IS NULL", [req.context.company_id])
          if (Number(admins.rows[0].count) <= 1) throw Object.assign(new Error('ต้องมี Admin ที่เปิดใช้งานอย่างน้อย 1 คน'), { status: 409 })
        }
        await client.query('UPDATE user_sessions SET revoked_at=now() WHERE user_id=$1 AND revoked_at IS NULL', [id])
        await client.query('UPDATE users SET active=false,deleted_at=now(),version=version+1 WHERE id=$1', [id])
        await client.query(`INSERT INTO audit_logs(company_id,user_id,action,entity_type,entity_id,before_data,after_data) VALUES($1,$2,'delete','user',$3,$4,$5)`, [req.context.company_id, req.context.user_id, id, userDto(user), { deleted: true }])
      })
      res.json({ success: true })
    } catch (error) { next(error) }
  })

  app.post('/api/users/:id/reset-password', requireRoles('admin', 'manager'), requireMenuAccess('users'), async (req, res, next) => {
    try {
      const id = uuid.parse(req.params.id)
      if (id === req.context.user_id) throw Object.assign(new Error('กรุณาเปลี่ยนรหัสผ่านของตนเองจากเมนูโปรไฟล์'), { status: 400 })
      const { newPassword } = z.object({ newPassword: z.string().min(6).max(128) }).parse(req.body)
      validatePassword(newPassword)
      const target = await db.query('SELECT * FROM users WHERE id=$1 AND company_id=$2 AND deleted_at IS NULL', [id, req.context.company_id])
      if (!target.rowCount) throw Object.assign(new Error('ไม่พบผู้ใช้'), { status: 404 })
      if (req.context.user_role === 'manager' && ['admin', 'manager'].includes(target.rows[0].role)) throw Object.assign(new Error('Manager ไม่สามารถรีเซ็ตรหัสผ่านบัญชีระดับนี้ได้'), { status: 403 })
      const credentials = await hashPassword(newPassword)
      await db.transaction(async client => {
        await client.query('UPDATE users SET password_hash=$2,password_salt=$3,password_changed_at=now(),password_reset_required=false,failed_login_attempts=0,locked_until=NULL,version=version+1 WHERE id=$1', [id, credentials.hash, credentials.salt])
        await client.query('UPDATE user_sessions SET revoked_at=now() WHERE user_id=$1 AND revoked_at IS NULL', [id])
        await client.query(`INSERT INTO audit_logs(company_id,user_id,action,entity_type,entity_id,after_data) VALUES($1,$2,'reset_password','user',$3,$4)`, [req.context.company_id, req.context.user_id, id, { passwordResetRequired: false }])
      })
      res.json({ success: true })
    } catch (error) { next(error) }
  })

  app.patch('/api/customers/:id', requireRoles('admin', 'manager', 'sales'), requireMenuAccess('customers'), async (req, res, next) => {
    try {
      const id = uuid.parse(req.params.id); const input = customerInput.partial().extend({ version: z.coerce.number().int().positive() }).parse(req.body)
      const updated = await db.transaction(async client => {
        const before = await client.query('SELECT * FROM customers WHERE id=$1 AND company_id=$2', [id, req.context.company_id])
        if (!before.rowCount) throw Object.assign(new Error('ไม่พบข้อมูลลูกค้า'), { status: 404 })
        if (!before.rows[0].active) throw Object.assign(new Error('ลูกค้ารายนี้พักการใช้งานอยู่ กรุณาเปิดใช้งานก่อนแก้ไข'), { status: 409 })
        const values = [id, req.context.company_id, input.version]
        const assignments = []
        const fields = [
          ['name', 'name', value => value], ['taxId', 'tax_id', value => value || null],
          ['phone', 'phone', value => value || null], ['email', 'email', value => value || null],
          ['contact', 'contact_name', value => value || null], ['address', 'address', value => value || null],
          ['paymentTermsDays', 'payment_terms_days', value => value],
          ['creditLimit', 'credit_limit', value => (value === undefined ? null : value)],
          ['creditHold', 'credit_hold', value => Boolean(value)],
          ['lineUserId', 'line_user_id', value => value || null],
        ]
        for (const [key, column, transform] of fields) {
          if (!Object.hasOwn(input, key)) continue
          values.push(transform(input[key])); assignments.push(`${column}=$${values.length}`)
        }
        if (!assignments.length) throw Object.assign(new Error('ไม่มีข้อมูลที่ต้องแก้ไข'), { status: 400 })
        values.push(req.context.user_id); assignments.push(`updated_by=$${values.length}`)
        const result = await client.query(`UPDATE customers SET ${assignments.join(',')},version=version+1 WHERE id=$1 AND company_id=$2 AND version=$3 RETURNING *`, values)
        if (!result.rowCount) throw Object.assign(new Error('ข้อมูลลูกค้าถูกแก้ไขโดยผู้ใช้อื่น กรุณาโหลดใหม่'), { status: 409 })
        await client.query(`INSERT INTO audit_logs(company_id,user_id,action,entity_type,entity_id,before_data,after_data) VALUES($1,$2,'update','customer',$3,$4,$5)`, [req.context.company_id, req.context.user_id, id, before.rows[0], result.rows[0]])
        return result.rows[0]
      })
      res.json({ data: customerDto(updated) })
    } catch (error) { next(error) }
  })

  app.patch('/api/customers/:id/status', requireRoles('admin', 'manager'), requireMenuAccess('customers'), async (req, res, next) => {
    try {
      const id = uuid.parse(req.params.id)
      const input = z.object({ active: z.boolean(), reason: z.string().trim().max(500).optional().nullable(), version: z.coerce.number().int().positive() }).parse(req.body)
      if (!input.active && !input.reason) throw Object.assign(new Error('กรุณาระบุเหตุผลที่พักการใช้งานลูกค้า'), { status: 400 })
      const updated = await db.transaction(async client => {
        const before = await client.query('SELECT * FROM customers WHERE id=$1 AND company_id=$2', [id, req.context.company_id])
        if (!before.rowCount) throw Object.assign(new Error('ไม่พบข้อมูลลูกค้า'), { status: 404 })
        if (before.rows[0].active === input.active) return before.rows[0]
        const result = await client.query(`UPDATE customers SET active=$3,archived_at=CASE WHEN $3 THEN NULL ELSE now() END,archived_by=CASE WHEN $3 THEN NULL::uuid ELSE $4::uuid END,archive_reason=CASE WHEN $3 THEN NULL::varchar ELSE $5::varchar END,updated_by=$4::uuid,version=version+1 WHERE id=$1 AND company_id=$2 AND version=$6 RETURNING *`, [id, req.context.company_id, input.active, req.context.user_id, input.reason || null, input.version])
        if (!result.rowCount) throw Object.assign(new Error('ข้อมูลลูกค้าถูกแก้ไขโดยผู้ใช้อื่น กรุณาโหลดใหม่'), { status: 409 })
        await client.query(`INSERT INTO audit_logs(company_id,user_id,action,entity_type,entity_id,before_data,after_data) VALUES($1,$2,$3,'customer',$4,$5,$6)`, [req.context.company_id, req.context.user_id, input.active ? 'restore' : 'archive', id, before.rows[0], result.rows[0]])
        return result.rows[0]
      })
      res.json({ data: customerDto(updated) })
    } catch (error) { next(error) }
  })

  app.get('/api/customers/:id/history', requireRoles('admin', 'manager', 'sales', 'viewer'), requireMenuAccess('customers', 'history'), async (req, res, next) => {
    try {
      const id = uuid.parse(req.params.id)
      const ownOnly = req.context.user_role === 'sales'
      const customer = await db.query(`SELECT c.*,count(q.id)::integer quotation_count,max(q.quote_date) last_quotation_at FROM customers c LEFT JOIN quotations q ON q.customer_id=c.id AND ($3::boolean=false OR q.created_by=$4) WHERE c.id=$1 AND c.company_id=$2 GROUP BY c.id`, [id, req.context.company_id, ownOnly, req.context.user_id])
      if (!customer.rowCount) throw Object.assign(new Error('ไม่พบข้อมูลลูกค้า'), { status: 404 })
      const history = await db.query(`SELECT a.id,a.action,a.before_data,a.after_data,a.created_at,u.display_name changed_by FROM audit_logs a LEFT JOIN users u ON u.id=a.user_id WHERE a.company_id=$1 AND a.entity_type='customer' AND a.entity_id=$2 ORDER BY a.created_at DESC`, [req.context.company_id, id])
      const quotations = await db.query(`SELECT q.id,q.quote_number,q.base_quote_number,q.revision_no,q.quote_date,q.valid_until,q.grand_total,q.status,q.created_at,u.display_name created_by_name FROM quotations q LEFT JOIN users u ON u.id=q.created_by WHERE q.customer_id=$1 AND q.company_id=$2 AND ($3::boolean=false OR q.created_by=$4) ORDER BY q.created_at DESC LIMIT 200`, [id, req.context.company_id, ownOnly, req.context.user_id])
      res.json({ data: {
        customer: customerDto(customer.rows[0]),
        timeline: history.rows.map(row => ({ id: row.id, action: row.action, changedAt: row.created_at, changedBy: row.changed_by || 'ระบบ', before: row.before_data, after: row.after_data })),
        quotations: quotations.rows.map(row => ({ id: row.id, number: row.base_quote_number || row.quote_number, revisionNo: Number(row.revision_no || 0), date: row.quote_date, validUntil: row.valid_until, total: Number(row.grand_total), status: row.status, createdBy: row.created_by_name || null })),
      } })
    } catch (error) { next(error) }
  })

  app.get('/api/shipping-rates', async (req, res, next) => {
    try {
      const requestedStatus = z.enum(['active', 'inactive', 'all']).catch('active').parse(req.query.status)
      const status = ['admin', 'manager'].includes(req.context.user_role) ? requestedStatus : 'active'
      const result = await db.query(`SELECT * FROM shipping_rates
        WHERE company_id=$1
          AND ($2='all' OR ($2='active' AND active=true) OR ($2='inactive' AND active=false))
        ORDER BY active DESC,name,code`, [req.context.company_id, status])
      res.json({ data: result.rows.map(shippingRateDto), count: result.rowCount })
    } catch (error) { next(error) }
  })

  app.post('/api/shipping-rates', requireRoles('admin', 'manager'), requireMenuAccess('shipping'), async (req, res, next) => {
    try {
      const input = shippingRateInput.parse(req.body)
      const created = await db.transaction(async client => {
        const result = await client.query(`INSERT INTO shipping_rates(company_id,code,name,description,amount,active,created_by,updated_by)
          VALUES($1,$2,$3,$4,$5,$6,$7,$7) RETURNING *`, [req.context.company_id, input.code, input.name, input.description || null, input.amount, input.active, req.context.user_id])
        await client.query(`INSERT INTO audit_logs(company_id,user_id,action,entity_type,entity_id,after_data)
          VALUES($1,$2,'create','shipping_rate',$3,$4)`, [req.context.company_id, req.context.user_id, result.rows[0].id, result.rows[0]])
        return result.rows[0]
      })
      res.status(201).json({ data: shippingRateDto(created) })
    } catch (error) { next(error) }
  })

  app.patch('/api/shipping-rates/:id', requireRoles('admin', 'manager'), requireMenuAccess('shipping'), async (req, res, next) => {
    try {
      const id = uuid.parse(req.params.id); const input = shippingRateUpdateInput.parse(req.body)
      const updated = await db.transaction(async client => {
        const before = await client.query('SELECT * FROM shipping_rates WHERE id=$1 AND company_id=$2 FOR UPDATE', [id, req.context.company_id])
        if (!before.rowCount) throw Object.assign(new Error('ไม่พบรายการค่าขนส่ง'), { status: 404 })
        const result = await client.query(`UPDATE shipping_rates SET code=$3,name=$4,description=$5,amount=$6,active=$7,updated_by=$8,version=version+1
          WHERE id=$1 AND company_id=$2 AND version=$9 RETURNING *`, [id, req.context.company_id, input.code, input.name, input.description || null, input.amount, input.active, req.context.user_id, input.version])
        if (!result.rowCount) throw Object.assign(new Error('ค่าขนส่งถูกแก้ไขโดยผู้ใช้อื่น กรุณาโหลดใหม่'), { status: 409 })
        await client.query(`INSERT INTO audit_logs(company_id,user_id,action,entity_type,entity_id,before_data,after_data)
          VALUES($1,$2,'update','shipping_rate',$3,$4,$5)`, [req.context.company_id, req.context.user_id, id, before.rows[0], result.rows[0]])
        return result.rows[0]
      })
      res.json({ data: shippingRateDto(updated) })
    } catch (error) { next(error) }
  })

  app.get('/api/customers/:id/credit', requireMenuAccess('customers'), async (req, res, next) => {
    try {
      const id = uuid.parse(req.params.id)
      const customer = await db.query('SELECT * FROM customers WHERE id=$1 AND company_id=$2', [id, req.context.company_id])
      if (!customer.rowCount) throw Object.assign(new Error('ไม่พบข้อมูลลูกค้า'), { status: 404 })
      const { exposure, overdue } = await customerCreditExposure(db, req.context.company_id, id)
      const limit = customer.rows[0].credit_limit
      res.json({ data: {
        creditLimit: limit === null || limit === undefined ? null : Number(limit),
        creditHold: Boolean(customer.rows[0].credit_hold),
        exposure: Number(exposure.toFixed(2)),
        overdue: Number(overdue.toFixed(2)),
        available: limit === null || limit === undefined ? null : Number(new Decimal(String(limit)).minus(exposure).toFixed(2)),
      } })
    } catch (error) { next(error) }
  })

  app.get('/api/products', async (req, res, next) => {
    try {
      const search = String(req.query.search || '').trim(); const limit = parseLimit(req.query.limit, 200, 10000); const offset = parseOffset(req.query.offset)
      const result = await db.query(`SELECT * FROM products WHERE company_id=$1 AND active=true AND ($2='' OR concat_ws(' ',sku,sap_item_code,name,family,category,size,pn,thickness,unit,price::text,source_document,source_page::text) ILIKE '%'||$2||'%') ORDER BY family,size,pn,name LIMIT $3 OFFSET $4`, [req.context.company_id, search, limit, offset])
      const count = await db.query(`SELECT count(*) count FROM products WHERE company_id=$1 AND active=true AND ($2='' OR concat_ws(' ',sku,sap_item_code,name,family,category,size,pn,thickness,unit,price::text,source_document,source_page::text) ILIKE '%'||$2||'%')`, [req.context.company_id, search])
      res.json({ data: result.rows.map(productDto), count: Number(count.rows[0].count) })
    } catch (error) { next(error) }
  })

  app.post('/api/products', requireProductManagement, requireMenuAccess('catalog'), async (req, res, next) => {
    try {
      const input = productInput.parse(req.body)
      const created = await db.transaction(async client => {
        const result = await client.query(`INSERT INTO products(company_id,sku,sap_item_code,name,family,category,size,pn,thickness,unit,price,cost,track_stock,reorder_point,source_document,image_path) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,'manual',$15) RETURNING *`, [req.context.company_id, input.sku, input.sapItemCode || null, input.name, input.family, input.category, input.size || null, input.pn || null, input.thickness || null, input.unit, input.price, input.cost, input.trackStock, input.reorderPoint, input.imagePath || '/assets/products/pe100.png'])
        if (input.trackStock && new Decimal(input.initialStock).gt(0)) {
          await applyStockMovement(client, { companyId: req.context.company_id, productId: result.rows[0].id, quantity: input.initialStock, type: 'receive', reason: 'ยอดยกมาเริ่มต้น', userId: req.context.user_id })
        }
        const fresh = await client.query('SELECT * FROM products WHERE id=$1', [result.rows[0].id])
        await client.query(`INSERT INTO audit_logs(company_id,user_id,action,entity_type,entity_id,after_data) VALUES($1,$2,'create','product',$3,$4)`, [req.context.company_id, req.context.user_id, fresh.rows[0].id, fresh.rows[0]])
        return fresh.rows[0]
      })
      res.status(201).json({ data: productDto(created) })
    } catch (error) { next(error) }
  })

  app.patch('/api/products/:id', requireProductManagement, requireMenuAccess('catalog'), async (req, res, next) => {
    try {
      const id = uuid.parse(req.params.id)
      const input = productUpdateInput.parse(req.body)
      const updated = await db.transaction(async client => {
        const current = await client.query('SELECT * FROM products WHERE id=$1 AND company_id=$2 FOR UPDATE', [id, req.context.company_id])
        if (!current.rowCount) throw Object.assign(new Error('ไม่พบสินค้า'), { status: 404 })
        if (Number(current.rows[0].version) !== input.version) throw Object.assign(new Error('สินค้าถูกแก้ไขโดยผู้ใช้อื่น กรุณาโหลดใหม่'), { status: 409 })
        const fields = { name: 'name', price: 'price', cost: 'cost', unit: 'unit', family: 'family', category: 'category', size: 'size', pn: 'pn', thickness: 'thickness', sapItemCode: 'sap_item_code', trackStock: 'track_stock', reorderPoint: 'reorder_point', imagePath: 'image_path' }
        const sets = []; const values = [id, req.context.company_id, input.version]
        for (const [key, column] of Object.entries(fields)) {
          if (Object.hasOwn(input, key)) { values.push(input[key]); sets.push(`${column}=$${values.length}`) }
        }
        const result = await client.query(`UPDATE products SET ${sets.length ? sets.join(',') + ',' : ''}version=version+1,updated_at=now() WHERE id=$1 AND company_id=$2 AND version=$3 RETURNING *`, values)
        if (!result.rowCount) throw Object.assign(new Error('สินค้าถูกแก้ไขโดยผู้ใช้อื่น กรุณาโหลดใหม่'), { status: 409 })
        await client.query(`INSERT INTO audit_logs(company_id,user_id,action,entity_type,entity_id,before_data,after_data) VALUES($1,$2,'update','product',$3,$4,$5)`, [req.context.company_id, req.context.user_id, id, { price: current.rows[0].price, cost: current.rows[0].cost }, { price: result.rows[0].price, cost: result.rows[0].cost }])
        return result.rows[0]
      })
      res.json({ data: productDto(updated) })
    } catch (error) { next(error) }
  })

  app.post('/api/products/:id/stock', requireProductManagement, requireMenuAccess('catalog'), async (req, res, next) => {
    try {
      const id = uuid.parse(req.params.id)
      const input = z.object({ type: z.enum(['receive', 'issue', 'adjust']), quantity: decimalInput({ name: 'quantity', scale: 4, min: '0.0001', max: '1000000000000' }), reason: z.string().trim().max(500).optional().nullable() }).parse(req.body)
      const result = await db.transaction(async client => {
        const product = await client.query('SELECT * FROM products WHERE id=$1 AND company_id=$2 FOR UPDATE', [id, req.context.company_id])
        if (!product.rowCount) throw Object.assign(new Error('ไม่พบสินค้า'), { status: 404 })
        if (!product.rows[0].track_stock) throw Object.assign(new Error('สินค้านี้ยังไม่ได้เปิดใช้งานการติดตามสต๊อก'), { status: 409 })
        // 'issue' removes, 'receive' adds; 'adjust' sets the balance to the given quantity.
        let signed
        if (input.type === 'adjust') signed = new Decimal(input.quantity).minus(String(product.rows[0].stock_on_hand)).toFixed(4)
        else signed = (input.type === 'issue' ? new Decimal(input.quantity).negated() : new Decimal(input.quantity)).toFixed(4)
        const balance = await applyStockMovement(client, { companyId: req.context.company_id, productId: id, quantity: signed, type: input.type, reason: input.reason || null, referenceType: 'manual', userId: req.context.user_id })
        const fresh = await client.query('SELECT * FROM products WHERE id=$1', [id])
        await client.query(`INSERT INTO audit_logs(company_id,user_id,action,entity_type,entity_id,after_data) VALUES($1,$2,'stock_movement','product',$3,$4)`, [req.context.company_id, req.context.user_id, id, { type: input.type, quantity: input.quantity, balanceAfter: balance?.toFixed(4) }])
        return fresh.rows[0]
      })
      res.json({ data: productDto(result) })
    } catch (error) { next(error) }
  })

  app.get('/api/products/:id/stock-movements', requireMenuAccess('catalog'), async (req, res, next) => {
    try {
      const id = uuid.parse(req.params.id)
      const limit = parseLimit(req.query.limit, 100, 500)
      const result = await db.query(`SELECT m.*,u.display_name created_by_name FROM stock_movements m LEFT JOIN users u ON u.id=m.created_by WHERE m.company_id=$1 AND m.product_id=$2 ORDER BY m.created_at DESC LIMIT $3`, [req.context.company_id, id, limit])
      res.json({ data: result.rows.map(row => ({ id: row.id, type: row.movement_type, quantity: Number(row.quantity), balanceAfter: Number(row.balance_after), reason: row.reason, referenceType: row.reference_type, referenceId: row.reference_id, createdBy: row.created_by_name || 'ระบบ', createdAt: row.created_at })) })
    } catch (error) { next(error) }
  })

  app.get('/api/reports/low-stock', requireMenuAccess('reports', 'catalog'), async (req, res, next) => {
    try {
      const result = await db.query(`SELECT * FROM products WHERE company_id=$1 AND active=true AND track_stock=true AND stock_on_hand <= reorder_point ORDER BY stock_on_hand ASC`, [req.context.company_id])
      res.json({ data: result.rows.map(productDto), count: result.rowCount })
    } catch (error) { next(error) }
  })

  app.post('/api/products/import', requireRoles('admin', 'manager'), requireMenuAccess('import'), async (req, res, next) => {
    try {
      const items = z.array(z.object({ sku: z.string().trim().min(1).max(80).transform(value => value.toUpperCase()), sapItemCode: z.string().trim().max(50).optional().nullable(), name: z.string().trim().min(1).max(500), family: z.string().trim().max(255).default('สินค้านำเข้า'), category: z.string().trim().max(255).default('สินค้าอื่น ๆ'), size: z.string().trim().max(80).optional(), pn: z.string().trim().max(80).optional(), thickness: z.string().trim().max(80).optional(), unit: z.string().trim().min(1).max(50), price: nullableProductPrice })).min(1).max(5000).parse(req.body.items)
      const skus = items.map(item => item.sku)
      if (new Set(skus).size !== skus.length) throw Object.assign(new Error('พบ SKU ซ้ำในไฟล์นำเข้า'), { status: 400 })
      let created = 0
      let updated = 0
      await db.transaction(async client => {
        const existing = await client.query('SELECT sku FROM products WHERE company_id=$1 AND sku=ANY($2::text[])', [req.context.company_id, skus])
        const existingSkus = new Set(existing.rows.map(row => row.sku))
        created = items.length - existingSkus.size
        updated = existingSkus.size
        const normalized = items.map(item => ({
          sku: item.sku, sap_item_code: item.sapItemCode || null, name: item.name,
          family: item.family, category: item.category, size: item.size || null,
          pn: item.pn || null, thickness: item.thickness || null, unit: item.unit,
          price: item.price,
        }))
        await client.query(`INSERT INTO products(company_id,sku,sap_item_code,name,family,category,size,pn,thickness,unit,price,source_document)
          SELECT $1,i.sku,i.sap_item_code,i.name,i.family,i.category,i.size,i.pn,i.thickness,i.unit,i.price,'user-import'
          FROM jsonb_to_recordset($2::jsonb) AS i(sku text,sap_item_code text,name text,family text,category text,size text,pn text,thickness text,unit text,price numeric)
          ON CONFLICT(company_id,sku) DO UPDATE SET sap_item_code=EXCLUDED.sap_item_code,name=EXCLUDED.name,family=EXCLUDED.family,category=EXCLUDED.category,size=EXCLUDED.size,pn=EXCLUDED.pn,thickness=EXCLUDED.thickness,unit=EXCLUDED.unit,price=EXCLUDED.price,active=true,version=products.version+1`, [req.context.company_id, JSON.stringify(normalized)])
        await client.query(`INSERT INTO audit_logs(company_id,user_id,action,entity_type,after_data) VALUES($1,$2,'import','product',$3)`, [req.context.company_id, req.context.user_id, { imported: items.length, created, updated, sampleSkus: skus.slice(0, 100), truncated: skus.length > 100 }])
      })
      res.status(201).json({ imported: items.length, created, updated })
    } catch (error) { next(error) }
  })

  app.get('/api/approval-settings', requireMenuAccess('approvals'), async (req, res, next) => {
    try {
      await db.query('INSERT INTO approval_settings(company_id) VALUES($1) ON CONFLICT(company_id) DO NOTHING', [req.context.company_id])
      const result = await db.query('SELECT * FROM approval_settings WHERE company_id=$1', [req.context.company_id])
      res.json({ data: approvalSettingsDto(result.rows[0]) })
    } catch (error) { next(error) }
  })

  app.patch('/api/approval-settings', requireRoles('admin'), requireMenuAccess('approvals'), async (req, res, next) => {
    try {
      const input = z.object({ enabled: z.boolean(), allowSelfApproval: z.boolean(), requireRejectionNote: z.boolean(), approvalRequiredFrom: z.coerce.number().min(0).max(Number.MAX_SAFE_INTEGER), version: z.coerce.number().int().positive() }).parse(req.body)
      const updated = await db.transaction(async client => {
        await client.query('INSERT INTO approval_settings(company_id) VALUES($1) ON CONFLICT(company_id) DO NOTHING', [req.context.company_id])
        const before = await client.query('SELECT * FROM approval_settings WHERE company_id=$1 FOR UPDATE', [req.context.company_id])
        const result = await client.query('UPDATE approval_settings SET enabled=$2,allow_self_approval=$3,require_rejection_note=$4,approval_required_from=$5,version=version+1,updated_by=$6,updated_at=now() WHERE company_id=$1 AND version=$7 RETURNING *', [req.context.company_id, input.enabled, input.allowSelfApproval, input.requireRejectionNote, input.approvalRequiredFrom, req.context.user_id, input.version])
        if (!result.rowCount) throw Object.assign(new Error('การตั้งค่าถูกแก้ไขโดยผู้ใช้อื่น กรุณาโหลดใหม่'), { status: 409 })
        await client.query(`INSERT INTO audit_logs(company_id,user_id,action,entity_type,before_data,after_data) VALUES($1,$2,'update','approval_settings',$3,$4)`, [req.context.company_id, req.context.user_id, approvalSettingsDto(before.rows[0]), approvalSettingsDto(result.rows[0])])
        return result.rows[0]
      })
      res.json({ data: approvalSettingsDto(updated) })
    } catch (error) { next(error) }
  })

  app.get('/api/approvals', requireRoles('admin', 'manager'), requireMenuAccess('approvals'), async (req, res, next) => {
    try {
      const settingsResult = await db.query('SELECT * FROM approval_settings WHERE company_id=$1', [req.context.company_id])
      const settings = settingsResult.rows[0] || { allow_self_approval: false }
      const result = await db.query(`SELECT ${quotationListColumns('q')},c.name customer_name FROM quotations q JOIN customers c ON c.id=q.customer_id WHERE q.company_id=$1 AND q.status='pending_approval' ORDER BY q.submitted_at ASC,q.created_at ASC`, [req.context.company_id])
      const data = result.rows.map(row => {
        const ownDocument = row.created_by === req.context.user_id
        const limit = req.context.quotation_approval_limit
        const withinLimit = limit === null ? req.context.user_role === 'admin' : new Decimal(String(row.grand_total)).lte(String(limit))
        const canAct = Boolean(req.context.can_approve_quotations && withinLimit && (settings.allow_self_approval || !ownDocument))
        const blockedReason = !req.context.can_approve_quotations ? 'ยังไม่ได้รับสิทธิ์อนุมัติ' : !withinLimit ? 'ยอดเอกสารเกินวงเงินอนุมัติ' : ownDocument && !settings.allow_self_approval ? 'ไม่สามารถอนุมัติเอกสารของตนเอง' : null
        return { ...quoteDto(row), canAct, blockedReason }
      })
      res.json({ data, count: data.length, actionableCount: data.filter(item => item.canAct).length })
    } catch (error) { next(error) }
  })

  app.get('/api/quotations', async (req, res, next) => {
    try {
      const limit = parseLimit(req.query.limit, 50, 500); const offset = parseOffset(req.query.offset); const search = String(req.query.search || '').trim(); const status = optionalQuotationStatus(req.query.status); const dateFrom = optionalIsoDate(req.query.dateFrom); const dateTo = optionalIsoDate(req.query.dateTo)
      const ownOnly = req.context.user_role === 'sales'
      const where = `q.company_id=$1 AND ($2='' OR q.quote_number ILIKE '%'||$2||'%' OR q.base_quote_number ILIKE '%'||$2||'%' OR c.name ILIKE '%'||$2||'%') AND ($3='' OR q.status::text=$3) AND ($4::date IS NULL OR q.quote_date >= $4::date) AND ($5::date IS NULL OR q.quote_date <= $5::date) AND ($6::boolean=false OR q.created_by=$7)`
      const params = [req.context.company_id, search, status, dateFrom, dateTo, ownOnly, req.context.user_id]
      const [result, total] = await Promise.all([
        db.query(`SELECT ${quotationListColumns('q')},c.name customer_name,decision.decision latest_approval_decision,decision.note latest_approval_note,decision.decided_at latest_approval_at,decision.decided_by_name latest_approval_by
          FROM quotations q JOIN customers c ON c.id=q.customer_id
          LEFT JOIN LATERAL (
            SELECT d.decision,d.note,d.decided_at,u.display_name decided_by_name
            FROM quotation_approval_decisions d JOIN users u ON u.id=d.decided_by
            WHERE d.quotation_id=q.id ORDER BY d.decided_at DESC LIMIT 1
          ) decision ON true
          WHERE ${where} ORDER BY q.created_at DESC LIMIT $8 OFFSET $9`, [...params, limit, offset]),
        db.query(`SELECT count(*) count FROM quotations q JOIN customers c ON c.id=q.customer_id WHERE ${where}`, params),
      ])
      res.json({ data: result.rows.map(quoteDto), count: result.rowCount, total: Number(total.rows[0].count) })
    } catch (error) { next(error) }
  })

  app.get('/api/audit-logs', requireRoles('admin'), requireMenuAccess('audit'), async (req, res, next) => {
    try {
      const limit = parseLimit(req.query.limit, 200, 1000)
      const offset = parseOffset(req.query.offset)
      const search = String(req.query.search || '').trim().slice(0, 200)
      const action = String(req.query.action || '').trim().slice(0, 100)
      const entityType = String(req.query.entityType || '').trim().slice(0, 80)
      const userId = req.query.userId ? uuid.parse(req.query.userId) : null
      const dateFrom = optionalIsoDate(req.query.dateFrom)
      const dateTo = optionalIsoDate(req.query.dateTo)
      const parameters = [req.context.company_id, search, action, entityType, userId, dateFrom, dateTo, limit, offset]
      const where = `a.company_id=$1
        AND ($2='' OR a.action ILIKE '%'||$2||'%' OR a.entity_type ILIKE '%'||$2||'%' OR u.display_name ILIKE '%'||$2||'%' OR a.entity_id::text ILIKE '%'||$2||'%')
        AND ($3='' OR a.action=$3) AND ($4='' OR a.entity_type=$4) AND ($5::uuid IS NULL OR a.user_id=$5)
        AND ($6::date IS NULL OR a.created_at >= $6::date) AND ($7::date IS NULL OR a.created_at < $7::date + interval '1 day')`
      const [logs, total, facets] = await Promise.all([
        db.query(`SELECT a.id,a.action,a.entity_type,a.entity_id,a.before_data,a.after_data,a.ip_address,a.user_agent,a.created_at,u.display_name,u.username
          FROM audit_logs a LEFT JOIN users u ON u.id=a.user_id WHERE ${where} ORDER BY a.created_at DESC,a.id DESC LIMIT $8 OFFSET $9`, parameters),
        db.query(`SELECT count(*) count FROM audit_logs a LEFT JOIN users u ON u.id=a.user_id WHERE ${where}`, parameters.slice(0, 7)),
        db.query(`SELECT array_agg(DISTINCT action ORDER BY action) actions,array_agg(DISTINCT entity_type ORDER BY entity_type) entity_types FROM audit_logs WHERE company_id=$1`, [req.context.company_id]),
      ])
      res.json({ data: logs.rows.map(row => ({ id: row.id, action: row.action, entityType: row.entity_type, entityId: row.entity_id, before: row.before_data, after: row.after_data, ipAddress: row.ip_address, userAgent: row.user_agent, createdAt: row.created_at, userName: row.display_name || 'ระบบ', userUsername: row.username || null })), total: Number(total.rows[0].count), facets: { actions: facets.rows[0].actions || [], entityTypes: facets.rows[0].entity_types || [] } })
    } catch (error) { next(error) }
  })

  app.post('/api/audit-logs/export-event', requireRoles('admin'), requireMenuAccess('audit'), async (req, res, next) => {
    try {
      const input = z.object({ count: z.coerce.number().int().min(0).max(1000) }).parse(req.body)
      await db.query(`INSERT INTO audit_logs(company_id,user_id,action,entity_type,after_data,ip_address,user_agent) VALUES($1,$2,'export_audit_logs','audit_log',$3,$4,$5)`, [req.context.company_id, req.context.user_id, { exportedCount: input.count }, req.ip || null, String(req.get('user-agent') || '').slice(0, 1000) || null])
      res.status(201).json({ data: { recorded: true } })
    } catch (error) { next(error) }
  })

  app.get('/api/login-activity', requireRoles('admin', 'manager'), requireMenuAccess('login-activity'), async (req, res, next) => {
    try {
      const limit = parseLimit(req.query.limit, 100, 500)
      const offset = parseOffset(req.query.offset)
      const userId = req.query.userId ? uuid.parse(req.query.userId) : null
      const dateFrom = optionalIsoDate(req.query.dateFrom)
      const dateTo = optionalIsoDate(req.query.dateTo)
      const where = `a.company_id=$1 AND a.entity_type='authentication'
        AND a.action IN ('login_success','login_failed','logout')
        AND ($2::uuid IS NULL OR a.user_id=$2)
        AND ($3::date IS NULL OR a.created_at >= $3::date)
        AND ($4::date IS NULL OR a.created_at < $4::date + interval '1 day')`
      const params = [req.context.company_id, userId, dateFrom, dateTo, limit, offset]
      const [events, total] = await Promise.all([
        db.query(`SELECT a.id,a.action,a.created_at,a.ip_address,a.user_agent,u.display_name,u.username,u.role
          FROM audit_logs a LEFT JOIN users u ON u.id=a.user_id WHERE ${where}
          ORDER BY a.created_at DESC,a.id DESC LIMIT $5 OFFSET $6`, params),
        db.query(`SELECT count(*) count FROM audit_logs a WHERE ${where}`, params.slice(0, 4)),
      ])
      res.json({ data: events.rows.map(row => ({ id: row.id, action: row.action, createdAt: row.created_at, ipAddress: row.ip_address, userAgent: row.user_agent, userName: row.display_name || 'ไม่ทราบผู้ใช้', username: row.username || null, role: row.role || null })), total: Number(total.rows[0].count) })
    } catch (error) { next(error) }
  })

  app.get('/api/quotations/:id', requireMenuAccess('quotes', 'history', 'approvals'), async (req, res, next) => {
    try {
      const id = uuid.parse(req.params.id)
      const header = await db.query(`SELECT q.*,row_to_json(c.*) customer FROM quotations q JOIN customers c ON c.id=q.customer_id WHERE q.id=$1 AND q.company_id=$2 AND ($3::boolean=false OR q.created_by=$4)`, [id, req.context.company_id, req.context.user_role === 'sales', req.context.user_id])
      if (!header.rowCount) throw Object.assign(new Error('Quotation not found'), { status: 404 })
      const lines = await db.query(`SELECT qi.*,p.name product_name,p.sap_item_code FROM quotation_items qi LEFT JOIN products p ON p.id=qi.product_id WHERE qi.quotation_id=$1 ORDER BY line_no`, [id])
      const issuer = await hydrateIssuerSnapshot(db, req.context.company_id, header.rows[0].issuer_snapshot)
      res.json({ data: { ...header.rows[0], issuer_snapshot: issuer, customer: header.rows[0].customer_snapshot || customerDto(header.rows[0].customer), lines: lines.rows } })
    } catch (error) { next(error) }
  })

  app.get('/api/quotations/:id/history', requireMenuAccess('history'), async (req, res, next) => {
    try {
      const id = uuid.parse(req.params.id)
      const quotation = await db.query(`SELECT q.*,c.name customer_name,c.customer_code FROM quotations q JOIN customers c ON c.id=q.customer_id WHERE q.id=$1 AND q.company_id=$2 AND ($3::boolean=false OR q.created_by=$4)`, [id, req.context.company_id, req.context.user_role === 'sales', req.context.user_id])
      if (!quotation.rowCount) throw Object.assign(new Error('Quotation not found'), { status: 404 })
      const history = await db.query(`SELECT h.id,h.from_status,h.to_status,h.note,h.changed_at,u.display_name changed_by FROM quotation_status_history h LEFT JOIN users u ON u.id=h.changed_by WHERE h.quotation_id=$1 ORDER BY h.changed_at DESC`, [id])
      const approvals = await db.query(`SELECT d.id,d.decision,d.quotation_total,d.approver_limit,d.note,d.decided_at,u.display_name decided_by FROM quotation_approval_decisions d JOIN users u ON u.id=d.decided_by WHERE d.quotation_id=$1 ORDER BY d.decided_at DESC`, [id])
      const audit = await db.query(`SELECT a.action,a.after_data,a.created_at,u.display_name changed_by FROM audit_logs a LEFT JOIN users u ON u.id=a.user_id WHERE a.entity_type='quotation' AND a.entity_id=$1 ORDER BY a.created_at DESC`, [id])
      res.json({ data: { quotation: quoteDto(quotation.rows[0]), timeline: history.rows.map(row => ({ id: row.id, fromStatus: row.from_status, toStatus: row.to_status, note: row.note, changedAt: row.changed_at, changedBy: row.changed_by || 'ระบบ' })), approvals: approvals.rows.map(row => ({ id: row.id, decision: row.decision, quotationTotal: Number(row.quotation_total), approverLimit: row.approver_limit === null ? null : Number(row.approver_limit), note: row.note, decidedAt: row.decided_at, decidedBy: row.decided_by })), audit: audit.rows } })
    } catch (error) { next(error) }
  })

  app.post('/api/quotations/:id/events', requireRoles('admin', 'manager', 'sales'), requireMenuAccess('quotes', 'history', 'approvals'), async (req, res, next) => {
    try {
      const id = uuid.parse(req.params.id)
      const input = z.object({ event: z.enum(['view_document', 'download_excel', 'print_or_save_pdf']) }).parse(req.body)
      const quotation = await db.query('SELECT id,created_by,status,quote_number FROM quotations WHERE id=$1 AND company_id=$2', [id, req.context.company_id])
      if (!quotation.rowCount) throw Object.assign(new Error('ไม่พบใบเสนอราคา'), { status: 404 })
      if (req.context.user_role === 'sales' && quotation.rows[0].created_by !== req.context.user_id) throw Object.assign(new Error('ไม่มีสิทธิ์เข้าถึงเอกสารนี้'), { status: 403 })
      await db.query(`INSERT INTO audit_logs(company_id,user_id,action,entity_type,entity_id,after_data) VALUES($1,$2,$3,'quotation',$4,$5)`, [req.context.company_id, req.context.user_id, input.event, id, { status: quotation.rows[0].status, quoteNumber: quotation.rows[0].quote_number }])
      res.status(201).json({ data: { recorded: true } })
    } catch (error) { next(error) }
  })

  app.post('/api/quotations/:id/revisions', requireRoles('admin', 'manager', 'sales'), requireMenuAccess('quotes'), async (req, res, next) => {
    try {
      const id = uuid.parse(req.params.id)
      const revised = await db.transaction(async client => {
        const sourceResult = await client.query('SELECT * FROM quotations WHERE id=$1 AND company_id=$2 FOR UPDATE', [id, req.context.company_id])
        if (!sourceResult.rowCount) throw Object.assign(new Error('ไม่พบใบเสนอราคา'), { status: 404 })
        const source = sourceResult.rows[0]
        if (source.status !== 'rejected') throw Object.assign(new Error('สร้าง Revision ได้เฉพาะเอกสารที่ไม่อนุมัติ'), { status: 409 })
        if (req.context.user_role === 'sales' && source.created_by !== req.context.user_id) throw Object.assign(new Error('แก้ไขได้เฉพาะเอกสารที่ตนเองสร้าง'), { status: 403 })
        const base = source.base_quote_number || source.quote_number
        const nextRevision = Number((await client.query('SELECT COALESCE(max(revision_no),0)+1 revision FROM quotations WHERE company_id=$1 AND base_quote_number=$2', [req.context.company_id, base])).rows[0].revision)
        const storedNumber = `${base}-R${nextRevision}`
        const inserted = await client.query(`INSERT INTO quotations(company_id,issuer_company_id,issuer_snapshot,quote_number,base_quote_number,revision_no,revised_from_id,customer_id,customer_snapshot,quote_date,valid_until,subtotal,discount_total,shipping_rate_id,shipping_snapshot,shipping_amount,tax_rate,tax_total,grand_total,tax_inclusive,credit_terms,delivery_terms,notes,sales_person_name,sales_person_title,created_by,updated_by)
          SELECT company_id,issuer_company_id,issuer_snapshot,$2,$3,$4,id,customer_id,customer_snapshot,quote_date,valid_until,subtotal,discount_total,shipping_rate_id,shipping_snapshot,shipping_amount,tax_rate,tax_total,grand_total,tax_inclusive,credit_terms,delivery_terms,notes,sales_person_name,sales_person_title,$5,$5 FROM quotations WHERE id=$1 RETURNING *`, [id, storedNumber, base, nextRevision, req.context.user_id])
        const created = inserted.rows[0]
        await client.query(`INSERT INTO quotation_items(quotation_id,line_no,product_id,sku,description,quantity,unit,unit_price,discount_percent,discount_steps,gross_amount,discount_amount,product_version,price_override_reason,tax_code) SELECT $2,line_no,product_id,sku,description,quantity,unit,unit_price,discount_percent,discount_steps,gross_amount,discount_amount,product_version,price_override_reason,tax_code FROM quotation_items WHERE quotation_id=$1`, [id, created.id])
        await client.query(`INSERT INTO quotation_status_history(quotation_id,to_status,note,changed_by) VALUES($1,'draft',$2,$3)`, [created.id, `สร้าง Revision ${nextRevision} จาก ${base} Rev.${source.revision_no || 0}`, req.context.user_id])
        await client.query(`INSERT INTO audit_logs(company_id,user_id,action,entity_type,entity_id,before_data,after_data) VALUES($1,$2,'create_revision','quotation',$3,$4,$5)`, [req.context.company_id, req.context.user_id, created.id, { sourceId: id, revisionNo: source.revision_no || 0 }, { baseQuoteNumber: base, revisionNo: nextRevision }])
        return created
      })
      res.status(201).json({ data: quoteDto(revised) })
    } catch (error) { next(error) }
  })

  app.patch('/api/quotations/:id', requireRoles('admin', 'manager', 'sales'), requireMenuAccess('quotes'), async (req, res, next) => {
    try {
      const id = uuid.parse(req.params.id); const input = quotationUpdateInput.parse(req.body)
      if (input.skipApproval && !req.context.can_bypass_quotation_approval) throw Object.assign(new Error('Admin ยังไม่ได้เปิดสิทธิ์ให้คุณข้ามการอนุมัติใบเสนอราคา'), { status: 403 })
      const updated = await db.transaction(async client => {
        const currentResult = await client.query('SELECT * FROM quotations WHERE id=$1 AND company_id=$2 FOR UPDATE', [id, req.context.company_id])
        if (!currentResult.rowCount) throw Object.assign(new Error('ไม่พบใบเสนอราคา'), { status: 404 })
        const current = currentResult.rows[0]
        if (current.status !== 'draft') throw Object.assign(new Error('แก้ไขได้เฉพาะ Revision ที่เป็นฉบับร่าง'), { status: 409 })
        if (req.context.user_role === 'sales' && current.created_by !== req.context.user_id) throw Object.assign(new Error('แก้ไขได้เฉพาะเอกสารที่ตนเองสร้าง'), { status: 403 })
        if (Number(current.version) !== input.version) throw Object.assign(new Error('เอกสารถูกแก้ไขโดยผู้ใช้อื่น กรุณาโหลดฉบับล่าสุด'), { status: 409 })
        const issuer = await client.query('SELECT * FROM issuer_companies WHERE id=$1 AND tenant_company_id=$2 AND active=true', [input.issuerCompanyId, req.context.company_id])
        if (!issuer.rowCount) throw Object.assign(new Error('ไม่พบบริษัทผู้ออกเอกสาร'), { status: 400 })
        const lines = await validateQuoteProducts(client, req.context.company_id, input.lines, req.context, input.customer?.id || input.customerId || null)
        rejectUnsupportedTaxCodes(lines)
        const customerResult = await client.query('SELECT * FROM customers WHERE id=$1 AND company_id=$2 AND active=true', [input.customer.id, req.context.company_id])
        if (!customerResult.rowCount) throw Object.assign(new Error('ไม่พบลูกค้าที่เลือกหรือลูกค้าถูกพักการใช้งาน'), { status: 409 })
        const customer = customerResult.rows[0]
        const shipping = await resolveShippingRate(client, req.context.company_id, input.shippingRateId, input.shippingRateVersion, input.customShipping, current)
        const totals = calculateQuoteTotalsForApi(lines, input.taxRate, shipping.amount, { taxInclusive: input.taxInclusive })
        const validUntil = new Date(input.quoteDate); validUntil.setUTCDate(validUntil.getUTCDate()+input.validityDays)
        const result = await client.query(`UPDATE quotations SET issuer_company_id=$2,issuer_snapshot=$3,customer_id=$4,customer_snapshot=$5,quote_date=$6,valid_until=$7,subtotal=$8,discount_total=$9,shipping_rate_id=$10,shipping_snapshot=$11,shipping_amount=$12,tax_rate=$13,tax_total=$14,grand_total=$15,credit_terms=$16,delivery_terms=$17,notes=$18,approval_bypass=$19,tax_inclusive=$20,version=version+1,updated_by=$21,updated_at=now() WHERE id=$1 AND version=$22 RETURNING *`, [id, issuer.rows[0].id, issuerSnapshot(issuer.rows[0]), customer.id, quotationCustomerSnapshot(customer, input.customer, req.body.customer), input.quoteDate.toISOString().slice(0,10), validUntil.toISOString().slice(0,10), totals.subtotal, totals.discountTotal, shipping.id, shipping.snapshot, totals.shippingAmount, input.taxRate, totals.taxTotal, totals.grandTotal, input.creditTerms, input.deliveryTerms, input.notes, input.skipApproval, input.taxInclusive, req.context.user_id, input.version])
        if (!result.rowCount) throw Object.assign(new Error('เอกสารถูกแก้ไขโดยผู้ใช้อื่น กรุณาโหลดฉบับล่าสุด'), { status: 409 })
        await client.query('DELETE FROM quotation_items WHERE quotation_id=$1', [id])
        for (const line of totals.lines) await client.query(`INSERT INTO quotation_items(quotation_id,line_no,product_id,sku,description,quantity,unit,unit_price,discount_percent,discount_steps,gross_amount,discount_amount,product_version,price_override_reason,tax_code) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`, [id,line.lineNo,line.productId||null,line.sku||null,line.description,line.quantity,line.unit,line.unitPrice,line.discountPercent||'0',line.discountSteps||[],line.grossAmount,line.discountAmount,line.productVersion||null,line.priceOverrideReason||null,line.taxCode||null])
        await client.query(`INSERT INTO audit_logs(company_id,user_id,action,entity_type,entity_id,before_data,after_data) VALUES($1,$2,'update_revision','quotation',$3,$4,$5)`, [req.context.company_id, req.context.user_id, id, { version: current.version, total: current.grand_total, skipApproval: Boolean(current.approval_bypass) }, { version: result.rows[0].version, total: result.rows[0].grand_total, revisionNo: result.rows[0].revision_no, skipApproval: Boolean(result.rows[0].approval_bypass) }])
        return result.rows[0]
      })
      res.json({ data: quoteDto(updated) })
    } catch (error) { next(error) }
  })

  app.post('/api/quotations', requireRoles('admin', 'manager', 'sales'), requireMenuAccess('quotes'), async (req, res, next) => {
    try {
      const input = quotationInput.parse(req.body)
      if (input.skipApproval && !req.context.can_bypass_quotation_approval) throw Object.assign(new Error('Admin ยังไม่ได้เปิดสิทธิ์ให้คุณข้ามการอนุมัติใบเสนอราคา'), { status: 403 })
      const idempotencyKey = input.idempotencyKey || (req.get('Idempotency-Key') ? uuid.parse(req.get('Idempotency-Key')) : null)
      const requestFingerprint = quotationRequestFingerprint(input)
      const created = await db.transaction(async client => {
        if (idempotencyKey) {
          // Serialize only requests carrying the same logical key. This makes a
          // concurrent double-click return the already-created document rather
          // than leaking a unique-constraint 409 after issuing another number.
          await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`${req.context.company_id}:${idempotencyKey}`])
          const replay = await client.query(`SELECT q.*,c.name customer_name FROM quotations q JOIN customers c ON c.id=q.customer_id WHERE q.company_id=$1 AND q.idempotency_key=$2 FOR UPDATE`, [req.context.company_id, idempotencyKey])
          if (replay.rowCount) {
            if (replay.rows[0].idempotency_request_hash !== requestFingerprint) {
              throw Object.assign(new Error('Idempotency-Key นี้ถูกใช้กับข้อมูลใบเสนอราคาอื่นแล้ว'), { status: 409, code: 'idempotency_conflict' })
            }
            return replay.rows[0]
          }
        }
        const issuer = input.issuerCompanyId
          ? await client.query('SELECT * FROM issuer_companies WHERE id=$1 AND tenant_company_id=$2 AND active=true', [input.issuerCompanyId, req.context.company_id])
          : await client.query('SELECT * FROM issuer_companies WHERE tenant_company_id=$1 AND is_default=true AND active=true', [req.context.company_id])
        if (!issuer.rowCount) throw Object.assign(new Error('ไม่พบบริษัทผู้ออกเอกสารที่เลือก'), { status: 400 })
        const lines = await validateQuoteProducts(client, req.context.company_id, input.lines, req.context, input.customer?.id || input.customerId || null)
        rejectUnsupportedTaxCodes(lines)
        const shipping = await resolveShippingRate(client, req.context.company_id, input.shippingRateId, input.shippingRateVersion, input.customShipping)
        const totals = calculateQuoteTotalsForApi(lines, input.taxRate, shipping.amount, { taxInclusive: input.taxInclusive })
        let customer
        if (input.customer.id) {
          const result = await client.query('SELECT * FROM customers WHERE id=$1 AND company_id=$2 AND active=true', [input.customer.id, req.context.company_id]); customer = result.rows[0]
          if (!customer) throw Object.assign(new Error('ไม่พบลูกค้าที่เลือกหรือลูกค้าถูกพักการใช้งาน'), { status: 409 })
        } else if (input.customer.taxId) {
          const result = await client.query('SELECT * FROM customers WHERE company_id=$1 AND tax_id=$2', [req.context.company_id, input.customer.taxId]); customer = result.rows[0]
          // Suspended customers are hidden from the picker, so sales retypes the
          // details by hand and lands here. Re-binding silently would both bypass
          // the block and wedge the draft: PATCH requires an active customer, so
          // the quotation could never be edited again.
          if (customer && !customer.active) throw Object.assign(new Error('ไม่พบลูกค้าที่เลือกหรือลูกค้าถูกพักการใช้งาน'), { status: 409 })
        }
        if (!customer) {
          const no = await nextSequence(client, req.context.company_id, 'customer', 'ALL'); const code = `CUST-${String(no).padStart(4, '0')}`
          const result = await client.query(`INSERT INTO customers(company_id,customer_code,name,tax_id,phone,email,contact_name,address,payment_terms_days,created_by,updated_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$10) RETURNING *`, [req.context.company_id, code, input.customer.name, input.customer.taxId || null, input.customer.phone || null, input.customer.email || null, input.customer.contact || null, input.customer.address || null, input.customer.paymentTermsDays, req.context.user_id]); customer = result.rows[0]
        }
        const date = input.quoteDate
        const issuedNumber = await client.query('SELECT * FROM issue_quotation_number($1,$2::date)', [req.context.company_id, date.toISOString().slice(0,10)])
        const quoteNumber = issuedNumber.rows[0].document_number
        const validUntil = new Date(date); validUntil.setUTCDate(validUntil.getUTCDate() + input.validityDays)
        const roleTitle = { admin: 'ผู้ดูแลระบบ', manager: 'ผู้จัดการ', sales: 'ฝ่ายขาย', viewer: 'ดูข้อมูลเท่านั้น' }[req.context.user_role] || 'ผู้เสนอราคา'
        const quotation = await client.query(`INSERT INTO quotations(company_id,issuer_company_id,issuer_snapshot,quote_number,base_quote_number,customer_id,customer_snapshot,quote_date,valid_until,subtotal,discount_total,shipping_rate_id,shipping_snapshot,shipping_amount,tax_rate,tax_total,grand_total,credit_terms,delivery_terms,notes,approval_bypass,tax_inclusive,idempotency_key,idempotency_request_hash,sales_person_name,sales_person_title,created_by,updated_by) VALUES($1,$2,$3,$4,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$26) RETURNING *`, [req.context.company_id, issuer.rows[0].id, issuerSnapshot(issuer.rows[0]), quoteNumber, customer.id, quotationCustomerSnapshot(customer, input.customer, req.body.customer), date.toISOString().slice(0,10), validUntil.toISOString().slice(0,10), totals.subtotal, totals.discountTotal, shipping.id, shipping.snapshot, totals.shippingAmount, input.taxRate, totals.taxTotal, totals.grandTotal, input.creditTerms, input.deliveryTerms, input.notes, input.skipApproval, input.taxInclusive, idempotencyKey, requestFingerprint, req.context.display_name, req.context.job_title || roleTitle, req.context.user_id])
        for (const line of totals.lines) await client.query(`INSERT INTO quotation_items(quotation_id,line_no,product_id,sku,description,quantity,unit,unit_price,discount_percent,discount_steps,gross_amount,discount_amount,product_version,price_override_reason,tax_code) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`, [quotation.rows[0].id, line.lineNo, line.productId || null, line.sku || null, line.description, line.quantity, line.unit, line.unitPrice, line.discountPercent || '0', line.discountSteps || [], line.grossAmount, line.discountAmount, line.productVersion || null, line.priceOverrideReason || null, line.taxCode || null])
        await client.query(`INSERT INTO quotation_status_history(quotation_id,to_status,note,changed_by) VALUES($1,'draft','Created',$2)`, [quotation.rows[0].id, req.context.user_id])
        await client.query(`INSERT INTO audit_logs(company_id,user_id,action,entity_type,entity_id,after_data) VALUES($1,$2,'create','quotation',$3,$4)`, [req.context.company_id, req.context.user_id, quotation.rows[0].id, { ...quotation.rows[0], lines: totals.lines }])
        return { ...quotation.rows[0], customer_name: customer.name }
      })
      res.status(201).json({ data: quoteDto(created) })
    } catch (error) { next(error) }
  })

  app.post('/api/quotations/:id/submit', requireRoles('admin', 'manager', 'sales'), requireMenuAccess('quotes'), async (req, res, next) => {
    try {
      const id = uuid.parse(req.params.id)
      const submitInput = z.object({ skipApproval: z.boolean().optional() }).parse(req.body || {})
      const updated = await db.transaction(async client => {
        const current = await client.query('SELECT * FROM quotations WHERE id=$1 AND company_id=$2 FOR UPDATE', [id, req.context.company_id])
        if (!current.rowCount) throw Object.assign(new Error('ไม่พบใบเสนอราคา'), { status: 404 })
        const quotation = current.rows[0]
        if (!['draft', 'rejected'].includes(quotation.status)) throw Object.assign(new Error('ส่งอนุมัติได้เฉพาะเอกสารร่างหรือเอกสารที่ถูกส่งกลับ'), { status: 409 })
        if (req.context.user_role === 'sales' && quotation.created_by !== req.context.user_id) throw Object.assign(new Error('ฝ่ายขายส่งอนุมัติได้เฉพาะเอกสารที่ตนเองสร้าง'), { status: 403 })
        await client.query('INSERT INTO approval_settings(company_id) VALUES($1) ON CONFLICT(company_id) DO NOTHING', [req.context.company_id])
        const settings = (await client.query('SELECT * FROM approval_settings WHERE company_id=$1 FOR SHARE', [req.context.company_id])).rows[0]
        const approvalBypass = submitInput.skipApproval ?? Boolean(quotation.approval_bypass)
        if (approvalBypass && !req.context.can_bypass_quotation_approval) throw Object.assign(new Error('Admin ยังไม่ได้เปิดสิทธิ์ให้คุณข้ามการอนุมัติใบเสนอราคา'), { status: 403 })
        const outcome = resolveApprovalOutcome(settings, quotation.grand_total, approvalBypass)
        let nextStatus = outcome.status
        const approvalRequired = outcome.approvalRequired
        if (approvalRequired) {
          const eligible = await client.query(`SELECT id FROM users WHERE company_id=$1 AND active=true AND deleted_at IS NULL AND can_approve_quotations=true AND role IN ('admin','manager') AND ($2::boolean OR id<>$3) AND ((role='admin' AND quotation_approval_limit IS NULL) OR quotation_approval_limit >= $4) LIMIT 1`, [req.context.company_id, settings.allow_self_approval, quotation.created_by, quotation.grand_total])
          if (!eligible.rowCount) throw Object.assign(new Error('ไม่มีผู้อนุมัติที่มีวงเงินเพียงพอ กรุณาให้ Admin ตรวจสิทธิ์และวงเงินก่อนส่ง'), { status: 409 })
          nextStatus = 'pending_approval'
        }
        const result = await client.query(`UPDATE quotations SET status=$2::quotation_status,submitted_at=now(),submitted_by=$3::uuid,approved_at=CASE WHEN $2::text='approved' THEN now() ELSE NULL END,approved_by=CASE WHEN $2::text='approved' THEN $3::uuid ELSE NULL END,approval_bypass=$4,version=version+1,updated_by=$3::uuid WHERE id=$1 RETURNING *`, [id, nextStatus, req.context.user_id, approvalBypass])
        const transitionNote = outcome.note
        await client.query(`INSERT INTO quotation_status_history(quotation_id,from_status,to_status,note,changed_by) VALUES($1,$2,$3,$4,$5)`, [id, quotation.status, nextStatus, transitionNote, req.context.user_id])
        await client.query(`INSERT INTO audit_logs(company_id,user_id,action,entity_type,entity_id,before_data,after_data) VALUES($1,$2,$3,'quotation',$4,$5,$6)`, [req.context.company_id, req.context.user_id, approvalBypass ? 'self_approve_quotation' : 'submit_for_approval', id, { status: quotation.status, total: quotation.grand_total, skipApproval: Boolean(quotation.approval_bypass) }, { status: nextStatus, total: quotation.grand_total, skipApproval: approvalBypass }])
        return result.rows[0]
      })
      res.json({ data: quoteDto(updated) })
    } catch (error) { next(error) }
  })

  app.post('/api/quotations/:id/approval-decisions', requireRoles('admin', 'manager'), requireMenuAccess('approvals'), async (req, res, next) => {
    try {
      const id = uuid.parse(req.params.id)
      const input = z.object({ decision: z.enum(['approved', 'rejected']), note: z.string().trim().max(2000).optional().default('') }).parse(req.body)
      const updated = await db.transaction(async client => {
        const current = await client.query('SELECT * FROM quotations WHERE id=$1 AND company_id=$2 FOR UPDATE', [id, req.context.company_id])
        if (!current.rowCount) throw Object.assign(new Error('ไม่พบใบเสนอราคา'), { status: 404 })
        const quotation = current.rows[0]
        if (quotation.status !== 'pending_approval') throw Object.assign(new Error('เอกสารนี้ไม่ได้อยู่ระหว่างรออนุมัติ'), { status: 409 })
        const settings = (await client.query('SELECT * FROM approval_settings WHERE company_id=$1', [req.context.company_id])).rows[0] || { allow_self_approval: false, require_rejection_note: true }
        if (!req.context.can_approve_quotations) throw Object.assign(new Error('บัญชีนี้ยังไม่ได้รับสิทธิ์อนุมัติใบเสนอราคา'), { status: 403 })
        if (!settings.allow_self_approval && quotation.created_by === req.context.user_id) throw Object.assign(new Error('ไม่สามารถอนุมัติหรือปฏิเสธเอกสารที่ตนเองสร้าง'), { status: 403 })
        const limit = req.context.quotation_approval_limit
        const exceedsLimit = limit === null ? req.context.user_role !== 'admin' : new Decimal(String(quotation.grand_total)).gt(String(limit))
        if (exceedsLimit) throw Object.assign(new Error(`ยอดเอกสารเกินวงเงินอนุมัติของคุณ (${Number(limit || 0).toLocaleString('th-TH')} บาท)`), { status: 403 })
        if (input.decision === 'rejected' && settings.require_rejection_note && !input.note) throw Object.assign(new Error('กรุณาระบุเหตุผลที่ไม่อนุมัติ'), { status: 400 })
        await client.query(`INSERT INTO quotation_approval_decisions(quotation_id,decision,quotation_total,approver_limit,note,decided_by) VALUES($1,$2,$3,$4,$5,$6)`, [id, input.decision, quotation.grand_total, limit, input.note || null, req.context.user_id])
        const result = await client.query(`UPDATE quotations SET status=$2::quotation_status,approved_at=CASE WHEN $2::text='approved' THEN now() ELSE NULL END,approved_by=CASE WHEN $2::text='approved' THEN $3::uuid ELSE NULL END,version=version+1,updated_by=$3::uuid WHERE id=$1 RETURNING *`, [id, input.decision, req.context.user_id])
        await client.query(`INSERT INTO quotation_status_history(quotation_id,from_status,to_status,note,changed_by) VALUES($1,'pending_approval',$2,$3,$4)`, [id, input.decision, input.note || (input.decision === 'approved' ? 'อนุมัติเอกสาร' : null), req.context.user_id])
        await client.query(`INSERT INTO audit_logs(company_id,user_id,action,entity_type,entity_id,before_data,after_data) VALUES($1,$2,$3,'quotation',$4,$5,$6)`, [req.context.company_id, req.context.user_id, input.decision === 'approved' ? 'approve' : 'reject', id, { status: quotation.status, total: quotation.grand_total }, { status: input.decision, total: quotation.grand_total, approverLimit: limit, note: input.note || null }])
        return result.rows[0]
      })
      res.json({ data: quoteDto(updated) })
    } catch (error) { next(error) }
  })

  app.patch('/api/quotations/:id/status', requireRoles('admin', 'manager', 'sales'), requireMenuAccess('quotes'), async (req, res, next) => {
    try {
      const id = uuid.parse(req.params.id); const { status, note } = z.object({ status: z.enum(quotationStatuses), note: z.string().max(2000).optional() }).parse(req.body)
      if (['approved','rejected','pending_approval'].includes(status)) throw Object.assign(new Error('กรุณาใช้กระบวนการส่งอนุมัติและตัดสินใจอนุมัติโดยเฉพาะ'), { status: 409 })
      const updated = await db.transaction(async client => {
        const current = await client.query('SELECT * FROM quotations WHERE id=$1 AND company_id=$2 FOR UPDATE', [id, req.context.company_id])
        if (!current.rowCount) throw Object.assign(new Error('Quotation not found'), { status: 404 })
        const transitions = { draft: ['cancelled'], pending_approval: ['cancelled'], approved: ['sent','cancelled'], sent: ['expired','cancelled'], rejected: ['draft','cancelled'], expired: ['cancelled'], cancelled: [] }
        if (req.context.user_role === 'sales' && current.rows[0].created_by !== req.context.user_id) throw Object.assign(new Error('ฝ่ายขายจัดการสถานะได้เฉพาะเอกสารที่ตนเองสร้าง'), { status: 403 })
        if (current.rows[0].status !== status && !transitions[current.rows[0].status].includes(status)) throw Object.assign(new Error(`ไม่สามารถเปลี่ยนสถานะจาก ${current.rows[0].status} เป็น ${status}`), { status: 409 })
        if (current.rows[0].status === status) return current.rows[0]
        const result = await client.query(`UPDATE quotations SET status=$2::quotation_status,version=version+1,updated_by=$3,sap_sync_status=CASE WHEN $2::quotation_status='sent'::quotation_status THEN 'pending'::sync_status ELSE sap_sync_status END WHERE id=$1 RETURNING *`, [id, status, req.context.user_id])
        await client.query(`INSERT INTO quotation_status_history(quotation_id,from_status,to_status,note,changed_by) VALUES($1,$2,$3,$4,$5)`, [id, current.rows[0].status, status, note || null, req.context.user_id])
        await client.query(`INSERT INTO audit_logs(company_id,user_id,action,entity_type,entity_id,before_data,after_data) VALUES($1,$2,'change_status','quotation',$3,$4,$5)`, [req.context.company_id, req.context.user_id, id, { status: current.rows[0].status }, { status, note: note || null }])
        if (status === 'sent') await client.query(`INSERT INTO integration_outbox(company_id,aggregate_type,aggregate_id,event_type,payload) VALUES($1,'quotation',$2,'quotation.sap.create',$3)`, [req.context.company_id, id, { quotationId: id }])
        return result.rows[0]
      })
      res.json({ data: quoteDto(updated) })
    } catch (error) { next(error) }
  })

  app.get('/api/integrations/sap/status', requireMenuAccess('settings'), async (req, res, next) => {
    try {
      const result = await db.query(`SELECT status,count(*) count FROM integration_outbox WHERE company_id=$1 GROUP BY status`, [req.context.company_id])
      res.json({ enabled: sap.enabled, baseUrlConfigured: Boolean(config.SAP_B1_BASE_URL), queue: Object.fromEntries(result.rows.map(row => [row.status, Number(row.count)])), protocol: 'OData v4', serviceLayerPath: '/b1s/v2' })
    } catch (error) { next(error) }
  })

  app.post('/api/integrations/sap/test', requireRoles('admin'), requireMenuAccess('settings'), async (_req, res, next) => {
    try { res.json(await sap.testConnection()) } catch (error) { next(Object.assign(error, { status: 502 })) }
  })

  // ── Invoices (ใบแจ้งหนี้ / ใบกำกับภาษี) ─────────────────────────────────────
  const INVOICE_STATUSES = ['draft', 'issued', 'partially_paid', 'paid', 'void']

  app.get('/api/invoices', requireMenuAccess('invoices'), async (req, res, next) => {
    try {
      const limit = parseLimit(req.query.limit, 50, 500); const offset = parseOffset(req.query.offset)
      const search = String(req.query.search || '').trim()
      const status = req.query.status ? z.enum(INVOICE_STATUSES).parse(req.query.status) : ''
      const dateFrom = optionalIsoDate(req.query.dateFrom); const dateTo = optionalIsoDate(req.query.dateTo)
      const where = `i.company_id=$1 AND ($2='' OR i.invoice_number ILIKE '%'||$2||'%' OR c.name ILIKE '%'||$2||'%') AND ($3='' OR i.status::text=$3) AND ($4::date IS NULL OR i.invoice_date >= $4::date) AND ($5::date IS NULL OR i.invoice_date <= $5::date)`
      const params = [req.context.company_id, search, status, dateFrom, dateTo]
      const [result, total] = await Promise.all([
        db.query(`SELECT ${invoiceListColumns('i')},c.name customer_name FROM invoices i JOIN customers c ON c.id=i.customer_id WHERE ${where} ORDER BY i.created_at DESC LIMIT $6 OFFSET $7`, [...params, limit, offset]),
        db.query(`SELECT count(*) count FROM invoices i JOIN customers c ON c.id=i.customer_id WHERE ${where}`, params),
      ])
      res.json({ data: result.rows.map(invoiceDto), count: result.rowCount, total: Number(total.rows[0].count) })
    } catch (error) { next(error) }
  })

  app.get('/api/invoices/:id', requireMenuAccess('invoices'), async (req, res, next) => {
    try {
      const id = uuid.parse(req.params.id)
      const header = await db.query(`SELECT i.*,row_to_json(c.*) customer FROM invoices i JOIN customers c ON c.id=i.customer_id WHERE i.id=$1 AND i.company_id=$2`, [id, req.context.company_id])
      if (!header.rowCount) throw Object.assign(new Error('ไม่พบใบแจ้งหนี้'), { status: 404 })
      const lines = await db.query(`SELECT ii.*,p.name product_name,p.sap_item_code FROM invoice_items ii LEFT JOIN products p ON p.id=ii.product_id WHERE ii.invoice_id=$1 ORDER BY line_no`, [id])
      const issuer = await hydrateIssuerSnapshot(db, req.context.company_id, header.rows[0].issuer_snapshot)
      const receipts = await db.query(`SELECT * FROM receipts WHERE invoice_id=$1 AND company_id=$2 ORDER BY created_at`, [id, req.context.company_id])
      const summary = invoiceDto(header.rows[0])
      const company = await db.query('SELECT promptpay_id FROM companies WHERE id=$1', [req.context.company_id])
      const promptpayId = company.rows[0]?.promptpay_id
      const promptPay = promptpayId && summary.outstanding > 0
        ? { payload: buildPromptPayPayload(promptpayId, summary.outstanding), amount: summary.outstanding, promptpayId }
        : null
      res.json({ data: { ...header.rows[0], issuer_snapshot: issuer, customer: header.rows[0].customer_snapshot || customerDto(header.rows[0].customer), lines: lines.rows, receipts: receipts.rows.map(receiptDto), summary, promptPay } })
    } catch (error) { next(error) }
  })

  app.get('/api/invoices/:id/history', requireMenuAccess('invoices'), async (req, res, next) => {
    try {
      const id = uuid.parse(req.params.id)
      const invoice = await db.query(`SELECT i.*,c.name customer_name FROM invoices i JOIN customers c ON c.id=i.customer_id WHERE i.id=$1 AND i.company_id=$2`, [id, req.context.company_id])
      if (!invoice.rowCount) throw Object.assign(new Error('ไม่พบใบแจ้งหนี้'), { status: 404 })
      const history = await db.query(`SELECT h.id,h.from_status,h.to_status,h.note,h.changed_at,u.display_name changed_by FROM invoice_status_history h LEFT JOIN users u ON u.id=h.changed_by WHERE h.invoice_id=$1 ORDER BY h.changed_at DESC`, [id])
      const receipts = await db.query(`SELECT * FROM receipts WHERE invoice_id=$1 AND company_id=$2 ORDER BY created_at DESC`, [id, req.context.company_id])
      const audit = await db.query(`SELECT a.action,a.after_data,a.created_at,u.display_name changed_by FROM audit_logs a LEFT JOIN users u ON u.id=a.user_id WHERE a.entity_type='invoice' AND a.entity_id=$1 ORDER BY a.created_at DESC`, [id])
      res.json({ data: { invoice: invoiceDto(invoice.rows[0]), timeline: history.rows.map(row => ({ id: row.id, fromStatus: row.from_status, toStatus: row.to_status, note: row.note, changedAt: row.changed_at, changedBy: row.changed_by || 'ระบบ' })), receipts: receipts.rows.map(receiptDto), audit: audit.rows } })
    } catch (error) { next(error) }
  })

  app.post('/api/invoices/:id/events', requireRoles('admin', 'manager'), requireMenuAccess('invoices'), async (req, res, next) => {
    try {
      const id = uuid.parse(req.params.id)
      const input = z.object({ event: z.enum(['view_document', 'download_excel', 'print_or_save_pdf']) }).parse(req.body)
      const invoice = await db.query('SELECT id,status,invoice_number FROM invoices WHERE id=$1 AND company_id=$2', [id, req.context.company_id])
      if (!invoice.rowCount) throw Object.assign(new Error('ไม่พบใบแจ้งหนี้'), { status: 404 })
      await db.query(`INSERT INTO audit_logs(company_id,user_id,action,entity_type,entity_id,after_data) VALUES($1,$2,$3,'invoice',$4,$5)`, [req.context.company_id, req.context.user_id, input.event, id, { status: invoice.rows[0].status, invoiceNumber: invoice.rows[0].invoice_number }])
      res.status(201).json({ data: { recorded: true } })
    } catch (error) { next(error) }
  })

  const persistInvoiceLines = async (client, invoiceId, lines) => {
    for (const line of lines) await client.query(`INSERT INTO invoice_items(invoice_id,line_no,product_id,sku,description,quantity,unit,unit_price,discount_percent,discount_steps,gross_amount,discount_amount,product_version,price_override_reason,tax_code) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`, [invoiceId, line.lineNo, line.productId || null, line.sku || null, line.description, line.quantity, line.unit, line.unitPrice, line.discountPercent || '0', line.discountSteps || [], line.grossAmount, line.discountAmount, line.productVersion || null, line.priceOverrideReason || null, line.taxCode || null])
  }
  const resolveInvoiceCustomer = async (client, companyId, input, userId) => {
    if (input.customer.id) {
      const result = await client.query('SELECT * FROM customers WHERE id=$1 AND company_id=$2 AND active=true', [input.customer.id, companyId])
      if (!result.rowCount) throw Object.assign(new Error('ไม่พบลูกค้าที่เลือกหรือลูกค้าถูกพักการใช้งาน'), { status: 409 })
      return result.rows[0]
    }
    if (input.customer.taxId) {
      const result = await client.query('SELECT * FROM customers WHERE company_id=$1 AND tax_id=$2', [companyId, input.customer.taxId])
      if (result.rowCount && !result.rows[0].active) throw Object.assign(new Error('ไม่พบลูกค้าที่เลือกหรือลูกค้าถูกพักการใช้งาน'), { status: 409 })
      if (result.rowCount) return result.rows[0]
    }
    const no = await nextSequence(client, companyId, 'customer', 'ALL'); const code = `CUST-${String(no).padStart(4, '0')}`
    const result = await client.query(`INSERT INTO customers(company_id,customer_code,name,tax_id,phone,email,contact_name,address,payment_terms_days,created_by,updated_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$10) RETURNING *`, [companyId, code, input.customer.name, input.customer.taxId || null, input.customer.phone || null, input.customer.email || null, input.customer.contact || null, input.customer.address || null, input.customer.paymentTermsDays, userId])
    return result.rows[0]
  }

  app.post('/api/invoices', requireRoles('admin', 'manager'), requireMenuAccess('invoices'), async (req, res, next) => {
    try {
      const input = invoiceInput.parse(req.body)
      const idempotencyKey = input.idempotencyKey || (req.get('Idempotency-Key') ? uuid.parse(req.get('Idempotency-Key')) : null)
      const requestFingerprint = quotationRequestFingerprint(input)
      const created = await db.transaction(async client => {
        if (idempotencyKey) {
          await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`${req.context.company_id}:invoice:${idempotencyKey}`])
          const replay = await client.query(`SELECT i.*,c.name customer_name FROM invoices i JOIN customers c ON c.id=i.customer_id WHERE i.company_id=$1 AND i.idempotency_key=$2 FOR UPDATE`, [req.context.company_id, idempotencyKey])
          if (replay.rowCount) {
            if (replay.rows[0].idempotency_request_hash !== requestFingerprint) throw Object.assign(new Error('Idempotency-Key นี้ถูกใช้กับข้อมูลใบแจ้งหนี้อื่นแล้ว'), { status: 409, code: 'idempotency_conflict' })
            return replay.rows[0]
          }
        }
        const issuer = input.issuerCompanyId
          ? await client.query('SELECT * FROM issuer_companies WHERE id=$1 AND tenant_company_id=$2 AND active=true', [input.issuerCompanyId, req.context.company_id])
          : await client.query('SELECT * FROM issuer_companies WHERE tenant_company_id=$1 AND is_default=true AND active=true', [req.context.company_id])
        if (!issuer.rowCount) throw Object.assign(new Error('ไม่พบบริษัทผู้ออกเอกสารที่เลือก'), { status: 400 })
        let sourceQuotationId = null
        if (input.sourceQuotationId) {
          const quotation = await client.query('SELECT id,status FROM quotations WHERE id=$1 AND company_id=$2', [input.sourceQuotationId, req.context.company_id])
          if (!quotation.rowCount) throw Object.assign(new Error('ไม่พบใบเสนอราคาต้นทาง'), { status: 400, code: 'invalid_reference' })
          if (!['approved', 'sent'].includes(quotation.rows[0].status)) throw Object.assign(new Error('อ้างอิงได้เฉพาะใบเสนอราคาที่อนุมัติหรือส่งแล้ว'), { status: 409 })
          sourceQuotationId = quotation.rows[0].id
        }
        const lines = await validateQuoteProducts(client, req.context.company_id, input.lines, req.context, input.customer?.id || input.customerId || null)
        rejectUnsupportedTaxCodes(lines)
        const shipping = await resolveShippingRate(client, req.context.company_id, input.shippingRateId, input.shippingRateVersion, input.customShipping)
        const totals = calculateQuoteTotalsForApi(lines, input.taxRate, shipping.amount, { taxInclusive: input.taxInclusive })
        const customer = await resolveInvoiceCustomer(client, req.context.company_id, input, req.context.user_id)
        await assertCustomerCredit(client, req.context.company_id, customer, totals.grandTotal, req.context, input.overrideCredit)
        const date = input.invoiceDate
        const dueDate = new Date(date); dueDate.setUTCDate(dueDate.getUTCDate() + input.dueDays)
        const title = req.context.job_title || ROLE_TITLE_TH[req.context.user_role] || 'ผู้ออกเอกสาร'
        const invoice = await client.query(`INSERT INTO invoices(company_id,issuer_company_id,issuer_snapshot,customer_id,customer_snapshot,source_quotation_id,invoice_date,due_date,subtotal,discount_total,shipping_rate_id,shipping_snapshot,shipping_amount,tax_rate,tax_total,grand_total,tax_inclusive,credit_terms,delivery_terms,notes,idempotency_key,idempotency_request_hash,sales_person_name,sales_person_title,tax_date,created_by,updated_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$26,$25,$25) RETURNING *`, [req.context.company_id, issuer.rows[0].id, issuerSnapshot(issuer.rows[0]), customer.id, quotationCustomerSnapshot(customer, input.customer, req.body.customer), sourceQuotationId, date.toISOString().slice(0, 10), dueDate.toISOString().slice(0, 10), totals.subtotal, totals.discountTotal, shipping.id, shipping.snapshot, totals.shippingAmount, input.taxRate, totals.taxTotal, totals.grandTotal, input.taxInclusive, input.creditTerms, input.deliveryTerms, input.notes, idempotencyKey, requestFingerprint, req.context.display_name, title, req.context.user_id, input.taxDate || date.toISOString().slice(0, 10)])
        await persistInvoiceLines(client, invoice.rows[0].id, totals.lines)
        await client.query(`INSERT INTO invoice_status_history(invoice_id,to_status,note,changed_by) VALUES($1,'draft','สร้างใบแจ้งหนี้ฉบับร่าง',$2)`, [invoice.rows[0].id, req.context.user_id])
        await client.query(`INSERT INTO audit_logs(company_id,user_id,action,entity_type,entity_id,after_data) VALUES($1,$2,'create','invoice',$3,$4)`, [req.context.company_id, req.context.user_id, invoice.rows[0].id, { ...invoice.rows[0], lines: totals.lines }])
        return { ...invoice.rows[0], customer_name: customer.name }
      })
      res.status(201).json({ data: invoiceDto(created) })
    } catch (error) { next(error) }
  })

  app.patch('/api/invoices/:id', requireRoles('admin', 'manager'), requireMenuAccess('invoices'), async (req, res, next) => {
    try {
      const id = uuid.parse(req.params.id); const input = invoiceUpdateInput.parse(req.body)
      const updated = await db.transaction(async client => {
        const currentResult = await client.query('SELECT * FROM invoices WHERE id=$1 AND company_id=$2 FOR UPDATE', [id, req.context.company_id])
        if (!currentResult.rowCount) throw Object.assign(new Error('ไม่พบใบแจ้งหนี้'), { status: 404 })
        const current = currentResult.rows[0]
        if (current.status !== 'draft') throw Object.assign(new Error('แก้ไขได้เฉพาะใบแจ้งหนี้ฉบับร่าง'), { status: 409 })
        if (Number(current.version) !== input.version) throw Object.assign(new Error('เอกสารถูกแก้ไขโดยผู้ใช้อื่น กรุณาโหลดฉบับล่าสุด'), { status: 409 })
        const issuer = await client.query('SELECT * FROM issuer_companies WHERE id=$1 AND tenant_company_id=$2 AND active=true', [input.issuerCompanyId, req.context.company_id])
        if (!issuer.rowCount) throw Object.assign(new Error('ไม่พบบริษัทผู้ออกเอกสาร'), { status: 400 })
        let sourceQuotationId = current.source_quotation_id
        if (input.sourceQuotationId !== undefined) {
          if (input.sourceQuotationId === null) sourceQuotationId = null
          else {
            const quotation = await client.query('SELECT id,status FROM quotations WHERE id=$1 AND company_id=$2', [input.sourceQuotationId, req.context.company_id])
            if (!quotation.rowCount) throw Object.assign(new Error('ไม่พบใบเสนอราคาต้นทาง'), { status: 400, code: 'invalid_reference' })
            sourceQuotationId = quotation.rows[0].id
          }
        }
        const lines = await validateQuoteProducts(client, req.context.company_id, input.lines, req.context, input.customer?.id || input.customerId || null)
        rejectUnsupportedTaxCodes(lines)
        const customerResult = await client.query('SELECT * FROM customers WHERE id=$1 AND company_id=$2 AND active=true', [input.customer.id, req.context.company_id])
        if (!customerResult.rowCount) throw Object.assign(new Error('ไม่พบลูกค้าที่เลือกหรือลูกค้าถูกพักการใช้งาน'), { status: 409 })
        const customer = customerResult.rows[0]
        const shipping = await resolveShippingRate(client, req.context.company_id, input.shippingRateId, input.shippingRateVersion, input.customShipping, current)
        const totals = calculateQuoteTotalsForApi(lines, input.taxRate, shipping.amount, { taxInclusive: input.taxInclusive })
        const date = input.invoiceDate
        const dueDate = new Date(date); dueDate.setUTCDate(dueDate.getUTCDate() + input.dueDays)
        const result = await client.query(`UPDATE invoices SET issuer_company_id=$2,issuer_snapshot=$3,customer_id=$4,customer_snapshot=$5,source_quotation_id=$6,invoice_date=$7,due_date=$8,subtotal=$9,discount_total=$10,shipping_rate_id=$11,shipping_snapshot=$12,shipping_amount=$13,tax_rate=$14,tax_total=$15,grand_total=$16,tax_inclusive=$17,credit_terms=$18,delivery_terms=$19,notes=$20,version=version+1,updated_by=$21,updated_at=now() WHERE id=$1 AND version=$22 RETURNING *`, [id, issuer.rows[0].id, issuerSnapshot(issuer.rows[0]), customer.id, quotationCustomerSnapshot(customer, input.customer, req.body.customer), sourceQuotationId, date.toISOString().slice(0, 10), dueDate.toISOString().slice(0, 10), totals.subtotal, totals.discountTotal, shipping.id, shipping.snapshot, totals.shippingAmount, input.taxRate, totals.taxTotal, totals.grandTotal, input.taxInclusive, input.creditTerms, input.deliveryTerms, input.notes, req.context.user_id, input.version])
        if (!result.rowCount) throw Object.assign(new Error('เอกสารถูกแก้ไขโดยผู้ใช้อื่น กรุณาโหลดฉบับล่าสุด'), { status: 409 })
        await client.query('DELETE FROM invoice_items WHERE invoice_id=$1', [id])
        await persistInvoiceLines(client, id, totals.lines)
        await client.query(`INSERT INTO audit_logs(company_id,user_id,action,entity_type,entity_id,before_data,after_data) VALUES($1,$2,'update','invoice',$3,$4,$5)`, [req.context.company_id, req.context.user_id, id, { version: current.version, total: current.grand_total }, { version: result.rows[0].version, total: result.rows[0].grand_total }])
        return result.rows[0]
      })
      res.json({ data: invoiceDto(updated) })
    } catch (error) { next(error) }
  })

  app.post('/api/invoices/:id/issue', requireRoles('admin', 'manager'), requireMenuAccess('invoices'), async (req, res, next) => {
    try {
      const id = uuid.parse(req.params.id)
      const updated = await db.transaction(async client => {
        const current = await client.query('SELECT * FROM invoices WHERE id=$1 AND company_id=$2 FOR UPDATE', [id, req.context.company_id])
        if (!current.rowCount) throw Object.assign(new Error('ไม่พบใบแจ้งหนี้'), { status: 404 })
        const invoice = current.rows[0]
        if (invoice.status !== 'draft') throw Object.assign(new Error('ออกเลขที่ได้เฉพาะใบแจ้งหนี้ฉบับร่าง'), { status: 409 })
        const items = await client.query('SELECT count(*) count FROM invoice_items WHERE invoice_id=$1', [id])
        if (!Number(items.rows[0].count)) throw Object.assign(new Error('ใบแจ้งหนี้ต้องมีรายการสินค้าอย่างน้อย 1 รายการ'), { status: 400 })
        const issued = await client.query('SELECT * FROM issue_invoice_number($1,$2,$3::date)', [req.context.company_id, invoice.issuer_company_id, invoice.invoice_date])
        const number = issued.rows[0].document_number
        const result = await client.query(`UPDATE invoices SET invoice_number=$2,status='issued',issued_at=now(),issued_by=$3,version=version+1,updated_by=$3 WHERE id=$1 RETURNING *`, [id, number, req.context.user_id])
        await client.query(`INSERT INTO invoice_status_history(invoice_id,from_status,to_status,note,changed_by) VALUES($1,'draft','issued',$2,$3)`, [id, `ออกใบกำกับภาษีเลขที่ ${number}`, req.context.user_id])
        await client.query(`INSERT INTO audit_logs(company_id,user_id,action,entity_type,entity_id,before_data,after_data) VALUES($1,$2,'issue','invoice',$3,$4,$5)`, [req.context.company_id, req.context.user_id, id, { status: 'draft' }, { status: 'issued', invoiceNumber: number }])
        return result.rows[0]
      })
      res.json({ data: invoiceDto(updated) })
    } catch (error) { next(error) }
  })

  app.post('/api/invoices/:id/void', requireRoles('admin', 'manager'), requireMenuAccess('invoices'), async (req, res, next) => {
    try {
      const id = uuid.parse(req.params.id)
      const { reason } = z.object({ reason: z.string().trim().min(1).max(500) }).parse(req.body)
      const updated = await db.transaction(async client => {
        const current = await client.query('SELECT * FROM invoices WHERE id=$1 AND company_id=$2 FOR UPDATE', [id, req.context.company_id])
        if (!current.rowCount) throw Object.assign(new Error('ไม่พบใบแจ้งหนี้'), { status: 404 })
        const invoice = current.rows[0]
        if (invoice.status === 'void') return invoice
        if (new Decimal(String(invoice.paid_amount)).gt(0)) throw Object.assign(new Error('ยกเลิกไม่ได้ เนื่องจากมีการรับชำระแล้ว กรุณายกเลิกใบเสร็จรับเงินก่อน'), { status: 409 })
        const result = await client.query(`UPDATE invoices SET status='void',voided_at=now(),voided_by=$2,void_reason=$3,version=version+1,updated_by=$2 WHERE id=$1 RETURNING *`, [id, req.context.user_id, reason])
        await client.query(`INSERT INTO invoice_status_history(invoice_id,from_status,to_status,note,changed_by) VALUES($1,$2,'void',$3,$4)`, [id, invoice.status, reason, req.context.user_id])
        await client.query(`INSERT INTO audit_logs(company_id,user_id,action,entity_type,entity_id,before_data,after_data) VALUES($1,$2,'void','invoice',$3,$4,$5)`, [req.context.company_id, req.context.user_id, id, { status: invoice.status }, { status: 'void', reason }])
        return result.rows[0]
      })
      res.json({ data: invoiceDto(updated) })
    } catch (error) { next(error) }
  })

  // ── Receipts (ใบเสร็จรับเงิน) ───────────────────────────────────────────────
  const RECEIPT_STATUSES = ['issued', 'void']

  app.get('/api/receipts', requireMenuAccess('receipts'), async (req, res, next) => {
    try {
      const limit = parseLimit(req.query.limit, 50, 500); const offset = parseOffset(req.query.offset)
      const search = String(req.query.search || '').trim()
      const status = req.query.status ? z.enum(RECEIPT_STATUSES).parse(req.query.status) : ''
      const dateFrom = optionalIsoDate(req.query.dateFrom); const dateTo = optionalIsoDate(req.query.dateTo)
      const where = `r.company_id=$1 AND ($2='' OR r.receipt_number ILIKE '%'||$2||'%' OR c.name ILIKE '%'||$2||'%' OR r.invoice_snapshot->>'invoiceNumber' ILIKE '%'||$2||'%') AND ($3='' OR r.status::text=$3) AND ($4::date IS NULL OR r.receipt_date >= $4::date) AND ($5::date IS NULL OR r.receipt_date <= $5::date)`
      const params = [req.context.company_id, search, status, dateFrom, dateTo]
      const [result, total] = await Promise.all([
        db.query(`SELECT r.*,c.name customer_name,r.issuer_snapshot->>'legalName' issuer_company_name FROM receipts r JOIN customers c ON c.id=r.customer_id WHERE ${where} ORDER BY r.created_at DESC LIMIT $6 OFFSET $7`, [...params, limit, offset]),
        db.query(`SELECT count(*) count FROM receipts r JOIN customers c ON c.id=r.customer_id WHERE ${where}`, params),
      ])
      res.json({ data: result.rows.map(receiptDto), count: result.rowCount, total: Number(total.rows[0].count) })
    } catch (error) { next(error) }
  })

  app.get('/api/receipts/:id', requireMenuAccess('receipts'), async (req, res, next) => {
    try {
      const id = uuid.parse(req.params.id)
      const header = await db.query(`SELECT r.*,row_to_json(c.*) customer FROM receipts r JOIN customers c ON c.id=r.customer_id WHERE r.id=$1 AND r.company_id=$2`, [id, req.context.company_id])
      if (!header.rowCount) throw Object.assign(new Error('ไม่พบใบเสร็จรับเงิน'), { status: 404 })
      const issuer = await hydrateIssuerSnapshot(db, req.context.company_id, header.rows[0].issuer_snapshot)
      res.json({ data: { ...header.rows[0], issuer_snapshot: issuer, customer: header.rows[0].customer_snapshot || customerDto(header.rows[0].customer), summary: receiptDto(header.rows[0]) } })
    } catch (error) { next(error) }
  })

  app.get('/api/receipts/:id/history', requireMenuAccess('receipts'), async (req, res, next) => {
    try {
      const id = uuid.parse(req.params.id)
      const receipt = await db.query('SELECT id FROM receipts WHERE id=$1 AND company_id=$2', [id, req.context.company_id])
      if (!receipt.rowCount) throw Object.assign(new Error('ไม่พบใบเสร็จรับเงิน'), { status: 404 })
      const history = await db.query(`SELECT h.id,h.from_status,h.to_status,h.note,h.changed_at,u.display_name changed_by FROM receipt_status_history h LEFT JOIN users u ON u.id=h.changed_by WHERE h.receipt_id=$1 ORDER BY h.changed_at DESC`, [id])
      const audit = await db.query(`SELECT a.action,a.after_data,a.created_at,u.display_name changed_by FROM audit_logs a LEFT JOIN users u ON u.id=a.user_id WHERE a.entity_type='receipt' AND a.entity_id=$1 ORDER BY a.created_at DESC`, [id])
      res.json({ data: { timeline: history.rows.map(row => ({ id: row.id, fromStatus: row.from_status, toStatus: row.to_status, note: row.note, changedAt: row.changed_at, changedBy: row.changed_by || 'ระบบ' })), audit: audit.rows } })
    } catch (error) { next(error) }
  })

  app.post('/api/receipts/:id/events', requireRoles('admin', 'manager'), requireMenuAccess('receipts'), async (req, res, next) => {
    try {
      const id = uuid.parse(req.params.id)
      const input = z.object({ event: z.enum(['view_document', 'download_excel', 'print_or_save_pdf']) }).parse(req.body)
      const receipt = await db.query('SELECT id,status,receipt_number FROM receipts WHERE id=$1 AND company_id=$2', [id, req.context.company_id])
      if (!receipt.rowCount) throw Object.assign(new Error('ไม่พบใบเสร็จรับเงิน'), { status: 404 })
      await db.query(`INSERT INTO audit_logs(company_id,user_id,action,entity_type,entity_id,after_data) VALUES($1,$2,$3,'receipt',$4,$5)`, [req.context.company_id, req.context.user_id, input.event, id, { status: receipt.rows[0].status, receiptNumber: receipt.rows[0].receipt_number }])
      res.status(201).json({ data: { recorded: true } })
    } catch (error) { next(error) }
  })

  app.post('/api/receipts', requireRoles('admin', 'manager'), requireMenuAccess('receipts'), async (req, res, next) => {
    try {
      const input = receiptInput.parse(req.body)
      const idempotencyKey = input.idempotencyKey || (req.get('Idempotency-Key') ? uuid.parse(req.get('Idempotency-Key')) : null)
      const requestFingerprint = quotationRequestFingerprint(input)
      const created = await db.transaction(async client => {
        if (idempotencyKey) {
          await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`${req.context.company_id}:receipt:${idempotencyKey}`])
          const replay = await client.query(`SELECT r.*,c.name customer_name FROM receipts r JOIN customers c ON c.id=r.customer_id WHERE r.company_id=$1 AND r.idempotency_key=$2 FOR UPDATE`, [req.context.company_id, idempotencyKey])
          if (replay.rowCount) {
            if (replay.rows[0].idempotency_request_hash !== requestFingerprint) throw Object.assign(new Error('Idempotency-Key นี้ถูกใช้กับข้อมูลใบเสร็จอื่นแล้ว'), { status: 409, code: 'idempotency_conflict' })
            return replay.rows[0]
          }
        }
        const invoiceResult = await client.query('SELECT * FROM invoices WHERE id=$1 AND company_id=$2 FOR UPDATE', [input.invoiceId, req.context.company_id])
        if (!invoiceResult.rowCount) throw Object.assign(new Error('ไม่พบใบแจ้งหนี้'), { status: 400, code: 'invalid_reference' })
        const invoice = invoiceResult.rows[0]
        if (!['issued', 'partially_paid'].includes(invoice.status)) throw Object.assign(new Error('รับชำระได้เฉพาะใบแจ้งหนี้ที่ออกเลขที่แล้วและยังชำระไม่ครบ'), { status: 409 })
        const owed = new Decimal(String(invoice.grand_total)).plus(String(invoice.debit_note_total || 0)).minus(String(invoice.credit_note_total || 0))
        const outstanding = owed.minus(String(invoice.paid_amount))
        const applied = new Decimal(input.appliedAmount)
        if (applied.gt(outstanding)) throw Object.assign(new Error(`ยอดรับชำระเกินยอดคงค้าง (คงค้าง ${outstanding.toFixed(2)} บาท)`), { status: 400, code: 'overpayment' })
        const wht = new Decimal(input.withholdingTaxAmount)
        if (wht.gt(applied)) throw Object.assign(new Error('ภาษีหัก ณ ที่จ่ายต้องไม่มากกว่ายอดที่รับชำระ'), { status: 400 })
        const net = applied.minus(wht)
        const whtRate = applied.gt(0) ? wht.div(applied).mul(100).toDecimalPlaces(4) : new Decimal(0)
        const invoiceSnapshot = { invoiceNumber: invoice.invoice_number, invoiceDate: invoice.invoice_date, grandTotal: Number(invoice.grand_total), subtotal: Number(invoice.subtotal), discountTotal: Number(invoice.discount_total), shippingAmount: Number(invoice.shipping_amount), taxRate: Number(invoice.tax_rate), taxTotal: Number(invoice.tax_total), taxInclusive: Boolean(invoice.tax_inclusive) }
        const issued = await client.query('SELECT * FROM issue_receipt_number($1,$2,$3::date)', [req.context.company_id, invoice.issuer_company_id, input.receiptDate.toISOString().slice(0, 10)])
        const number = issued.rows[0].document_number
        const title = req.context.job_title || ROLE_TITLE_TH[req.context.user_role] || 'ผู้รับเงิน'
        const receipt = await client.query(`INSERT INTO receipts(company_id,receipt_number,issuer_company_id,issuer_snapshot,customer_id,customer_snapshot,invoice_id,invoice_snapshot,receipt_date,payment_method,payment_reference,applied_amount,withholding_tax_rate,withholding_tax_amount,net_amount,note,idempotency_key,idempotency_request_hash,sales_person_name,sales_person_title,created_by,updated_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$21) RETURNING *`, [req.context.company_id, number, invoice.issuer_company_id, invoice.issuer_snapshot, invoice.customer_id, invoice.customer_snapshot, invoice.id, invoiceSnapshot, input.receiptDate.toISOString().slice(0, 10), input.paymentMethod, input.paymentReference || null, applied.toFixed(2), whtRate.toFixed(4), wht.toFixed(2), net.toFixed(2), input.note || null, idempotencyKey, requestFingerprint, req.context.display_name, title, req.context.user_id])
        const newPaid = new Decimal(String(invoice.paid_amount)).plus(applied)
        const newStatus = newPaid.gte(owed) ? 'paid' : 'partially_paid'
        await client.query(`UPDATE invoices SET paid_amount=$2,status=$3::invoice_status,version=version+1,updated_by=$4 WHERE id=$1`, [invoice.id, newPaid.toFixed(2), newStatus, req.context.user_id])
        await client.query(`INSERT INTO invoice_status_history(invoice_id,from_status,to_status,note,changed_by) VALUES($1,$2,$3,$4,$5)`, [invoice.id, invoice.status, newStatus, `รับชำระ ${applied.toFixed(2)} บาท (ใบเสร็จ ${number})`, req.context.user_id])
        await client.query(`INSERT INTO receipt_status_history(receipt_id,to_status,note,changed_by) VALUES($1,'issued',$2,$3)`, [receipt.rows[0].id, `ออกใบเสร็จรับเงินเลขที่ ${number}`, req.context.user_id])
        await client.query(`INSERT INTO audit_logs(company_id,user_id,action,entity_type,entity_id,after_data) VALUES($1,$2,'create','receipt',$3,$4)`, [req.context.company_id, req.context.user_id, receipt.rows[0].id, { receiptNumber: number, invoiceId: invoice.id, applied: applied.toFixed(2), withholding: wht.toFixed(2), net: net.toFixed(2), invoiceStatus: newStatus }])
        return { ...receipt.rows[0], customer_name: invoice.customer_snapshot?.name }
      })
      res.status(201).json({ data: receiptDto(created) })
    } catch (error) { next(error) }
  })

  app.post('/api/receipts/:id/void', requireRoles('admin', 'manager'), requireMenuAccess('receipts'), async (req, res, next) => {
    try {
      const id = uuid.parse(req.params.id)
      const { reason } = z.object({ reason: z.string().trim().min(1).max(500) }).parse(req.body)
      const updated = await db.transaction(async client => {
        const current = await client.query('SELECT * FROM receipts WHERE id=$1 AND company_id=$2 FOR UPDATE', [id, req.context.company_id])
        if (!current.rowCount) throw Object.assign(new Error('ไม่พบใบเสร็จรับเงิน'), { status: 404 })
        const receipt = current.rows[0]
        if (receipt.status === 'void') return receipt
        const invoiceResult = await client.query('SELECT * FROM invoices WHERE id=$1 AND company_id=$2 FOR UPDATE', [receipt.invoice_id, req.context.company_id])
        if (invoiceResult.rowCount) {
          const invoice = invoiceResult.rows[0]
          const owed = new Decimal(String(invoice.grand_total)).plus(String(invoice.debit_note_total || 0)).minus(String(invoice.credit_note_total || 0))
          const newPaid = Decimal.max(0, new Decimal(String(invoice.paid_amount)).minus(String(receipt.applied_amount)))
          const newStatus = newPaid.lte(0) ? 'issued' : newPaid.gte(owed) ? 'paid' : 'partially_paid'
          await client.query(`UPDATE invoices SET paid_amount=$2,status=$3::invoice_status,version=version+1,updated_by=$4 WHERE id=$1`, [invoice.id, newPaid.toFixed(2), newStatus, req.context.user_id])
          await client.query(`INSERT INTO invoice_status_history(invoice_id,from_status,to_status,note,changed_by) VALUES($1,$2,$3,$4,$5)`, [invoice.id, invoice.status, newStatus, `ยกเลิกใบเสร็จ ${receipt.receipt_number} (คืนยอด ${new Decimal(String(receipt.applied_amount)).toFixed(2)} บาท)`, req.context.user_id])
        }
        const result = await client.query(`UPDATE receipts SET status='void',voided_at=now(),voided_by=$2,void_reason=$3,version=version+1,updated_by=$2 WHERE id=$1 RETURNING *`, [id, req.context.user_id, reason])
        await client.query(`INSERT INTO receipt_status_history(receipt_id,from_status,to_status,note,changed_by) VALUES($1,'issued','void',$2,$3)`, [id, reason, req.context.user_id])
        await client.query(`INSERT INTO audit_logs(company_id,user_id,action,entity_type,entity_id,before_data,after_data) VALUES($1,$2,'void','receipt',$3,$4,$5)`, [req.context.company_id, req.context.user_id, id, { status: 'issued' }, { status: 'void', reason }])
        return result.rows[0]
      })
      res.json({ data: receiptDto(updated) })
    } catch (error) { next(error) }
  })

  // ── Credit / Debit notes (ใบลดหนี้ / ใบเพิ่มหนี้) ───────────────────────────
  const NOTE_STATUSES = ['issued', 'void']

  app.get('/api/notes', requireMenuAccess('invoices'), async (req, res, next) => {
    try {
      const limit = parseLimit(req.query.limit, 50, 500); const offset = parseOffset(req.query.offset)
      const search = String(req.query.search || '').trim()
      const status = req.query.status ? z.enum(NOTE_STATUSES).parse(req.query.status) : ''
      const type = req.query.type ? z.enum(['credit', 'debit']).parse(req.query.type) : ''
      const invoiceId = req.query.invoiceId ? uuid.parse(req.query.invoiceId) : null
      const where = `n.company_id=$1 AND ($2='' OR n.note_number ILIKE '%'||$2||'%' OR c.name ILIKE '%'||$2||'%' OR n.invoice_snapshot->>'invoiceNumber' ILIKE '%'||$2||'%') AND ($3='' OR n.status::text=$3) AND ($4='' OR n.note_type=$4) AND ($5::uuid IS NULL OR n.invoice_id=$5)`
      const params = [req.context.company_id, search, status, type, invoiceId]
      const [result, total] = await Promise.all([
        db.query(`SELECT n.*,c.name customer_name,n.issuer_snapshot->>'legalName' issuer_company_name FROM credit_debit_notes n JOIN customers c ON c.id=n.customer_id WHERE ${where} ORDER BY n.created_at DESC LIMIT $6 OFFSET $7`, [...params, limit, offset]),
        db.query(`SELECT count(*) count FROM credit_debit_notes n JOIN customers c ON c.id=n.customer_id WHERE ${where}`, params),
      ])
      res.json({ data: result.rows.map(noteDto), count: result.rowCount, total: Number(total.rows[0].count) })
    } catch (error) { next(error) }
  })

  app.get('/api/notes/:id', requireMenuAccess('invoices'), async (req, res, next) => {
    try {
      const id = uuid.parse(req.params.id)
      const header = await db.query(`SELECT n.*,row_to_json(c.*) customer FROM credit_debit_notes n JOIN customers c ON c.id=n.customer_id WHERE n.id=$1 AND n.company_id=$2`, [id, req.context.company_id])
      if (!header.rowCount) throw Object.assign(new Error('ไม่พบใบลดหนี้/ใบเพิ่มหนี้'), { status: 404 })
      const lines = await db.query(`SELECT ni.*,p.name product_name FROM note_items ni LEFT JOIN products p ON p.id=ni.product_id WHERE ni.note_id=$1 ORDER BY line_no`, [id])
      const issuer = await hydrateIssuerSnapshot(db, req.context.company_id, header.rows[0].issuer_snapshot)
      res.json({ data: { ...header.rows[0], issuer_snapshot: issuer, customer: header.rows[0].customer_snapshot || customerDto(header.rows[0].customer), lines: lines.rows, summary: noteDto(header.rows[0]) } })
    } catch (error) { next(error) }
  })

  app.get('/api/notes/:id/history', requireMenuAccess('invoices'), async (req, res, next) => {
    try {
      const id = uuid.parse(req.params.id)
      const note = await db.query('SELECT id FROM credit_debit_notes WHERE id=$1 AND company_id=$2', [id, req.context.company_id])
      if (!note.rowCount) throw Object.assign(new Error('ไม่พบเอกสาร'), { status: 404 })
      const history = await db.query(`SELECT h.id,h.from_status,h.to_status,h.note,h.changed_at,u.display_name changed_by FROM note_status_history h LEFT JOIN users u ON u.id=h.changed_by WHERE h.note_id=$1 ORDER BY h.changed_at DESC`, [id])
      const audit = await db.query(`SELECT a.action,a.after_data,a.created_at,u.display_name changed_by FROM audit_logs a LEFT JOIN users u ON u.id=a.user_id WHERE a.entity_type='credit_debit_note' AND a.entity_id=$1 ORDER BY a.created_at DESC`, [id])
      res.json({ data: { timeline: history.rows.map(row => ({ id: row.id, fromStatus: row.from_status, toStatus: row.to_status, note: row.note, changedAt: row.changed_at, changedBy: row.changed_by || 'ระบบ' })), audit: audit.rows } })
    } catch (error) { next(error) }
  })

  app.post('/api/notes/:id/events', requireRoles('admin', 'manager'), requireMenuAccess('invoices'), async (req, res, next) => {
    try {
      const id = uuid.parse(req.params.id)
      const input = z.object({ event: z.enum(['view_document', 'download_excel', 'print_or_save_pdf']) }).parse(req.body)
      const note = await db.query('SELECT id,status,note_number FROM credit_debit_notes WHERE id=$1 AND company_id=$2', [id, req.context.company_id])
      if (!note.rowCount) throw Object.assign(new Error('ไม่พบเอกสาร'), { status: 404 })
      await db.query(`INSERT INTO audit_logs(company_id,user_id,action,entity_type,entity_id,after_data) VALUES($1,$2,$3,'credit_debit_note',$4,$5)`, [req.context.company_id, req.context.user_id, input.event, id, { status: note.rows[0].status, noteNumber: note.rows[0].note_number }])
      res.status(201).json({ data: { recorded: true } })
    } catch (error) { next(error) }
  })

  app.post('/api/notes', requireRoles('admin', 'manager'), requireMenuAccess('invoices'), async (req, res, next) => {
    try {
      const input = noteInput.parse(req.body)
      const idempotencyKey = input.idempotencyKey || (req.get('Idempotency-Key') ? uuid.parse(req.get('Idempotency-Key')) : null)
      const requestFingerprint = quotationRequestFingerprint(input)
      const created = await db.transaction(async client => {
        if (idempotencyKey) {
          await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`${req.context.company_id}:note:${idempotencyKey}`])
          const replay = await client.query(`SELECT n.*,c.name customer_name FROM credit_debit_notes n JOIN customers c ON c.id=n.customer_id WHERE n.company_id=$1 AND n.idempotency_key=$2 FOR UPDATE`, [req.context.company_id, idempotencyKey])
          if (replay.rowCount) {
            if (replay.rows[0].idempotency_request_hash !== requestFingerprint) throw Object.assign(new Error('Idempotency-Key นี้ถูกใช้กับเอกสารอื่นแล้ว'), { status: 409, code: 'idempotency_conflict' })
            return replay.rows[0]
          }
        }
        const invoiceResult = await client.query('SELECT * FROM invoices WHERE id=$1 AND company_id=$2 FOR UPDATE', [input.invoiceId, req.context.company_id])
        if (!invoiceResult.rowCount) throw Object.assign(new Error('ไม่พบใบแจ้งหนี้อ้างอิง'), { status: 400, code: 'invalid_reference' })
        const invoice = invoiceResult.rows[0]
        if (!['issued', 'partially_paid', 'paid'].includes(invoice.status)) throw Object.assign(new Error('ออกใบลดหนี้/เพิ่มหนี้ได้เฉพาะใบกำกับภาษีที่ออกเลขที่แล้ว'), { status: 409 })
        const lines = await validateQuoteProducts(client, req.context.company_id, input.lines, req.context, input.customer?.id || input.customerId || null)
        rejectUnsupportedTaxCodes(lines)
        const totals = calculateQuoteTotalsForApi(lines, input.taxRate, 0, { taxInclusive: input.taxInclusive })
        const grand = new Decimal(totals.grandTotal)
        const curCredit = new Decimal(String(invoice.credit_note_total || 0))
        const curDebit = new Decimal(String(invoice.debit_note_total || 0))
        const newCredit = input.noteType === 'credit' ? curCredit.plus(grand) : curCredit
        const newDebit = input.noteType === 'debit' ? curDebit.plus(grand) : curDebit
        if (input.noteType === 'credit' && newCredit.gt(new Decimal(String(invoice.grand_total)).plus(newDebit))) {
          throw Object.assign(new Error('ยอดใบลดหนี้รวมเกินมูลค่าตามใบกำกับภาษี'), { status: 400, code: 'credit_exceeds_invoice' })
        }
        const invoiceSnapshot = { invoiceNumber: invoice.invoice_number, invoiceDate: invoice.invoice_date, grandTotal: Number(invoice.grand_total), taxRate: Number(invoice.tax_rate), taxInclusive: Boolean(invoice.tax_inclusive) }
        const issueFn = input.noteType === 'credit' ? 'issue_credit_note_number' : 'issue_debit_note_number'
        const issued = await client.query(`SELECT * FROM ${issueFn}($1,$2,$3::date)`, [req.context.company_id, invoice.issuer_company_id, input.noteDate.toISOString().slice(0, 10)])
        const number = issued.rows[0].document_number
        const title = req.context.job_title || ROLE_TITLE_TH[req.context.user_role] || 'ผู้ออกเอกสาร'
        const note = await client.query(`INSERT INTO credit_debit_notes(company_id,note_number,note_type,issuer_company_id,issuer_snapshot,customer_id,customer_snapshot,invoice_id,invoice_snapshot,note_date,reason,subtotal,discount_total,shipping_amount,tax_rate,tax_total,grand_total,tax_inclusive,idempotency_key,idempotency_request_hash,sales_person_name,sales_person_title,created_by,updated_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$23) RETURNING *`, [req.context.company_id, number, input.noteType, invoice.issuer_company_id, invoice.issuer_snapshot, invoice.customer_id, invoice.customer_snapshot, invoice.id, invoiceSnapshot, input.noteDate.toISOString().slice(0, 10), input.reason, totals.subtotal, totals.discountTotal, totals.shippingAmount, input.taxRate, totals.taxTotal, totals.grandTotal, input.taxInclusive, idempotencyKey, requestFingerprint, req.context.display_name, title, req.context.user_id])
        for (const line of totals.lines) await client.query(`INSERT INTO note_items(note_id,line_no,product_id,sku,description,quantity,unit,unit_price,discount_percent,discount_steps,gross_amount,discount_amount,product_version,price_override_reason,tax_code) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`, [note.rows[0].id, line.lineNo, line.productId || null, line.sku || null, line.description, line.quantity, line.unit, line.unitPrice, line.discountPercent || '0', line.discountSteps || [], line.grossAmount, line.discountAmount, line.productVersion || null, line.priceOverrideReason || null, line.taxCode || null])
        const owed = new Decimal(String(invoice.grand_total)).plus(newDebit).minus(newCredit)
        const paid = new Decimal(String(invoice.paid_amount))
        const newStatus = paid.gte(owed) ? 'paid' : paid.gt(0) ? 'partially_paid' : 'issued'
        await client.query(`UPDATE invoices SET credit_note_total=$2,debit_note_total=$3,status=$4::invoice_status,version=version+1,updated_by=$5 WHERE id=$1`, [invoice.id, newCredit.toFixed(2), newDebit.toFixed(2), newStatus, req.context.user_id])
        await client.query(`INSERT INTO note_status_history(note_id,to_status,note,changed_by) VALUES($1,'issued',$2,$3)`, [note.rows[0].id, `ออก${input.noteType === 'credit' ? 'ใบลดหนี้' : 'ใบเพิ่มหนี้'}เลขที่ ${number}`, req.context.user_id])
        await client.query(`INSERT INTO audit_logs(company_id,user_id,action,entity_type,entity_id,after_data) VALUES($1,$2,'create','credit_debit_note',$3,$4)`, [req.context.company_id, req.context.user_id, note.rows[0].id, { noteNumber: number, noteType: input.noteType, invoiceId: invoice.id, grandTotal: totals.grandTotal, invoiceStatus: newStatus }])
        return { ...note.rows[0], customer_name: invoice.customer_snapshot?.name }
      })
      res.status(201).json({ data: noteDto(created) })
    } catch (error) { next(error) }
  })

  app.post('/api/notes/:id/void', requireRoles('admin', 'manager'), requireMenuAccess('invoices'), async (req, res, next) => {
    try {
      const id = uuid.parse(req.params.id)
      const { reason } = z.object({ reason: z.string().trim().min(1).max(500) }).parse(req.body)
      const updated = await db.transaction(async client => {
        const current = await client.query('SELECT * FROM credit_debit_notes WHERE id=$1 AND company_id=$2 FOR UPDATE', [id, req.context.company_id])
        if (!current.rowCount) throw Object.assign(new Error('ไม่พบเอกสาร'), { status: 404 })
        const note = current.rows[0]
        if (note.status === 'void') return note
        const invoiceResult = await client.query('SELECT * FROM invoices WHERE id=$1 AND company_id=$2 FOR UPDATE', [note.invoice_id, req.context.company_id])
        if (invoiceResult.rowCount) {
          const invoice = invoiceResult.rows[0]
          const grand = new Decimal(String(note.grand_total))
          const newCredit = note.note_type === 'credit' ? Decimal.max(0, new Decimal(String(invoice.credit_note_total || 0)).minus(grand)) : new Decimal(String(invoice.credit_note_total || 0))
          const newDebit = note.note_type === 'debit' ? Decimal.max(0, new Decimal(String(invoice.debit_note_total || 0)).minus(grand)) : new Decimal(String(invoice.debit_note_total || 0))
          const owed = new Decimal(String(invoice.grand_total)).plus(newDebit).minus(newCredit)
          const paid = new Decimal(String(invoice.paid_amount))
          const newStatus = paid.gte(owed) ? 'paid' : paid.gt(0) ? 'partially_paid' : 'issued'
          await client.query(`UPDATE invoices SET credit_note_total=$2,debit_note_total=$3,status=$4::invoice_status,version=version+1,updated_by=$5 WHERE id=$1`, [invoice.id, newCredit.toFixed(2), newDebit.toFixed(2), newStatus, req.context.user_id])
        }
        const result = await client.query(`UPDATE credit_debit_notes SET status='void',voided_at=now(),voided_by=$2,void_reason=$3,version=version+1,updated_by=$2 WHERE id=$1 RETURNING *`, [id, req.context.user_id, reason])
        await client.query(`INSERT INTO note_status_history(note_id,from_status,to_status,note,changed_by) VALUES($1,'issued','void',$2,$3)`, [id, reason, req.context.user_id])
        await client.query(`INSERT INTO audit_logs(company_id,user_id,action,entity_type,entity_id,before_data,after_data) VALUES($1,$2,'void','credit_debit_note',$3,$4,$5)`, [req.context.company_id, req.context.user_id, id, { status: 'issued' }, { status: 'void', reason }])
        return result.rows[0]
      })
      res.json({ data: noteDto(updated) })
    } catch (error) { next(error) }
  })

  // ── Reports (รายงานภาษีขาย / ภ.พ.30, ลูกหนี้คงค้าง, สรุปการเงิน) ────────────
  const reportRange = query => {
    const dateFrom = optionalIsoDate(query.dateFrom)
    const dateTo = optionalIsoDate(query.dateTo)
    return { dateFrom, dateTo }
  }

  app.get('/api/reports/output-vat', requireMenuAccess('reports'), async (req, res, next) => {
    try {
      const { dateFrom, dateTo } = reportRange(req.query)
      const rows = await db.query(`
        SELECT * FROM (
          SELECT i.tax_date doc_date, i.invoice_number doc_number, 'invoice' doc_type,
                 i.customer_snapshot->>'name' customer_name, i.customer_snapshot->>'taxId' customer_tax_id,
                 round(i.subtotal - i.discount_total + i.shipping_amount - CASE WHEN i.tax_inclusive THEN i.tax_total ELSE 0 END, 2) tax_base,
                 i.tax_total, i.grand_total
          FROM invoices i
          WHERE i.company_id=$1 AND i.invoice_number IS NOT NULL AND i.status <> 'void'
            AND ($2::date IS NULL OR i.tax_date >= $2::date) AND ($3::date IS NULL OR i.tax_date <= $3::date)
          UNION ALL
          SELECT n.tax_date, n.note_number, n.note_type,
                 n.customer_snapshot->>'name', n.customer_snapshot->>'taxId',
                 (CASE WHEN n.note_type='credit' THEN -1 ELSE 1 END) * round(n.subtotal - n.discount_total + n.shipping_amount - CASE WHEN n.tax_inclusive THEN n.tax_total ELSE 0 END, 2),
                 (CASE WHEN n.note_type='credit' THEN -1 ELSE 1 END) * n.tax_total,
                 (CASE WHEN n.note_type='credit' THEN -1 ELSE 1 END) * n.grand_total
          FROM credit_debit_notes n
          WHERE n.company_id=$1 AND n.status <> 'void'
            AND ($2::date IS NULL OR n.tax_date >= $2::date) AND ($3::date IS NULL OR n.tax_date <= $3::date)
        ) docs ORDER BY doc_date, doc_number`, [req.context.company_id, dateFrom, dateTo])
      // A full tax invoice (ใบกำกับภาษีเต็มรูป) is invalid without the buyer's tax
      // ID; flag those rows so they can be fixed before ภ.พ.30 is filed.
      const data = rows.rows.map(row => {
        const taxId = String(row.customer_tax_id || '').trim()
        return { date: row.doc_date, number: row.doc_number, type: row.doc_type, customerName: row.customer_name, customerTaxId: row.customer_tax_id, taxIdMissing: !taxId, taxIdInvalid: Boolean(taxId) && !isValidThaiTaxId(taxId).valid, taxBase: Number(row.tax_base), taxAmount: Number(row.tax_total), total: Number(row.grand_total) }
      })
      const summary = data.reduce((acc, row) => ({ taxBase: acc.taxBase + row.taxBase, taxAmount: acc.taxAmount + row.taxAmount, total: acc.total + row.total, count: acc.count + 1, missingTaxIdCount: acc.missingTaxIdCount + (row.taxIdMissing ? 1 : 0), invalidTaxIdCount: acc.invalidTaxIdCount + (row.taxIdInvalid ? 1 : 0) }), { taxBase: 0, taxAmount: 0, total: 0, count: 0, missingTaxIdCount: 0, invalidTaxIdCount: 0 })
      res.json({ data, summary: { taxBase: Number(summary.taxBase.toFixed(2)), taxAmount: Number(summary.taxAmount.toFixed(2)), total: Number(summary.total.toFixed(2)), count: summary.count, missingTaxIdCount: summary.missingTaxIdCount, invalidTaxIdCount: summary.invalidTaxIdCount }, range: { dateFrom, dateTo } })
    } catch (error) { next(error) }
  })

  app.get('/api/reports/ar-aging', requireMenuAccess('reports'), async (req, res, next) => {
    try {
      const result = await db.query(`SELECT ${invoiceListColumns('i')},c.name customer_name FROM invoices i JOIN customers c ON c.id=i.customer_id WHERE i.company_id=$1 AND i.status IN ('issued','partially_paid') ORDER BY i.due_date ASC`, [req.context.company_id])
      const today = new Date(); today.setUTCHours(0, 0, 0, 0)
      const buckets = { current: 0, d1_30: 0, d31_60: 0, d61_90: 0, d90_plus: 0 }
      const data = []
      for (const row of result.rows) {
        const dto = invoiceDto(row)
        if (dto.outstanding <= 0) continue
        const due = new Date(`${toIsoDate(row.due_date)}T00:00:00.000Z`)
        const days = Math.floor((today - due) / 86400000)
        const bucket = days <= 0 ? 'current' : days <= 30 ? 'd1_30' : days <= 60 ? 'd31_60' : days <= 90 ? 'd61_90' : 'd90_plus'
        buckets[bucket] = Number((buckets[bucket] + dto.outstanding).toFixed(2))
        data.push({ id: dto.id, number: dto.number, customer: dto.customer, dueDate: dto.dueDate, outstanding: dto.outstanding, daysOverdue: Math.max(0, days), bucket, overdue: dto.overdue })
      }
      const totalOutstanding = Number(data.reduce((sum, row) => sum + row.outstanding, 0).toFixed(2))
      res.json({ data, buckets, totalOutstanding })
    } catch (error) { next(error) }
  })

  app.get('/api/reports/billing-dashboard', requireMenuAccess('reports'), async (req, res, next) => {
    try {
      const monthStart = new Date(); monthStart.setUTCDate(1); monthStart.setUTCHours(0, 0, 0, 0)
      const monthIso = monthStart.toISOString().slice(0, 10)
      const [open, collected, issuedMonth, drafts] = await Promise.all([
        db.query(`SELECT ${invoiceListColumns('i')},c.name customer_name FROM invoices i JOIN customers c ON c.id=i.customer_id WHERE i.company_id=$1 AND i.status IN ('issued','partially_paid')`, [req.context.company_id]),
        db.query(`SELECT coalesce(sum(net_amount),0) net, coalesce(sum(applied_amount),0) applied, count(*) count FROM receipts WHERE company_id=$1 AND status='issued' AND receipt_date >= $2::date`, [req.context.company_id, monthIso]),
        db.query(`SELECT count(*) count, coalesce(sum(grand_total),0) total FROM invoices WHERE company_id=$1 AND invoice_number IS NOT NULL AND status <> 'void' AND issued_at >= $2::date`, [req.context.company_id, monthIso]),
        db.query(`SELECT count(*) count FROM invoices WHERE company_id=$1 AND status='draft'`, [req.context.company_id]),
      ])
      let outstanding = 0; let overdue = 0; let overdueCount = 0
      for (const row of open.rows) {
        const dto = invoiceDto(row)
        outstanding += dto.outstanding
        if (dto.overdue) { overdue += dto.outstanding; overdueCount += 1 }
      }
      res.json({ data: {
        totalOutstanding: Number(outstanding.toFixed(2)),
        totalOverdue: Number(overdue.toFixed(2)),
        overdueCount,
        openInvoiceCount: open.rowCount,
        draftInvoiceCount: Number(drafts.rows[0].count),
        collectedThisMonthNet: Number(collected.rows[0].net),
        collectedThisMonthApplied: Number(collected.rows[0].applied),
        receiptsThisMonth: Number(collected.rows[0].count),
        issuedThisMonthCount: Number(issuedMonth.rows[0].count),
        issuedThisMonthValue: Number(issuedMonth.rows[0].total),
      } })
    } catch (error) { next(error) }
  })

  app.get('/api/reports/customer-statement/:customerId', requireMenuAccess('reports'), async (req, res, next) => {
    try {
      const customerId = uuid.parse(req.params.customerId)
      const customer = await db.query('SELECT * FROM customers WHERE id=$1 AND company_id=$2', [customerId, req.context.company_id])
      if (!customer.rowCount) throw Object.assign(new Error('ไม่พบลูกค้า'), { status: 404 })
      const invoices = await db.query(`SELECT ${invoiceListColumns('i')} FROM invoices i WHERE i.company_id=$1 AND i.customer_id=$2 AND i.invoice_number IS NOT NULL AND i.status<>'void' ORDER BY i.invoice_date,i.invoice_number`, [req.context.company_id, customerId])
      const rows = invoices.rows.map(invoiceDto)
      const open = rows.filter(row => row.outstanding > 0)
      const totalOutstanding = Number(open.reduce((sum, row) => sum + row.outstanding, 0).toFixed(2))
      const overdue = Number(open.filter(row => row.overdue).reduce((sum, row) => sum + row.outstanding, 0).toFixed(2))
      res.json({ data: { customer: customerDto(customer.rows[0]), invoices: rows, summary: { invoiceCount: rows.length, openCount: open.length, totalOutstanding, overdue } } })
    } catch (error) { next(error) }
  })

  app.get('/api/reports/sales-analytics', requireMenuAccess('reports'), async (req, res, next) => {
    try {
      const { dateFrom, dateTo } = reportRange(req.query)
      const qWhere = `company_id=$1 AND ($2::date IS NULL OR quote_date>=$2::date) AND ($3::date IS NULL OR quote_date<=$3::date)`
      const iWhere = `i.company_id=$1 AND i.invoice_number IS NOT NULL AND i.status<>'void' AND ($2::date IS NULL OR i.invoice_date>=$2::date) AND ($3::date IS NULL OR i.invoice_date<=$3::date)`
      const params = [req.context.company_id, dateFrom, dateTo]
      const [quotes, invoices, converted, topCustomers, topProducts, bySales, monthly] = await Promise.all([
        db.query(`SELECT count(*) cnt, coalesce(sum(grand_total),0) val FROM quotations WHERE ${qWhere}`, params),
        db.query(`SELECT count(*) cnt, coalesce(sum(grand_total),0) val, coalesce(sum(paid_amount),0) paid FROM invoices i WHERE ${iWhere}`, params),
        db.query(`SELECT count(DISTINCT source_quotation_id) cnt FROM invoices i WHERE ${iWhere} AND source_quotation_id IS NOT NULL`, params),
        db.query(`SELECT coalesce(i.customer_snapshot->>'name', c.name) name, count(*) cnt, sum(i.grand_total) val FROM invoices i JOIN customers c ON c.id=i.customer_id WHERE ${iWhere} GROUP BY 1 ORDER BY val DESC LIMIT 10`, params),
        db.query(`SELECT ii.description name, sum(ii.quantity) qty, sum(ii.line_total) val FROM invoice_items ii JOIN invoices i ON i.id=ii.invoice_id WHERE ${iWhere} GROUP BY 1 ORDER BY val DESC LIMIT 10`, params),
        db.query(`SELECT coalesce(i.sales_person_name,'ไม่ระบุ') name, count(*) cnt, sum(i.grand_total) val FROM invoices i WHERE ${iWhere} GROUP BY 1 ORDER BY val DESC`, params),
        db.query(`SELECT to_char(i.invoice_date,'YYYY-MM') AS ym, count(*) cnt, sum(i.grand_total) val FROM invoices i WHERE ${iWhere} GROUP BY 1 ORDER BY 1`, params),
      ])
      const quoteCount = Number(quotes.rows[0].cnt)
      const convertedCount = Number(converted.rows[0].cnt)
      res.json({ data: {
        quotations: { count: quoteCount, value: Number(quotes.rows[0].val) },
        invoices: { count: Number(invoices.rows[0].cnt), value: Number(invoices.rows[0].val), collected: Number(invoices.rows[0].paid) },
        conversion: { convertedQuotations: convertedCount, rate: quoteCount ? Number(((convertedCount / quoteCount) * 100).toFixed(1)) : 0 },
        topCustomers: topCustomers.rows.map(row => ({ name: row.name, count: Number(row.cnt), value: Number(row.val) })),
        topProducts: topProducts.rows.map(row => ({ name: row.name, quantity: Number(row.qty), value: Number(row.val) })),
        bySalesperson: bySales.rows.map(row => ({ name: row.name, count: Number(row.cnt), value: Number(row.val) })),
        monthly: monthly.rows.map(row => ({ month: row.ym, count: Number(row.cnt), value: Number(row.val) })),
      } })
    } catch (error) { next(error) }
  })

  app.get('/api/reports/pp30', requireMenuAccess('reports'), async (req, res, next) => {
    try {
      const { dateFrom, dateTo } = reportRange(req.query)
      const params = [req.context.company_id, dateFrom, dateTo]
      const baseExpr = `round(subtotal-discount_total+shipping_amount-CASE WHEN tax_inclusive THEN tax_total ELSE 0 END,2)`
      const [inv, notes, bills] = await Promise.all([
        db.query(`SELECT coalesce(sum(${baseExpr}),0) base, coalesce(sum(tax_total),0) tax FROM invoices WHERE company_id=$1 AND invoice_number IS NOT NULL AND status<>'void' AND ($2::date IS NULL OR tax_date>=$2::date) AND ($3::date IS NULL OR tax_date<=$3::date)`, params),
        db.query(`SELECT coalesce(sum((CASE WHEN note_type='credit' THEN -1 ELSE 1 END)*${baseExpr}),0) base, coalesce(sum((CASE WHEN note_type='credit' THEN -1 ELSE 1 END)*tax_total),0) tax FROM credit_debit_notes WHERE company_id=$1 AND status<>'void' AND ($2::date IS NULL OR tax_date>=$2::date) AND ($3::date IS NULL OR tax_date<=$3::date)`, params),
        db.query(`SELECT coalesce(sum(subtotal),0) base, coalesce(sum(tax_total),0) tax FROM supplier_bills WHERE company_id=$1 AND status<>'void' AND ($2::date IS NULL OR bill_date>=$2::date) AND ($3::date IS NULL OR bill_date<=$3::date)`, params),
      ])
      const salesBase = Number((Number(inv.rows[0].base) + Number(notes.rows[0].base)).toFixed(2))
      const salesTax = Number((Number(inv.rows[0].tax) + Number(notes.rows[0].tax)).toFixed(2))
      const purchaseBase = Number(Number(bills.rows[0].base).toFixed(2))
      const purchaseTax = Number(Number(bills.rows[0].tax).toFixed(2))
      const net = Number((salesTax - purchaseTax).toFixed(2))
      res.json({ data: { sales: { base: salesBase, tax: salesTax }, purchases: { base: purchaseBase, tax: purchaseTax }, netVatPayable: net > 0 ? net : 0, netVatCredit: net < 0 ? -net : 0 }, range: { dateFrom, dateTo } })
    } catch (error) { next(error) }
  })

  app.get('/api/reports/pnd-wht', requireMenuAccess('reports', 'purchases'), async (req, res, next) => {
    try {
      const { dateFrom, dateTo } = reportRange(req.query)
      const form = req.query.form ? z.enum(['pnd3', 'pnd53']).parse(req.query.form) : ''
      const result = await db.query(`SELECT w.cert_number,w.cert_date,w.tax_form,coalesce(w.supplier_snapshot->>'name',s.name) supplier_name,w.supplier_snapshot->>'taxId' supplier_tax_id,w.income_type,w.base_amount,w.wht_rate,w.wht_amount FROM wht_certificates w JOIN suppliers s ON s.id=w.supplier_id WHERE w.company_id=$1 AND w.status<>'void' AND ($2='' OR w.tax_form=$2) AND ($3::date IS NULL OR w.cert_date>=$3::date) AND ($4::date IS NULL OR w.cert_date<=$4::date) ORDER BY w.cert_date,w.cert_number`, [req.context.company_id, form, dateFrom, dateTo])
      const data = result.rows.map(row => ({ certNumber: row.cert_number, certDate: row.cert_date, taxForm: row.tax_form, supplierName: row.supplier_name, supplierTaxId: row.supplier_tax_id, incomeType: row.income_type, baseAmount: Number(row.base_amount), whtRate: Number(row.wht_rate), whtAmount: Number(row.wht_amount) }))
      const summary = data.reduce((acc, row) => ({ base: acc.base + row.baseAmount, wht: acc.wht + row.whtAmount, count: acc.count + 1 }), { base: 0, wht: 0, count: 0 })
      res.json({ data, summary: { base: Number(summary.base.toFixed(2)), wht: Number(summary.wht.toFixed(2)), count: summary.count }, range: { dateFrom, dateTo }, form: form || 'all' })
    } catch (error) { next(error) }
  })

  app.get('/api/invoices/:id/etax-xml', requireMenuAccess('invoices'), async (req, res, next) => {
    try {
      const id = uuid.parse(req.params.id)
      const header = await db.query('SELECT * FROM invoices WHERE id=$1 AND company_id=$2', [id, req.context.company_id])
      if (!header.rowCount) throw Object.assign(new Error('ไม่พบใบแจ้งหนี้'), { status: 404 })
      const invoice = header.rows[0]
      if (!invoice.invoice_number) throw Object.assign(new Error('ต้องออกเลขที่ใบกำกับภาษีก่อนสร้าง e-Tax XML'), { status: 409 })
      const lines = await db.query('SELECT * FROM invoice_items WHERE invoice_id=$1 ORDER BY line_no', [id])
      const issuer = invoice.issuer_snapshot || {}
      const customer = invoice.customer_snapshot || {}
      const amount = new Decimal(String(invoice.subtotal)).minus(String(invoice.discount_total)).plus(String(invoice.shipping_amount))
      const taxBase = invoice.tax_inclusive ? amount.minus(String(invoice.tax_total)) : amount
      const xml = buildEtaxInvoiceXml({
        number: invoice.invoice_number, date: toIsoDate(invoice.invoice_date),
        seller: { name: issuer.legalName, taxId: issuer.taxId, address: issuer.address, branchId: issuer.branchName ? undefined : '00000' },
        buyer: { name: customer.name, taxId: customer.taxId, address: customer.address },
        lines: lines.rows.map(line => ({ description: line.description, quantity: Number(line.quantity), unitPrice: Number(line.unit_price).toFixed(2), amount: Number(line.line_total).toFixed(2) })),
        subtotal: Number(invoice.subtotal).toFixed(2), discountTotal: Number(invoice.discount_total).toFixed(2), taxBase: taxBase.toFixed(2),
        taxRate: Number(invoice.tax_rate), taxTotal: Number(invoice.tax_total).toFixed(2), grandTotal: Number(invoice.grand_total).toFixed(2),
      })
      res.setHeader('Content-Type', 'application/xml; charset=utf-8')
      res.setHeader('Content-Disposition', `attachment; filename="etax-${invoice.invoice_number}.xml"`)
      res.send(xml)
    } catch (error) { next(error) }
  })

  app.get('/api/reports/ap-aging', requireMenuAccess('reports', 'purchases'), async (req, res, next) => {
    try {
      const result = await db.query(`SELECT b.id,b.bill_number,coalesce(b.supplier_snapshot->>'name',s.name) supplier_name,b.due_date,b.bill_date,(b.grand_total - b.paid_amount) outstanding FROM supplier_bills b JOIN suppliers s ON s.id=b.supplier_id WHERE b.company_id=$1 AND b.status IN ('unpaid','partially_paid') AND (b.grand_total - b.paid_amount) > 0 ORDER BY coalesce(b.due_date,b.bill_date)`, [req.context.company_id])
      const today = new Date(); today.setUTCHours(0, 0, 0, 0)
      const buckets = { current: 0, d1_30: 0, d31_60: 0, d61_90: 0, d90_plus: 0 }
      const data = []
      for (const row of result.rows) {
        const outstanding = Number(Number(row.outstanding).toFixed(2))
        const dueIso = toIsoDate(row.due_date || row.bill_date)
        const days = Math.floor((today - new Date(`${dueIso}T00:00:00.000Z`)) / 86400000)
        const bucket = days <= 0 ? 'current' : days <= 30 ? 'd1_30' : days <= 60 ? 'd31_60' : days <= 90 ? 'd61_90' : 'd90_plus'
        buckets[bucket] = Number((buckets[bucket] + outstanding).toFixed(2))
        data.push({ id: row.id, number: row.bill_number, supplier: row.supplier_name, dueDate: row.due_date, outstanding, daysOverdue: Math.max(0, days), bucket })
      }
      res.json({ data, buckets, totalOutstanding: Number(data.reduce((s, r) => s + r.outstanding, 0).toFixed(2)) })
    } catch (error) { next(error) }
  })

  app.get('/api/reports/cash-flow-forecast', requireMenuAccess('reports'), async (req, res, next) => {
    try {
      const [invoices, bills] = await Promise.all([
        db.query(`SELECT due_date, (grand_total + debit_note_total - credit_note_total - paid_amount) outstanding FROM invoices WHERE company_id=$1 AND status IN ('issued','partially_paid') AND (grand_total + debit_note_total - credit_note_total - paid_amount) > 0`, [req.context.company_id]),
        db.query(`SELECT coalesce(due_date,bill_date) due_date, (grand_total - paid_amount) outstanding FROM supplier_bills WHERE company_id=$1 AND status IN ('unpaid','partially_paid') AND (grand_total - paid_amount) > 0`, [req.context.company_id]),
      ])
      const today = new Date(); today.setUTCHours(0, 0, 0, 0)
      const empty = () => ({ overdue: 0, d0_30: 0, d31_60: 0, d61_90: 0, d90_plus: 0, total: 0 })
      const bucketize = (rows) => {
        const acc = empty()
        for (const row of rows) {
          const amount = Number(row.outstanding)
          const days = Math.floor((new Date(`${toIsoDate(row.due_date)}T00:00:00.000Z`) - today) / 86400000)
          const key = days < 0 ? 'overdue' : days <= 30 ? 'd0_30' : days <= 60 ? 'd31_60' : days <= 90 ? 'd61_90' : 'd90_plus'
          acc[key] = Number((acc[key] + amount).toFixed(2)); acc.total = Number((acc.total + amount).toFixed(2))
        }
        return acc
      }
      const ar = bucketize(invoices.rows); const ap = bucketize(bills.rows)
      const net = {}; for (const k of ['overdue', 'd0_30', 'd31_60', 'd61_90', 'd90_plus', 'total']) net[k] = Number((ar[k] - ap[k]).toFixed(2))
      res.json({ data: { receivable: ar, payable: ap, net } })
    } catch (error) { next(error) }
  })

  // ── Delivery notes (ใบส่งของ) ──────────────────────────────────────────────
  const DELIVERY_STATUSES = ['issued', 'delivered', 'void']

  app.get('/api/delivery-notes', requireMenuAccess('invoices'), async (req, res, next) => {
    try {
      const limit = parseLimit(req.query.limit, 50, 500); const offset = parseOffset(req.query.offset)
      const search = String(req.query.search || '').trim()
      const status = req.query.status ? z.enum(DELIVERY_STATUSES).parse(req.query.status) : ''
      const where = `d.company_id=$1 AND ($2='' OR d.delivery_number ILIKE '%'||$2||'%' OR c.name ILIKE '%'||$2||'%') AND ($3='' OR d.status::text=$3)`
      const params = [req.context.company_id, search, status]
      const [result, total] = await Promise.all([
        db.query(`SELECT d.*,c.name customer_name,d.issuer_snapshot->>'legalName' issuer_company_name FROM delivery_notes d JOIN customers c ON c.id=d.customer_id WHERE ${where} ORDER BY d.created_at DESC LIMIT $4 OFFSET $5`, [...params, limit, offset]),
        db.query(`SELECT count(*) count FROM delivery_notes d JOIN customers c ON c.id=d.customer_id WHERE ${where}`, params),
      ])
      res.json({ data: result.rows.map(deliveryNoteDto), count: result.rowCount, total: Number(total.rows[0].count) })
    } catch (error) { next(error) }
  })

  app.get('/api/delivery-notes/:id', requireMenuAccess('invoices'), async (req, res, next) => {
    try {
      const id = uuid.parse(req.params.id)
      const header = await db.query(`SELECT d.*,row_to_json(c.*) customer FROM delivery_notes d JOIN customers c ON c.id=d.customer_id WHERE d.id=$1 AND d.company_id=$2`, [id, req.context.company_id])
      if (!header.rowCount) throw Object.assign(new Error('ไม่พบใบส่งของ'), { status: 404 })
      const lines = await db.query(`SELECT di.*,p.name product_name,p.track_stock FROM delivery_note_items di LEFT JOIN products p ON p.id=di.product_id WHERE di.delivery_note_id=$1 ORDER BY line_no`, [id])
      const issuer = await hydrateIssuerSnapshot(db, req.context.company_id, header.rows[0].issuer_snapshot)
      res.json({ data: { ...header.rows[0], issuer_snapshot: issuer, customer: header.rows[0].customer_snapshot || customerDto(header.rows[0].customer), lines: lines.rows, summary: deliveryNoteDto(header.rows[0]) } })
    } catch (error) { next(error) }
  })

  app.get('/api/delivery-notes/:id/history', requireMenuAccess('invoices'), async (req, res, next) => {
    try {
      const id = uuid.parse(req.params.id)
      const note = await db.query('SELECT id FROM delivery_notes WHERE id=$1 AND company_id=$2', [id, req.context.company_id])
      if (!note.rowCount) throw Object.assign(new Error('ไม่พบใบส่งของ'), { status: 404 })
      const history = await db.query(`SELECT h.id,h.from_status,h.to_status,h.note,h.changed_at,u.display_name changed_by FROM delivery_status_history h LEFT JOIN users u ON u.id=h.changed_by WHERE h.delivery_note_id=$1 ORDER BY h.changed_at DESC`, [id])
      res.json({ data: { timeline: history.rows.map(row => ({ id: row.id, fromStatus: row.from_status, toStatus: row.to_status, note: row.note, changedAt: row.changed_at, changedBy: row.changed_by || 'ระบบ' })) } })
    } catch (error) { next(error) }
  })

  app.post('/api/delivery-notes/:id/events', requireRoles('admin', 'manager'), requireMenuAccess('invoices'), async (req, res, next) => {
    try {
      const id = uuid.parse(req.params.id)
      const input = z.object({ event: z.enum(['view_document', 'download_excel', 'print_or_save_pdf']) }).parse(req.body)
      const note = await db.query('SELECT id,status,delivery_number FROM delivery_notes WHERE id=$1 AND company_id=$2', [id, req.context.company_id])
      if (!note.rowCount) throw Object.assign(new Error('ไม่พบใบส่งของ'), { status: 404 })
      await db.query(`INSERT INTO audit_logs(company_id,user_id,action,entity_type,entity_id,after_data) VALUES($1,$2,$3,'delivery_note',$4,$5)`, [req.context.company_id, req.context.user_id, input.event, id, { status: note.rows[0].status, deliveryNumber: note.rows[0].delivery_number }])
      res.status(201).json({ data: { recorded: true } })
    } catch (error) { next(error) }
  })

  app.post('/api/delivery-notes', requireRoles('admin', 'manager'), requireMenuAccess('invoices'), async (req, res, next) => {
    try {
      const input = deliveryNoteInput.parse(req.body)
      const idempotencyKey = input.idempotencyKey || (req.get('Idempotency-Key') ? uuid.parse(req.get('Idempotency-Key')) : null)
      const requestFingerprint = quotationRequestFingerprint(input)
      const created = await db.transaction(async client => {
        if (idempotencyKey) {
          await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`${req.context.company_id}:delivery:${idempotencyKey}`])
          const replay = await client.query(`SELECT d.*,c.name customer_name FROM delivery_notes d JOIN customers c ON c.id=d.customer_id WHERE d.company_id=$1 AND d.idempotency_key=$2 FOR UPDATE`, [req.context.company_id, idempotencyKey])
          if (replay.rowCount) {
            if (replay.rows[0].idempotency_request_hash !== requestFingerprint) throw Object.assign(new Error('Idempotency-Key นี้ถูกใช้กับใบส่งของอื่นแล้ว'), { status: 409, code: 'idempotency_conflict' })
            return replay.rows[0]
          }
        }
        const issuer = input.issuerCompanyId
          ? await client.query('SELECT * FROM issuer_companies WHERE id=$1 AND tenant_company_id=$2 AND active=true', [input.issuerCompanyId, req.context.company_id])
          : await client.query('SELECT * FROM issuer_companies WHERE tenant_company_id=$1 AND is_default=true AND active=true', [req.context.company_id])
        if (!issuer.rowCount) throw Object.assign(new Error('ไม่พบบริษัทผู้ออกเอกสารที่เลือก'), { status: 400 })
        let invoiceSnapshot = null; let invoiceId = null
        if (input.invoiceId) {
          const invoice = await client.query('SELECT id,invoice_number,invoice_date FROM invoices WHERE id=$1 AND company_id=$2', [input.invoiceId, req.context.company_id])
          if (!invoice.rowCount) throw Object.assign(new Error('ไม่พบใบแจ้งหนี้อ้างอิง'), { status: 400, code: 'invalid_reference' })
          invoiceId = invoice.rows[0].id
          invoiceSnapshot = { invoiceNumber: invoice.rows[0].invoice_number, invoiceDate: invoice.rows[0].invoice_date }
        }
        const productIds = [...new Set(input.lines.map(line => line.productId).filter(Boolean))]
        if (productIds.length) {
          const found = await client.query('SELECT id FROM products WHERE company_id=$1 AND id=ANY($2::uuid[])', [req.context.company_id, productIds])
          if (found.rowCount !== productIds.length) throw Object.assign(new Error('พบสินค้าที่ไม่อยู่ในบริษัทนี้'), { status: 400, code: 'invalid_reference' })
        }
        const customer = await resolveInvoiceCustomer(client, req.context.company_id, input, req.context.user_id)
        const issued = await client.query('SELECT * FROM issue_delivery_note_number($1,$2,$3::date)', [req.context.company_id, issuer.rows[0].id, input.deliveryDate.toISOString().slice(0, 10)])
        const number = issued.rows[0].document_number
        const title = req.context.job_title || ROLE_TITLE_TH[req.context.user_role] || 'ผู้ส่งของ'
        const note = await client.query(`INSERT INTO delivery_notes(company_id,delivery_number,issuer_company_id,issuer_snapshot,customer_id,customer_snapshot,invoice_id,invoice_snapshot,delivery_date,recipient_name,vehicle_note,note,idempotency_key,idempotency_request_hash,sales_person_name,sales_person_title,created_by,updated_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$17) RETURNING *`, [req.context.company_id, number, issuer.rows[0].id, issuerSnapshot(issuer.rows[0]), customer.id, quotationCustomerSnapshot(customer, input.customer, req.body.customer), invoiceId, invoiceSnapshot, input.deliveryDate.toISOString().slice(0, 10), input.recipientName || null, input.vehicleNote || null, input.note || null, idempotencyKey, requestFingerprint, req.context.display_name, title, req.context.user_id])
        let lineNo = 0
        for (const line of input.lines) {
          lineNo += 1
          await client.query(`INSERT INTO delivery_note_items(delivery_note_id,line_no,product_id,sku,description,quantity,unit) VALUES($1,$2,$3,$4,$5,$6,$7)`, [note.rows[0].id, lineNo, line.productId || null, line.sku || null, line.description, line.quantity, line.unit])
          if (line.productId) await applyStockMovement(client, { companyId: req.context.company_id, productId: line.productId, quantity: new Decimal(line.quantity).negated().toFixed(4), type: 'issue', reason: `ส่งของตามใบส่งของ ${number}`, referenceType: 'delivery_note', referenceId: note.rows[0].id, userId: req.context.user_id })
        }
        await client.query(`INSERT INTO delivery_status_history(delivery_note_id,to_status,note,changed_by) VALUES($1,'issued',$2,$3)`, [note.rows[0].id, `ออกใบส่งของเลขที่ ${number}`, req.context.user_id])
        await client.query(`INSERT INTO audit_logs(company_id,user_id,action,entity_type,entity_id,after_data) VALUES($1,$2,'create','delivery_note',$3,$4)`, [req.context.company_id, req.context.user_id, note.rows[0].id, { deliveryNumber: number, invoiceId, lineCount: input.lines.length }])
        return { ...note.rows[0], customer_name: customer.name }
      })
      res.status(201).json({ data: deliveryNoteDto(created) })
    } catch (error) { next(error) }
  })

  app.post('/api/delivery-notes/:id/deliver', requireRoles('admin', 'manager'), requireMenuAccess('invoices'), async (req, res, next) => {
    try {
      const id = uuid.parse(req.params.id)
      const updated = await db.transaction(async client => {
        const current = await client.query('SELECT * FROM delivery_notes WHERE id=$1 AND company_id=$2 FOR UPDATE', [id, req.context.company_id])
        if (!current.rowCount) throw Object.assign(new Error('ไม่พบใบส่งของ'), { status: 404 })
        if (current.rows[0].status !== 'issued') throw Object.assign(new Error('ยืนยันการส่งได้เฉพาะใบส่งของที่ยังไม่ยืนยัน'), { status: 409 })
        const result = await client.query(`UPDATE delivery_notes SET status='delivered',delivered_at=now(),version=version+1,updated_by=$2 WHERE id=$1 RETURNING *`, [id, req.context.user_id])
        await client.query(`INSERT INTO delivery_status_history(delivery_note_id,from_status,to_status,note,changed_by) VALUES($1,'issued','delivered','ยืนยันการส่งสำเร็จ',$2)`, [id, req.context.user_id])
        await client.query(`INSERT INTO audit_logs(company_id,user_id,action,entity_type,entity_id,after_data) VALUES($1,$2,'deliver','delivery_note',$3,$4)`, [req.context.company_id, req.context.user_id, id, { status: 'delivered' }])
        return result.rows[0]
      })
      res.json({ data: deliveryNoteDto(updated) })
    } catch (error) { next(error) }
  })

  app.post('/api/delivery-notes/:id/void', requireRoles('admin', 'manager'), requireMenuAccess('invoices'), async (req, res, next) => {
    try {
      const id = uuid.parse(req.params.id)
      const { reason } = z.object({ reason: z.string().trim().min(1).max(500) }).parse(req.body)
      const updated = await db.transaction(async client => {
        const current = await client.query('SELECT * FROM delivery_notes WHERE id=$1 AND company_id=$2 FOR UPDATE', [id, req.context.company_id])
        if (!current.rowCount) throw Object.assign(new Error('ไม่พบใบส่งของ'), { status: 404 })
        const note = current.rows[0]
        if (note.status === 'void') return note
        // Return the stock that this delivery removed.
        const lines = await client.query('SELECT product_id,quantity FROM delivery_note_items WHERE delivery_note_id=$1 AND product_id IS NOT NULL', [id])
        for (const line of lines.rows) {
          await applyStockMovement(client, { companyId: req.context.company_id, productId: line.product_id, quantity: new Decimal(String(line.quantity)).toFixed(4), type: 'receive', reason: `ยกเลิกใบส่งของ ${note.delivery_number}`, referenceType: 'delivery_note', referenceId: id, userId: req.context.user_id })
        }
        const result = await client.query(`UPDATE delivery_notes SET status='void',voided_at=now(),voided_by=$2,void_reason=$3,version=version+1,updated_by=$2 WHERE id=$1 RETURNING *`, [id, req.context.user_id, reason])
        await client.query(`INSERT INTO delivery_status_history(delivery_note_id,from_status,to_status,note,changed_by) VALUES($1,$2,'void',$3,$4)`, [id, note.status, reason, req.context.user_id])
        await client.query(`INSERT INTO audit_logs(company_id,user_id,action,entity_type,entity_id,before_data,after_data) VALUES($1,$2,'void','delivery_note',$3,$4,$5)`, [req.context.company_id, req.context.user_id, id, { status: note.status }, { status: 'void', reason }])
        return result.rows[0]
      })
      res.json({ data: deliveryNoteDto(updated) })
    } catch (error) { next(error) }
  })

  // ── Accounts payable: suppliers, bills (input VAT), WHT certificates ────────
  app.get('/api/suppliers', requireMenuAccess('purchases'), async (req, res, next) => {
    try {
      const search = String(req.query.search || '').trim()
      const status = String(req.query.status || 'active')
      const result = await db.query(`SELECT * FROM suppliers WHERE company_id=$1 AND ($2='' OR name ILIKE '%'||$2||'%' OR supplier_code ILIKE '%'||$2||'%' OR tax_id ILIKE '%'||$2||'%') AND ($3='all' OR active=($3='active')) ORDER BY name LIMIT 500`, [req.context.company_id, search, status])
      res.json({ data: result.rows.map(supplierDto), count: result.rowCount })
    } catch (error) { next(error) }
  })

  app.post('/api/suppliers', requireRoles('admin', 'manager'), requireMenuAccess('purchases'), async (req, res, next) => {
    try {
      const input = supplierInput.parse(req.body)
      const created = await db.transaction(async client => {
        const no = await nextSequence(client, req.context.company_id, 'supplier', 'ALL'); const code = `SUP-${String(no).padStart(4, '0')}`
        const result = await client.query(`INSERT INTO suppliers(company_id,supplier_code,name,tax_id,branch_name,address,phone,email,contact_name,created_by,updated_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$10) RETURNING *`, [req.context.company_id, code, input.name, input.taxId || null, input.branchName || null, input.address || null, input.phone || null, input.email || null, input.contact || null, req.context.user_id])
        await client.query(`INSERT INTO audit_logs(company_id,user_id,action,entity_type,entity_id,after_data) VALUES($1,$2,'create','supplier',$3,$4)`, [req.context.company_id, req.context.user_id, result.rows[0].id, supplierDto(result.rows[0])])
        return result.rows[0]
      })
      res.status(201).json({ data: supplierDto(created) })
    } catch (error) { next(error) }
  })

  app.patch('/api/suppliers/:id', requireRoles('admin', 'manager'), requireMenuAccess('purchases'), async (req, res, next) => {
    try {
      const id = uuid.parse(req.params.id); const input = supplierUpdateInput.parse(req.body)
      const updated = await db.transaction(async client => {
        const current = await client.query('SELECT * FROM suppliers WHERE id=$1 AND company_id=$2 FOR UPDATE', [id, req.context.company_id])
        if (!current.rowCount) throw Object.assign(new Error('ไม่พบผู้ขาย'), { status: 404 })
        if (Number(current.rows[0].version) !== input.version) throw Object.assign(new Error('ข้อมูลถูกแก้ไขโดยผู้ใช้อื่น'), { status: 409 })
        const result = await client.query(`UPDATE suppliers SET name=$3,tax_id=$4,branch_name=$5,address=$6,phone=$7,email=$8,contact_name=$9,active=$10,version=version+1,updated_by=$11 WHERE id=$1 AND company_id=$2 AND version=$12 RETURNING *`, [id, req.context.company_id, input.name, input.taxId || null, input.branchName || null, input.address || null, input.phone || null, input.email || null, input.contact || null, input.active ?? current.rows[0].active, req.context.user_id, input.version])
        if (!result.rowCount) throw Object.assign(new Error('ข้อมูลถูกแก้ไขโดยผู้ใช้อื่น'), { status: 409 })
        return result.rows[0]
      })
      res.json({ data: supplierDto(updated) })
    } catch (error) { next(error) }
  })

  app.get('/api/supplier-bills', requireMenuAccess('purchases'), async (req, res, next) => {
    try {
      const search = String(req.query.search || '').trim()
      const { dateFrom, dateTo } = reportRange(req.query)
      const result = await db.query(`SELECT b.*,s.name supplier_name FROM supplier_bills b JOIN suppliers s ON s.id=b.supplier_id WHERE b.company_id=$1 AND ($2='' OR b.bill_number ILIKE '%'||$2||'%' OR s.name ILIKE '%'||$2||'%') AND ($3::date IS NULL OR b.bill_date>=$3::date) AND ($4::date IS NULL OR b.bill_date<=$4::date) ORDER BY b.bill_date DESC,b.created_at DESC LIMIT 500`, [req.context.company_id, search, dateFrom, dateTo])
      res.json({ data: result.rows.map(supplierBillDto), count: result.rowCount })
    } catch (error) { next(error) }
  })

  app.post('/api/supplier-bills', requireRoles('admin', 'manager'), requireMenuAccess('purchases'), async (req, res, next) => {
    try {
      const input = supplierBillInput.parse(req.body)
      const created = await db.transaction(async client => {
        const supplier = await client.query('SELECT * FROM suppliers WHERE id=$1 AND company_id=$2 AND active=true', [input.supplierId, req.context.company_id])
        if (!supplier.rowCount) throw Object.assign(new Error('ไม่พบผู้ขายหรือถูกปิดใช้งาน'), { status: 400, code: 'invalid_reference' })
        const subtotal = new Decimal(input.subtotal)
        const taxTotal = subtotal.mul(input.taxRate).div(100).toDecimalPlaces(2)
        const grand = subtotal.plus(taxTotal)
        const dueDate = new Date(input.billDate); dueDate.setUTCDate(dueDate.getUTCDate() + input.dueDays)
        const result = await client.query(`INSERT INTO supplier_bills(company_id,supplier_id,supplier_snapshot,bill_number,bill_date,due_date,description,subtotal,tax_rate,tax_total,grand_total,note,created_by,updated_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$13) RETURNING *`, [req.context.company_id, supplier.rows[0].id, supplierSnapshot(supplier.rows[0]), input.billNumber, input.billDate.toISOString().slice(0, 10), dueDate.toISOString().slice(0, 10), input.description || null, subtotal.toFixed(2), input.taxRate, taxTotal.toFixed(2), grand.toFixed(2), null, req.context.user_id])
        await client.query(`INSERT INTO audit_logs(company_id,user_id,action,entity_type,entity_id,after_data) VALUES($1,$2,'create','supplier_bill',$3,$4)`, [req.context.company_id, req.context.user_id, result.rows[0].id, { billNumber: input.billNumber, grandTotal: grand.toFixed(2), inputVat: taxTotal.toFixed(2) }])
        return { ...result.rows[0], supplier_name: supplier.rows[0].name }
      })
      res.status(201).json({ data: supplierBillDto(created) })
    } catch (error) { next(error) }
  })

  app.post('/api/supplier-bills/:id/pay', requireRoles('admin', 'manager'), requireMenuAccess('purchases'), async (req, res, next) => {
    try {
      const id = uuid.parse(req.params.id)
      const input = z.object({ amount: decimalInput({ name: 'amount', scale: 2, min: '0.01', max: '1000000000000' }) }).parse(req.body)
      const updated = await db.transaction(async client => {
        const current = await client.query('SELECT * FROM supplier_bills WHERE id=$1 AND company_id=$2 FOR UPDATE', [id, req.context.company_id])
        if (!current.rowCount) throw Object.assign(new Error('ไม่พบบิลผู้ขาย'), { status: 404 })
        const bill = current.rows[0]
        if (bill.status === 'void') throw Object.assign(new Error('บิลนี้ถูกยกเลิกแล้ว'), { status: 409 })
        const outstanding = new Decimal(String(bill.grand_total)).minus(String(bill.paid_amount))
        const amount = new Decimal(input.amount)
        if (amount.gt(outstanding)) throw Object.assign(new Error(`ยอดจ่ายเกินยอดค้าง (คงค้าง ${outstanding.toFixed(2)} บาท)`), { status: 400, code: 'overpayment' })
        const newPaid = new Decimal(String(bill.paid_amount)).plus(amount)
        const status = newPaid.gte(String(bill.grand_total)) ? 'paid' : 'partially_paid'
        const result = await client.query(`UPDATE supplier_bills SET paid_amount=$2,status=$3::ap_bill_status,version=version+1,updated_by=$4 WHERE id=$1 RETURNING *`, [id, newPaid.toFixed(2), status, req.context.user_id])
        await client.query(`INSERT INTO audit_logs(company_id,user_id,action,entity_type,entity_id,after_data) VALUES($1,$2,'pay','supplier_bill',$3,$4)`, [req.context.company_id, req.context.user_id, id, { amount: amount.toFixed(2), status }])
        return result.rows[0]
      })
      res.json({ data: supplierBillDto(updated) })
    } catch (error) { next(error) }
  })

  app.post('/api/supplier-bills/:id/void', requireRoles('admin', 'manager'), requireMenuAccess('purchases'), async (req, res, next) => {
    try {
      const id = uuid.parse(req.params.id)
      const { reason } = z.object({ reason: z.string().trim().min(1).max(500) }).parse(req.body)
      const updated = await db.transaction(async client => {
        const current = await client.query('SELECT * FROM supplier_bills WHERE id=$1 AND company_id=$2 FOR UPDATE', [id, req.context.company_id])
        if (!current.rowCount) throw Object.assign(new Error('ไม่พบบิลผู้ขาย'), { status: 404 })
        if (current.rows[0].status === 'void') return current.rows[0]
        const result = await client.query(`UPDATE supplier_bills SET status='void',note=$3,version=version+1,updated_by=$2 WHERE id=$1 RETURNING *`, [id, req.context.user_id, reason])
        await client.query(`INSERT INTO audit_logs(company_id,user_id,action,entity_type,entity_id,after_data) VALUES($1,$2,'void','supplier_bill',$3,$4)`, [req.context.company_id, req.context.user_id, id, { status: 'void', reason }])
        return result.rows[0]
      })
      res.json({ data: supplierBillDto(updated) })
    } catch (error) { next(error) }
  })

  app.get('/api/wht-certificates', requireMenuAccess('purchases'), async (req, res, next) => {
    try {
      const search = String(req.query.search || '').trim()
      const { dateFrom, dateTo } = reportRange(req.query)
      const result = await db.query(`SELECT w.*,s.name supplier_name FROM wht_certificates w JOIN suppliers s ON s.id=w.supplier_id WHERE w.company_id=$1 AND ($2='' OR w.cert_number ILIKE '%'||$2||'%' OR s.name ILIKE '%'||$2||'%') AND ($3::date IS NULL OR w.cert_date>=$3::date) AND ($4::date IS NULL OR w.cert_date<=$4::date) ORDER BY w.cert_date DESC,w.created_at DESC LIMIT 500`, [req.context.company_id, search, dateFrom, dateTo])
      res.json({ data: result.rows.map(whtCertDto), count: result.rowCount })
    } catch (error) { next(error) }
  })

  app.get('/api/wht-certificates/:id', requireMenuAccess('purchases'), async (req, res, next) => {
    try {
      const id = uuid.parse(req.params.id)
      const cert = await db.query(`SELECT w.*,s.name supplier_name FROM wht_certificates w JOIN suppliers s ON s.id=w.supplier_id WHERE w.id=$1 AND w.company_id=$2`, [id, req.context.company_id])
      if (!cert.rowCount) throw Object.assign(new Error('ไม่พบหนังสือรับรองหัก ณ ที่จ่าย'), { status: 404 })
      const company = await db.query('SELECT * FROM companies WHERE id=$1', [req.context.company_id])
      res.json({ data: { ...whtCertDto(cert.rows[0]), payer: companyDto(company.rows[0]), supplierSnapshot: cert.rows[0].supplier_snapshot } })
    } catch (error) { next(error) }
  })

  app.post('/api/wht-certificates', requireRoles('admin', 'manager'), requireMenuAccess('purchases'), async (req, res, next) => {
    try {
      const input = whtCertInput.parse(req.body)
      // Guard the rate against the statutory preset for this income type. Custom
      // income types (not in the preset table) remain free-rate.
      const preset = await db.query('SELECT rate FROM wht_income_type_presets WHERE label_th=$1', [input.incomeType])
      if (preset.rowCount && Number(preset.rows[0].rate) !== Number(input.whtRate)) {
        throw Object.assign(new Error(`อัตราภาษีหัก ณ ที่จ่ายสำหรับ "${input.incomeType}" ตามกฎหมายคือ ${Number(preset.rows[0].rate)}% (ระบุ ${Number(input.whtRate)}%)`), { status: 400, code: 'invalid_wht_rate' })
      }
      const created = await db.transaction(async client => {
        const supplier = await client.query('SELECT * FROM suppliers WHERE id=$1 AND company_id=$2', [input.supplierId, req.context.company_id])
        if (!supplier.rowCount) throw Object.assign(new Error('ไม่พบผู้ขาย'), { status: 400, code: 'invalid_reference' })
        if (input.billId) {
          const bill = await client.query('SELECT id FROM supplier_bills WHERE id=$1 AND company_id=$2', [input.billId, req.context.company_id])
          if (!bill.rowCount) throw Object.assign(new Error('ไม่พบบิลผู้ขายอ้างอิง'), { status: 400, code: 'invalid_reference' })
        }
        const base = new Decimal(input.baseAmount)
        const whtAmount = base.mul(input.whtRate).div(100).toDecimalPlaces(2)
        const buddhistYear = input.certDate.getUTCFullYear() + 543
        const no = await nextSequence(client, req.context.company_id, 'wht_cert', String(buddhistYear))
        const number = `WHT-${String(buddhistYear).slice(-2)}-${String(no).padStart(4, '0')}`
        const result = await client.query(`INSERT INTO wht_certificates(company_id,supplier_id,supplier_snapshot,bill_id,cert_number,cert_date,tax_form,income_type,base_amount,wht_rate,wht_amount,note,created_by,updated_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$13) RETURNING *`, [req.context.company_id, supplier.rows[0].id, supplierSnapshot(supplier.rows[0]), input.billId || null, number, input.certDate.toISOString().slice(0, 10), input.taxForm, input.incomeType, base.toFixed(2), input.whtRate, whtAmount.toFixed(2), input.note || null, req.context.user_id])
        await client.query(`INSERT INTO audit_logs(company_id,user_id,action,entity_type,entity_id,after_data) VALUES($1,$2,'create','wht_certificate',$3,$4)`, [req.context.company_id, req.context.user_id, result.rows[0].id, { certNumber: number, whtAmount: whtAmount.toFixed(2), taxForm: input.taxForm }])
        return { ...result.rows[0], supplier_name: supplier.rows[0].name }
      })
      res.status(201).json({ data: whtCertDto(created) })
    } catch (error) { next(error) }
  })

  app.post('/api/wht-certificates/:id/void', requireRoles('admin', 'manager'), requireMenuAccess('purchases'), async (req, res, next) => {
    try {
      const id = uuid.parse(req.params.id)
      const { reason } = z.object({ reason: z.string().trim().min(1).max(500) }).parse(req.body)
      const updated = await db.transaction(async client => {
        const current = await client.query('SELECT * FROM wht_certificates WHERE id=$1 AND company_id=$2 FOR UPDATE', [id, req.context.company_id])
        if (!current.rowCount) throw Object.assign(new Error('ไม่พบเอกสาร'), { status: 404 })
        if (current.rows[0].status === 'void') return current.rows[0]
        const result = await client.query(`UPDATE wht_certificates SET status='void',voided_at=now(),voided_by=$2,void_reason=$3,version=version+1,updated_by=$2 WHERE id=$1 RETURNING *`, [id, req.context.user_id, reason])
        await client.query(`INSERT INTO audit_logs(company_id,user_id,action,entity_type,entity_id,after_data) VALUES($1,$2,'void','wht_certificate',$3,$4)`, [req.context.company_id, req.context.user_id, id, { status: 'void', reason }])
        return result.rows[0]
      })
      res.json({ data: whtCertDto(updated) })
    } catch (error) { next(error) }
  })

  app.get('/api/reports/input-vat', requireMenuAccess('reports', 'purchases'), async (req, res, next) => {
    try {
      const { dateFrom, dateTo } = reportRange(req.query)
      const result = await db.query(`SELECT b.bill_date,b.bill_number,coalesce(b.supplier_snapshot->>'name',s.name) supplier_name,b.supplier_snapshot->>'taxId' supplier_tax_id,b.subtotal,b.tax_total,b.grand_total FROM supplier_bills b JOIN suppliers s ON s.id=b.supplier_id WHERE b.company_id=$1 AND b.status<>'void' AND ($2::date IS NULL OR b.bill_date>=$2::date) AND ($3::date IS NULL OR b.bill_date<=$3::date) ORDER BY b.bill_date,b.bill_number`, [req.context.company_id, dateFrom, dateTo])
      const data = result.rows.map(row => ({ date: row.bill_date, number: row.bill_number, supplierName: row.supplier_name, supplierTaxId: row.supplier_tax_id, taxBase: Number(row.subtotal), taxAmount: Number(row.tax_total), total: Number(row.grand_total) }))
      const summary = data.reduce((acc, row) => ({ taxBase: acc.taxBase + row.taxBase, taxAmount: acc.taxAmount + row.taxAmount, total: acc.total + row.total, count: acc.count + 1 }), { taxBase: 0, taxAmount: 0, total: 0, count: 0 })
      res.json({ data, summary: { taxBase: Number(summary.taxBase.toFixed(2)), taxAmount: Number(summary.taxAmount.toFixed(2)), total: Number(summary.total.toFixed(2)), count: summary.count }, range: { dateFrom, dateTo } })
    } catch (error) { next(error) }
  })

  app.get('/api/reports/vat-summary', requireMenuAccess('reports'), async (req, res, next) => {
    try {
      const { dateFrom, dateTo } = reportRange(req.query)
      const params = [req.context.company_id, dateFrom, dateTo]
      const [invoiceVat, noteVat, inputVat] = await Promise.all([
        db.query(`SELECT coalesce(sum(tax_total),0) v FROM invoices WHERE company_id=$1 AND invoice_number IS NOT NULL AND status<>'void' AND ($2::date IS NULL OR tax_date>=$2::date) AND ($3::date IS NULL OR tax_date<=$3::date)`, params),
        db.query(`SELECT coalesce(sum(CASE WHEN note_type='credit' THEN -tax_total ELSE tax_total END),0) v FROM credit_debit_notes WHERE company_id=$1 AND status<>'void' AND ($2::date IS NULL OR tax_date>=$2::date) AND ($3::date IS NULL OR tax_date<=$3::date)`, params),
        db.query(`SELECT coalesce(sum(tax_total),0) v FROM supplier_bills WHERE company_id=$1 AND status<>'void' AND ($2::date IS NULL OR bill_date>=$2::date) AND ($3::date IS NULL OR bill_date<=$3::date)`, params),
      ])
      const outputVat = Number((Number(invoiceVat.rows[0].v) + Number(noteVat.rows[0].v)).toFixed(2))
      const input = Number(Number(inputVat.rows[0].v).toFixed(2))
      res.json({ data: { outputVat, inputVat: input, netVatPayable: Number((outputVat - input).toFixed(2)) }, range: { dateFrom, dateTo } })
    } catch (error) { next(error) }
  })

  // ── Accounting period close (ปิดงวดบัญชี) ──────────────────────────────────
  const periodInput = z.object({
    year: z.coerce.number().int().min(2000).max(3000),
    month: z.coerce.number().int().min(1).max(12),
    note: z.string().trim().max(500).optional().nullable(),
  })
  const periodDto = row => ({
    id: row.id, year: row.period_year, month: row.period_month, status: row.status,
    note: row.note, closedAt: row.closed_at, closedBy: row.closed_by,
    reopenedAt: row.reopened_at, reopenedBy: row.reopened_by,
  })

  app.get('/api/accounting-periods', requireMenuAccess('reports'), async (req, res, next) => {
    try {
      const rows = await db.query('SELECT * FROM accounting_periods WHERE company_id=$1 ORDER BY period_year DESC, period_month DESC', [req.context.company_id])
      res.json({ data: rows.rows.map(periodDto) })
    } catch (error) { next(error) }
  })

  app.post('/api/accounting-periods/close', requireRoles('admin'), requireMenuAccess('reports'), async (req, res, next) => {
    try {
      const input = periodInput.parse(req.body)
      const period = await db.transaction(async client => {
        const result = await client.query(
          `INSERT INTO accounting_periods(company_id,period_year,period_month,status,note,closed_by,closed_at)
           VALUES($1,$2,$3,'closed',$4,$5,now())
           ON CONFLICT(company_id,period_year,period_month)
           DO UPDATE SET status='closed',note=EXCLUDED.note,closed_by=$5,closed_at=now(),reopened_at=NULL,reopened_by=NULL
           RETURNING *`,
          [req.context.company_id, input.year, input.month, input.note || null, req.context.user_id])
        await client.query(`INSERT INTO audit_logs(company_id,user_id,action,entity_type,entity_id,after_data) VALUES($1,$2,'close_period','accounting_period',$3,$4)`, [req.context.company_id, req.context.user_id, result.rows[0].id, periodDto(result.rows[0])])
        return result.rows[0]
      })
      res.status(201).json({ data: periodDto(period) })
    } catch (error) { next(error) }
  })

  app.post('/api/accounting-periods/reopen', requireRoles('admin'), requireMenuAccess('reports'), async (req, res, next) => {
    try {
      const input = periodInput.parse(req.body)
      const period = await db.transaction(async client => {
        const result = await client.query(
          `UPDATE accounting_periods SET status='open',reopened_at=now(),reopened_by=$4,note=COALESCE($5,note)
           WHERE company_id=$1 AND period_year=$2 AND period_month=$3 RETURNING *`,
          [req.context.company_id, input.year, input.month, req.context.user_id, input.note || null])
        if (!result.rowCount) throw Object.assign(new Error('ไม่พบงวดบัญชีที่ปิดไว้'), { status: 404 })
        await client.query(`INSERT INTO audit_logs(company_id,user_id,action,entity_type,entity_id,after_data) VALUES($1,$2,'reopen_period','accounting_period',$3,$4)`, [req.context.company_id, req.context.user_id, result.rows[0].id, periodDto(result.rows[0])])
        return result.rows[0]
      })
      res.json({ data: periodDto(period) })
    } catch (error) { next(error) }
  })

  // ── Audit-trail integrity (hash chain verification) ────────────────────────
  app.get('/api/reports/audit-integrity', requireRoles('admin'), requireMenuAccess('reports'), async (req, res, next) => {
    try {
      const [broken, totals] = await Promise.all([
        db.query('SELECT broken_id, reason FROM verify_audit_chain($1)', [req.context.company_id]),
        db.query('SELECT count(*)::int n, max(created_at) last FROM audit_logs WHERE company_id=$1', [req.context.company_id]),
      ])
      res.json({ data: {
        ok: broken.rowCount === 0,
        breaks: broken.rows.map(row => ({ id: Number(row.broken_id), reason: row.reason })),
        totalEntries: totals.rows[0].n,
        lastEntryAt: totals.rows[0].last,
      } })
    } catch (error) { next(error) }
  })

  // ── Withholding-tax rate presets (statutory rates by income type) ──────────
  app.get('/api/wht-rate-presets', requireMenuAccess('purchases'), async (req, res, next) => {
    try {
      const rows = await db.query('SELECT code,label_th,rate,default_form FROM wht_income_type_presets ORDER BY sort_order, label_th')
      res.json({ data: rows.rows.map(row => ({ code: row.code, label: row.label_th, rate: Number(row.rate), defaultForm: row.default_form })) })
    } catch (error) { next(error) }
  })

  // ── General journal export (สมุดรายวันทั่วไป) for FlowAccount/PEAK/Express ──
  const loadJournalData = async (companyId, dateFrom, dateTo) => {
    const params = [companyId, dateFrom, dateTo]
    const [invoices, notes, receipts, bills, whts] = await Promise.all([
      db.query(`SELECT to_char(tax_date,'YYYY-MM-DD') tax_date, invoice_number, tax_total, grand_total, customer_snapshot->>'name' party_name, customer_snapshot->>'taxId' party_tax_id FROM invoices WHERE company_id=$1 AND invoice_number IS NOT NULL AND status<>'void' AND ($2::date IS NULL OR tax_date>=$2::date) AND ($3::date IS NULL OR tax_date<=$3::date)`, params),
      db.query(`SELECT to_char(tax_date,'YYYY-MM-DD') tax_date, note_number, note_type, tax_total, grand_total, customer_snapshot->>'name' party_name, customer_snapshot->>'taxId' party_tax_id FROM credit_debit_notes WHERE company_id=$1 AND status<>'void' AND ($2::date IS NULL OR tax_date>=$2::date) AND ($3::date IS NULL OR tax_date<=$3::date)`, params),
      db.query(`SELECT to_char(receipt_date,'YYYY-MM-DD') receipt_date, receipt_number, applied_amount, withholding_tax_amount, customer_snapshot->>'name' party_name, customer_snapshot->>'taxId' party_tax_id FROM receipts WHERE company_id=$1 AND status='issued' AND ($2::date IS NULL OR receipt_date>=$2::date) AND ($3::date IS NULL OR receipt_date<=$3::date)`, params),
      db.query(`SELECT to_char(bill_date,'YYYY-MM-DD') bill_date, bill_number, tax_total, grand_total, supplier_snapshot->>'name' party_name, supplier_snapshot->>'taxId' party_tax_id FROM supplier_bills WHERE company_id=$1 AND status<>'void' AND ($2::date IS NULL OR bill_date>=$2::date) AND ($3::date IS NULL OR bill_date<=$3::date)`, params),
      db.query(`SELECT to_char(cert_date,'YYYY-MM-DD') cert_date, cert_number, income_type, wht_amount, supplier_snapshot->>'name' party_name, supplier_snapshot->>'taxId' party_tax_id FROM wht_certificates WHERE company_id=$1 AND status<>'void' AND ($2::date IS NULL OR cert_date>=$2::date) AND ($3::date IS NULL OR cert_date<=$3::date)`, params),
    ])
    return buildGeneralJournal({ invoices: invoices.rows, notes: notes.rows, receipts: receipts.rows, bills: bills.rows, whts: whts.rows })
  }

  app.get('/api/reports/gl-journal', requireMenuAccess('reports'), async (req, res, next) => {
    try {
      const { dateFrom, dateTo } = reportRange(req.query)
      const lines = await loadJournalData(req.context.company_id, dateFrom, dateTo)
      const totals = lines.reduce((acc, line) => ({ debit: acc.debit + Number(line.debit), credit: acc.credit + Number(line.credit) }), { debit: 0, credit: 0 })
      res.json({ data: lines, totals: { debit: Number(totals.debit.toFixed(2)), credit: Number(totals.credit.toFixed(2)) }, balanced: Math.abs(totals.debit - totals.credit) < 0.005, range: { dateFrom, dateTo } })
    } catch (error) { next(error) }
  })

  app.get('/api/reports/gl-journal.csv', requireMenuAccess('reports'), async (req, res, next) => {
    try {
      const { dateFrom, dateTo } = reportRange(req.query)
      const lines = await loadJournalData(req.context.company_id, dateFrom, dateTo)
      res.setHeader('Content-Type', 'text/csv; charset=utf-8')
      res.setHeader('Content-Disposition', `attachment; filename="gl-journal-${dateFrom || 'all'}_${dateTo || 'all'}.csv"`)
      res.send(journalToCsv(lines))
    } catch (error) { next(error) }
  })

  // ── Recurring invoice templates ────────────────────────────────────────────
  const generateInvoiceFromTemplate = async (client, template) => {
    const issuer = await client.query('SELECT * FROM issuer_companies WHERE id=$1 AND tenant_company_id=$2 AND active=true', [template.issuer_company_id, template.company_id])
    if (!issuer.rowCount) throw Object.assign(new Error('บริษัทผู้ออกเอกสารถูกปิดใช้งาน'), { status: 409 })
    const customer = await client.query('SELECT * FROM customers WHERE id=$1 AND company_id=$2 AND active=true', [template.customer_id, template.company_id])
    if (!customer.rowCount) throw Object.assign(new Error('ลูกค้าถูกปิดใช้งาน'), { status: 409 })
    const totals = calculateQuoteTotalsForApi(template.lines, String(template.tax_rate), 0, { taxInclusive: template.tax_inclusive })
    const dateIso = toIsoDate(template.next_run_date)
    const dueDate = new Date(`${dateIso}T00:00:00.000Z`); dueDate.setUTCDate(dueDate.getUTCDate() + template.due_days)
    const invoice = await client.query(`INSERT INTO invoices(company_id,issuer_company_id,issuer_snapshot,customer_id,customer_snapshot,source_quotation_id,invoice_date,due_date,subtotal,discount_total,shipping_rate_id,shipping_snapshot,shipping_amount,tax_rate,tax_total,grand_total,tax_inclusive,credit_terms,delivery_terms,notes,idempotency_key,idempotency_request_hash,sales_person_name,sales_person_title,created_by,updated_by) VALUES($1,$2,$3,$4,$5,NULL,$6,$7,$8,$9,NULL,NULL,$10,$11,$12,$13,$14,NULL,NULL,$15,NULL,NULL,$16,$17,$18,$18) RETURNING *`, [template.company_id, issuer.rows[0].id, issuerSnapshot(issuer.rows[0]), customer.rows[0].id, customerSnapshot(customer.rows[0]), dateIso, dueDate.toISOString().slice(0, 10), totals.subtotal, totals.discountTotal, totals.shippingAmount, String(template.tax_rate), totals.taxTotal, totals.grandTotal, template.tax_inclusive, `สร้างอัตโนมัติจากรายการตั้งเวลา: ${template.name}`, 'ระบบ (Recurring)', 'สร้างอัตโนมัติ', template.created_by])
    await persistInvoiceLines(client, invoice.rows[0].id, totals.lines)
    await client.query(`INSERT INTO invoice_status_history(invoice_id,to_status,note,changed_by) VALUES($1,'draft',$2,$3)`, [invoice.rows[0].id, `สร้างจากรายการตั้งเวลา ${template.name}`, template.created_by])
    await client.query(`INSERT INTO audit_logs(company_id,user_id,action,entity_type,entity_id,after_data) VALUES($1,$2,'create','invoice',$3,$4)`, [template.company_id, template.created_by, invoice.rows[0].id, { recurringTemplateId: template.id, grandTotal: totals.grandTotal }])
    const nextRun = advanceRecurrence(template.next_run_date, template.interval)
    await client.query('UPDATE recurring_invoice_templates SET next_run_date=$2,last_generated_at=now(),generated_count=generated_count+1,version=version+1 WHERE id=$1', [template.id, nextRun])
    return invoice.rows[0]
  }

  app.get('/api/recurring-invoices', requireMenuAccess('invoices'), async (req, res, next) => {
    try {
      const result = await db.query(`SELECT r.*,c.name customer_name FROM recurring_invoice_templates r JOIN customers c ON c.id=r.customer_id WHERE r.company_id=$1 ORDER BY r.active DESC,r.next_run_date ASC`, [req.context.company_id])
      res.json({ data: result.rows.map(row => ({ ...recurringDto(row), customer: row.customer_name })) })
    } catch (error) { next(error) }
  })

  app.post('/api/recurring-invoices', requireRoles('admin', 'manager'), requireMenuAccess('invoices'), async (req, res, next) => {
    try {
      const input = recurringInput.parse(req.body)
      const created = await db.transaction(async client => {
        const issuer = input.issuerCompanyId
          ? await client.query('SELECT id FROM issuer_companies WHERE id=$1 AND tenant_company_id=$2 AND active=true', [input.issuerCompanyId, req.context.company_id])
          : await client.query('SELECT id FROM issuer_companies WHERE tenant_company_id=$1 AND is_default=true AND active=true', [req.context.company_id])
        if (!issuer.rowCount) throw Object.assign(new Error('ไม่พบบริษัทผู้ออกเอกสาร'), { status: 400 })
        const customer = await client.query('SELECT id FROM customers WHERE id=$1 AND company_id=$2 AND active=true', [input.customerId, req.context.company_id])
        if (!customer.rowCount) throw Object.assign(new Error('ไม่พบลูกค้า'), { status: 400, code: 'invalid_reference' })
        const lines = await validateQuoteProducts(client, req.context.company_id, input.lines, req.context, input.customer?.id || input.customerId || null)
        rejectUnsupportedTaxCodes(lines)
        const storedLines = lines.map(line => ({ productId: line.productId || null, sku: line.sku || null, description: line.description, quantity: String(line.quantity), unit: line.unit, unitPrice: String(line.unitPrice), discountSteps: line.discountSteps || [] }))
        const result = await client.query(`INSERT INTO recurring_invoice_templates(company_id,name,issuer_company_id,customer_id,lines,tax_rate,tax_inclusive,due_days,interval,next_run_date,created_by,updated_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$11) RETURNING *`, [req.context.company_id, input.name, issuer.rows[0].id, customer.rows[0].id, JSON.stringify(storedLines), input.taxRate, input.taxInclusive, input.dueDays, input.interval, input.startDate, req.context.user_id])
        return result.rows[0]
      })
      res.status(201).json({ data: recurringDto(created) })
    } catch (error) { next(error) }
  })

  app.patch('/api/recurring-invoices/:id', requireRoles('admin', 'manager'), requireMenuAccess('invoices'), async (req, res, next) => {
    try {
      const id = uuid.parse(req.params.id); const input = recurringUpdateInput.parse(req.body)
      const updated = await db.transaction(async client => {
        const current = await client.query('SELECT * FROM recurring_invoice_templates WHERE id=$1 AND company_id=$2 FOR UPDATE', [id, req.context.company_id])
        if (!current.rowCount) throw Object.assign(new Error('ไม่พบรายการตั้งเวลา'), { status: 404 })
        if (Number(current.rows[0].version) !== input.version) throw Object.assign(new Error('ข้อมูลถูกแก้ไขโดยผู้ใช้อื่น'), { status: 409 })
        const result = await client.query(`UPDATE recurring_invoice_templates SET active=$3,next_run_date=$4,version=version+1,updated_by=$5 WHERE id=$1 AND company_id=$2 AND version=$6 RETURNING *`, [id, req.context.company_id, input.active ?? current.rows[0].active, input.nextRunDate || current.rows[0].next_run_date, req.context.user_id, input.version])
        if (!result.rowCount) throw Object.assign(new Error('ข้อมูลถูกแก้ไขโดยผู้ใช้อื่น'), { status: 409 })
        return result.rows[0]
      })
      res.json({ data: recurringDto(updated) })
    } catch (error) { next(error) }
  })

  app.post('/api/recurring-invoices/:id/generate', requireRoles('admin', 'manager'), requireMenuAccess('invoices'), async (req, res, next) => {
    try {
      const id = uuid.parse(req.params.id)
      const invoice = await db.transaction(async client => {
        const template = await client.query('SELECT * FROM recurring_invoice_templates WHERE id=$1 AND company_id=$2 FOR UPDATE', [id, req.context.company_id])
        if (!template.rowCount) throw Object.assign(new Error('ไม่พบรายการตั้งเวลา'), { status: 404 })
        return generateInvoiceFromTemplate(client, template.rows[0])
      })
      res.status(201).json({ data: invoiceDto(invoice) })
    } catch (error) { next(error) }
  })

  app.post('/api/recurring-invoices/run-due', requireRoles('admin', 'manager'), requireMenuAccess('invoices'), async (req, res, next) => {
    try {
      const generated = await db.transaction(async client => {
        const due = await client.query(`SELECT * FROM recurring_invoice_templates WHERE company_id=$1 AND active=true AND next_run_date <= current_date ORDER BY next_run_date FOR UPDATE`, [req.context.company_id])
        const results = []
        for (const template of due.rows) {
          const invoice = await generateInvoiceFromTemplate(client, template)
          results.push({ templateId: template.id, invoiceId: invoice.id })
        }
        return results
      })
      res.json({ data: { generated: generated.length, invoices: generated } })
    } catch (error) { next(error) }
  })

  // ── Purchase orders + goods receipt + auto-reorder ─────────────────────────
  app.get('/api/purchase-orders', requireMenuAccess('purchases'), async (req, res, next) => {
    try {
      const status = req.query.status ? z.enum(['draft', 'ordered', 'received', 'cancelled']).parse(req.query.status) : ''
      const result = await db.query(`SELECT p.*,s.name supplier_name FROM purchase_orders p JOIN suppliers s ON s.id=p.supplier_id WHERE p.company_id=$1 AND ($2='' OR p.status::text=$2) ORDER BY p.order_date DESC,p.created_at DESC LIMIT 500`, [req.context.company_id, status])
      res.json({ data: result.rows.map(poDto), count: result.rowCount })
    } catch (error) { next(error) }
  })

  app.get('/api/purchase-orders/:id', requireMenuAccess('purchases'), async (req, res, next) => {
    try {
      const id = uuid.parse(req.params.id)
      const header = await db.query(`SELECT p.*,s.name supplier_name FROM purchase_orders p JOIN suppliers s ON s.id=p.supplier_id WHERE p.id=$1 AND p.company_id=$2`, [id, req.context.company_id])
      if (!header.rowCount) throw Object.assign(new Error('ไม่พบใบสั่งซื้อ'), { status: 404 })
      const lines = await db.query(`SELECT pi.*,pr.name product_name,pr.track_stock FROM po_items pi LEFT JOIN products pr ON pr.id=pi.product_id WHERE pi.po_id=$1 ORDER BY line_no`, [id])
      res.json({ data: { ...poDto(header.rows[0]), lines: lines.rows.map(l => ({ id: l.id, lineNo: l.line_no, productId: l.product_id, sku: l.sku, description: l.description, quantity: Number(l.quantity), unit: l.unit, unitCost: Number(l.unit_cost), lineTotal: Number(l.line_total), trackStock: Boolean(l.track_stock) })) } })
    } catch (error) { next(error) }
  })

  const insertPurchaseOrder = async (client, companyId, userId, { supplierRow, orderDateIso, expectedIso, taxRate, note, status, lines }) => {
    let subtotal = new Decimal(0)
    for (const line of lines) subtotal = subtotal.plus(new Decimal(String(line.quantity)).mul(String(line.unitCost)).toDecimalPlaces(2))
    const taxTotal = subtotal.mul(taxRate).div(100).toDecimalPlaces(2)
    const grand = subtotal.plus(taxTotal)
    const buddhistYear = new Date(`${orderDateIso}T00:00:00.000Z`).getUTCFullYear() + 543
    const no = await nextSequence(client, companyId, 'po', String(buddhistYear))
    const number = `PO-${String(buddhistYear).slice(-2)}-${String(no).padStart(4, '0')}`
    const po = await client.query(`INSERT INTO purchase_orders(company_id,po_number,supplier_id,supplier_snapshot,order_date,expected_date,status,subtotal,tax_rate,tax_total,grand_total,note,created_by,updated_by) VALUES($1,$2,$3,$4,$5,$6,$7::po_status,$8,$9,$10,$11,$12,$13,$13) RETURNING *`, [companyId, number, supplierRow.id, supplierSnapshot(supplierRow), orderDateIso, expectedIso, status, subtotal.toFixed(2), taxRate, taxTotal.toFixed(2), grand.toFixed(2), note || null, userId])
    let lineNo = 0
    for (const line of lines) {
      lineNo += 1
      await client.query(`INSERT INTO po_items(po_id,line_no,product_id,sku,description,quantity,unit,unit_cost) VALUES($1,$2,$3,$4,$5,$6,$7,$8)`, [po.rows[0].id, lineNo, line.productId || null, line.sku || null, line.description, line.quantity, line.unit, line.unitCost])
    }
    await client.query(`INSERT INTO audit_logs(company_id,user_id,action,entity_type,entity_id,after_data) VALUES($1,$2,'create','purchase_order',$3,$4)`, [companyId, userId, po.rows[0].id, { poNumber: number, grandTotal: grand.toFixed(2), status }])
    return { ...po.rows[0], supplier_name: supplierRow.name }
  }

  app.post('/api/purchase-orders', requireRoles('admin', 'manager'), requireMenuAccess('purchases'), async (req, res, next) => {
    try {
      const input = poInput.parse(req.body)
      const created = await db.transaction(async client => {
        const supplier = await client.query('SELECT * FROM suppliers WHERE id=$1 AND company_id=$2 AND active=true', [input.supplierId, req.context.company_id])
        if (!supplier.rowCount) throw Object.assign(new Error('ไม่พบผู้ขายหรือถูกปิดใช้งาน'), { status: 400, code: 'invalid_reference' })
        const productIds = [...new Set(input.lines.map(l => l.productId).filter(Boolean))]
        if (productIds.length) {
          const found = await client.query('SELECT id FROM products WHERE company_id=$1 AND id=ANY($2::uuid[])', [req.context.company_id, productIds])
          if (found.rowCount !== productIds.length) throw Object.assign(new Error('พบสินค้าที่ไม่อยู่ในบริษัทนี้'), { status: 400, code: 'invalid_reference' })
        }
        const orderDateIso = input.orderDate.toISOString().slice(0, 10)
        const expected = new Date(input.orderDate); expected.setUTCDate(expected.getUTCDate() + input.expectedDays)
        return insertPurchaseOrder(client, req.context.company_id, req.context.user_id, { supplierRow: supplier.rows[0], orderDateIso, expectedIso: expected.toISOString().slice(0, 10), taxRate: input.taxRate, note: input.note, status: input.status, lines: input.lines })
      })
      res.status(201).json({ data: poDto(created) })
    } catch (error) { next(error) }
  })

  app.post('/api/purchase-orders/:id/receive', requireRoles('admin', 'manager'), requireMenuAccess('purchases'), async (req, res, next) => {
    try {
      const id = uuid.parse(req.params.id)
      const updated = await db.transaction(async client => {
        const current = await client.query('SELECT * FROM purchase_orders WHERE id=$1 AND company_id=$2 FOR UPDATE', [id, req.context.company_id])
        if (!current.rowCount) throw Object.assign(new Error('ไม่พบใบสั่งซื้อ'), { status: 404 })
        const po = current.rows[0]
        if (!['draft', 'ordered'].includes(po.status)) throw Object.assign(new Error('รับสินค้าได้เฉพาะใบสั่งซื้อที่ยังไม่รับ'), { status: 409 })
        const items = await client.query('SELECT * FROM po_items WHERE po_id=$1', [id])
        for (const item of items.rows) {
          if (item.product_id) await applyStockMovement(client, { companyId: req.context.company_id, productId: item.product_id, quantity: new Decimal(String(item.quantity)).toFixed(4), type: 'receive', reason: `รับสินค้าตามใบสั่งซื้อ ${po.po_number}`, referenceType: 'purchase_order', referenceId: id, userId: req.context.user_id })
        }
        // Record the supplier bill (input VAT) for the received goods.
        const bill = await client.query(`INSERT INTO supplier_bills(company_id,supplier_id,supplier_snapshot,bill_number,bill_date,description,subtotal,tax_rate,tax_total,grand_total,created_by,updated_by) VALUES($1,$2,$3,$4,current_date,$5,$6,$7,$8,$9,$10,$10) RETURNING *`, [req.context.company_id, po.supplier_id, po.supplier_snapshot, `${po.po_number}-GR`, `รับสินค้าตามใบสั่งซื้อ ${po.po_number}`, po.subtotal, po.tax_rate, po.tax_total, po.grand_total, req.context.user_id])
        const result = await client.query(`UPDATE purchase_orders SET status='received',received_at=now(),bill_id=$2,version=version+1,updated_by=$3 WHERE id=$1 RETURNING *`, [id, bill.rows[0].id, req.context.user_id])
        await client.query(`INSERT INTO audit_logs(company_id,user_id,action,entity_type,entity_id,after_data) VALUES($1,$2,'receive','purchase_order',$3,$4)`, [req.context.company_id, req.context.user_id, id, { status: 'received', billId: bill.rows[0].id }])
        return result.rows[0]
      })
      res.json({ data: poDto(updated) })
    } catch (error) { next(error) }
  })

  app.post('/api/purchase-orders/:id/cancel', requireRoles('admin', 'manager'), requireMenuAccess('purchases'), async (req, res, next) => {
    try {
      const id = uuid.parse(req.params.id)
      const updated = await db.transaction(async client => {
        const current = await client.query('SELECT * FROM purchase_orders WHERE id=$1 AND company_id=$2 FOR UPDATE', [id, req.context.company_id])
        if (!current.rowCount) throw Object.assign(new Error('ไม่พบใบสั่งซื้อ'), { status: 404 })
        if (current.rows[0].status === 'received') throw Object.assign(new Error('ใบสั่งซื้อที่รับสินค้าแล้วยกเลิกไม่ได้'), { status: 409 })
        const result = await client.query(`UPDATE purchase_orders SET status='cancelled',version=version+1,updated_by=$2 WHERE id=$1 RETURNING *`, [id, req.context.user_id])
        return result.rows[0]
      })
      res.json({ data: poDto(updated) })
    } catch (error) { next(error) }
  })

  app.post('/api/purchase-orders/auto-reorder', requireRoles('admin', 'manager'), requireMenuAccess('purchases'), async (req, res, next) => {
    try {
      const input = z.object({ supplierId: z.string().uuid(), taxRate: decimalInput({ name: 'taxRate', scale: 4, min: 0, max: 100 }).default('7') }).parse(req.body)
      const created = await db.transaction(async client => {
        const supplier = await client.query('SELECT * FROM suppliers WHERE id=$1 AND company_id=$2 AND active=true', [input.supplierId, req.context.company_id])
        if (!supplier.rowCount) throw Object.assign(new Error('ไม่พบผู้ขาย'), { status: 400, code: 'invalid_reference' })
        const low = await client.query(`SELECT * FROM products WHERE company_id=$1 AND active=true AND track_stock=true AND stock_on_hand <= reorder_point ORDER BY name`, [req.context.company_id])
        if (!low.rowCount) throw Object.assign(new Error('ไม่มีสินค้าที่ต่ำกว่าจุดสั่งซื้อ'), { status: 409, code: 'nothing_to_reorder' })
        const lines = low.rows.map(product => {
          const target = new Decimal(String(product.reorder_point)).mul(2)
          const suggest = Decimal.max(new Decimal(1), target.minus(String(product.stock_on_hand)))
          return { productId: product.id, sku: product.sku, description: product.name, quantity: suggest.toFixed(4), unit: product.unit, unitCost: product.cost === null || product.cost === undefined ? '0' : String(product.cost) }
        })
        const today = new Date().toISOString().slice(0, 10)
        return insertPurchaseOrder(client, req.context.company_id, req.context.user_id, { supplierRow: supplier.rows[0], orderDateIso: today, expectedIso: today, taxRate: input.taxRate, note: 'สร้างอัตโนมัติจากสินค้าต่ำกว่าจุดสั่งซื้อ', status: 'draft', lines })
      })
      res.status(201).json({ data: poDto(created) })
    } catch (error) { next(error) }
  })

  // ── Messaging (LINE / stub) + payment reminders ────────────────────────────
  const messageDto = row => ({ id: row.id, channel: row.channel, customerId: row.customer_id, recipient: row.recipient, subject: row.subject, body: row.body, refType: row.ref_type, refId: row.ref_id, kind: row.kind, status: row.status, stub: Boolean(row.stub), error: row.error, createdAt: row.created_at, sentAt: row.sent_at })
  const sendCustomerMessage = async (companyId, userId, m) => {
    const inserted = await db.query(`INSERT INTO messages(company_id,channel,customer_id,recipient,subject,body,ref_type,ref_id,kind,created_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`, [companyId, m.channel, m.customerId || null, m.recipient || null, m.subject || null, m.body, m.refType || null, m.refId || null, m.kind || null, userId || null])
    const outcome = await deliverMessage(config, { channel: m.channel, recipient: m.recipient, body: m.body })
    const updated = await db.query(`UPDATE messages SET status=$2::message_status,stub=$3,error=$4,sent_at=CASE WHEN $2='sent' THEN now() ELSE NULL END WHERE id=$1 RETURNING *`, [inserted.rows[0].id, outcome.status, outcome.stub || false, outcome.error || null])
    return updated.rows[0]
  }

  app.get('/api/messages', requireMenuAccess('invoices'), async (req, res, next) => {
    try {
      const limit = parseLimit(req.query.limit, 100, 500)
      const result = await db.query(`SELECT * FROM messages WHERE company_id=$1 ORDER BY created_at DESC LIMIT $2`, [req.context.company_id, limit])
      res.json({ data: result.rows.map(messageDto), count: result.rowCount })
    } catch (error) { next(error) }
  })

  app.post('/api/messages/send-document', requireRoles('admin', 'manager', 'sales'), requireMenuAccess('invoices'), async (req, res, next) => {
    try {
      const input = z.object({ docType: z.enum(['invoice', 'quotation', 'receipt']), docId: z.string().uuid(), channel: z.enum(['line', 'email']).default('line') }).parse(req.body)
      const table = { invoice: 'invoices', quotation: 'quotations', receipt: 'receipts' }[input.docType]
      const numberCol = { invoice: 'invoice_number', quotation: 'quote_number', receipt: 'receipt_number' }[input.docType]
      const amountCol = { invoice: 'grand_total', quotation: 'grand_total', receipt: 'applied_amount' }[input.docType]
      const doc = await db.query(`SELECT ${numberCol} number,${amountCol} amount,customer_id,customer_snapshot FROM ${table} WHERE id=$1 AND company_id=$2`, [input.docId, req.context.company_id])
      if (!doc.rowCount) throw Object.assign(new Error('ไม่พบเอกสาร'), { status: 404 })
      const customer = doc.rows[0].customer_id ? (await db.query('SELECT * FROM customers WHERE id=$1', [doc.rows[0].customer_id])).rows[0] : null
      const name = doc.rows[0].customer_snapshot?.name || customer?.name || 'ลูกค้า'
      const label = { invoice: 'ใบแจ้งหนี้/ใบกำกับภาษี', quotation: 'ใบเสนอราคา', receipt: 'ใบเสร็จรับเงิน' }[input.docType]
      const body = `เรียน ${name}\n${label} เลขที่ ${doc.rows[0].number || '(ร่าง)'} ยอด ${Number(doc.rows[0].amount).toLocaleString('th-TH', { minimumFractionDigits: 2 })} บาท\nขอบคุณที่ใช้บริการครับ`
      const recipient = customer?.line_user_id || customer?.phone || name
      const message = await sendCustomerMessage(req.context.company_id, req.context.user_id, { channel: input.channel, customerId: doc.rows[0].customer_id, recipient, subject: `${label} ${doc.rows[0].number || ''}`.trim(), body, refType: input.docType, refId: input.docId, kind: 'document' })
      res.status(201).json({ data: messageDto(message) })
    } catch (error) { next(error) }
  })

  app.post('/api/reminders/run', requireRoles('admin', 'manager'), requireMenuAccess('invoices'), async (req, res, next) => {
    try {
      const input = z.object({ daysBefore: z.coerce.number().int().min(0).max(60).default(3), channel: z.enum(['line', 'email']).default('line') }).parse(req.body || {})
      const due = await db.query(`SELECT i.id,i.invoice_number,i.customer_id,i.customer_snapshot,i.due_date,
          (i.grand_total + i.debit_note_total - i.credit_note_total - i.paid_amount) outstanding,
          (i.due_date < current_date) overdue
        FROM invoices i
        WHERE i.company_id=$1 AND i.status IN ('issued','partially_paid')
          AND (i.grand_total + i.debit_note_total - i.credit_note_total - i.paid_amount) > 0
          AND i.due_date <= current_date + $2::int`, [req.context.company_id, input.daysBefore])
      const sent = []
      for (const row of due.rows) {
        const custRow = row.customer_id ? (await db.query('SELECT * FROM customers WHERE id=$1', [row.customer_id])).rows[0] : null
        const name = row.customer_snapshot?.name || custRow?.name || 'ลูกค้า'
        const amount = Number(row.outstanding).toLocaleString('th-TH', { minimumFractionDigits: 2 })
        const body = row.overdue
          ? `เรียน ${name}\nใบแจ้งหนี้ ${row.invoice_number} เกินกำหนดชำระแล้ว ยอดค้าง ${amount} บาท กรุณาชำระโดยเร็วครับ`
          : `เรียน ${name}\nใบแจ้งหนี้ ${row.invoice_number} จะครบกำหนดชำระเร็ว ๆ นี้ ยอด ${amount} บาท ขอบคุณครับ`
        const recipient = custRow?.line_user_id || custRow?.phone || name
        const message = await sendCustomerMessage(req.context.company_id, req.context.user_id, { channel: input.channel, customerId: row.customer_id, recipient, subject: `แจ้งเตือนชำระเงิน ${row.invoice_number}`, body, refType: 'invoice', refId: row.id, kind: row.overdue ? 'reminder_overdue' : 'reminder_upcoming' })
        sent.push({ invoiceId: row.id, invoiceNumber: row.invoice_number, overdue: row.overdue, status: message.status })
      }
      res.json({ data: { sent: sent.length, overdue: sent.filter(s => s.overdue).length, messages: sent } })
    } catch (error) { next(error) }
  })

  // ── Customer portal (PIN session) + payment claims ─────────────────────────
  const portalCookie = 'finfast_portal'
  const paymentClaimDto = row => ({ id: row.id, customerId: row.customer_id, customer: row.customer_name, invoiceId: row.invoice_id, invoiceNumber: row.invoice_number, amount: Number(row.amount), claimDate: row.claim_date, reference: row.reference, slipNote: row.slip_note, status: row.status, receiptId: row.receipt_id, reviewNote: row.review_note, createdAt: row.created_at, reviewedAt: row.reviewed_at })
  const invoicePromptPay = async (companyId, dto) => {
    if (!(dto.outstanding > 0)) return null
    const company = await db.query('SELECT promptpay_id FROM companies WHERE id=$1', [companyId])
    const pid = company.rows[0]?.promptpay_id
    return pid ? { payload: buildPromptPayPayload(pid, dto.outstanding), amount: dto.outstanding, promptpayId: pid } : null
  }

  // Staff: enable the portal for a customer and set/reset their PIN.
  app.post('/api/customers/:id/portal', requireRoles('admin', 'manager'), requireMenuAccess('customers'), async (req, res, next) => {
    try {
      const id = uuid.parse(req.params.id)
      const input = z.object({ enabled: z.boolean(), pin: z.string().trim().regex(/^[0-9]{6,12}$/, 'PIN ต้องเป็นตัวเลข 6-12 หลัก').optional() }).parse(req.body)
      const updated = await db.transaction(async client => {
        const customer = await client.query('SELECT * FROM customers WHERE id=$1 AND company_id=$2 FOR UPDATE', [id, req.context.company_id])
        if (!customer.rowCount) throw Object.assign(new Error('ไม่พบข้อมูลลูกค้า'), { status: 404 })
        let hashClause = ''; const params = [id, req.context.company_id, input.enabled]
        if (input.pin) { const c = await hashPassword(input.pin); params.push(c.hash, c.salt); hashClause = `,portal_pin_hash=$4,portal_pin_salt=$5` }
        const result = await client.query(`UPDATE customers SET portal_enabled=$3${hashClause} WHERE id=$1 AND company_id=$2 RETURNING *`, params)
        if (input.enabled) await client.query('DELETE FROM portal_sessions WHERE customer_id=$1', [id])
        await client.query(`INSERT INTO audit_logs(company_id,user_id,action,entity_type,entity_id,after_data) VALUES($1,$2,'portal_access','customer',$3,$4)`, [req.context.company_id, req.context.user_id, id, { enabled: input.enabled, pinSet: Boolean(input.pin) }])
        return result.rows[0]
      })
      res.json({ data: { id: updated.id, portalEnabled: updated.portal_enabled, hasPin: Boolean(updated.portal_pin_hash) } })
    } catch (error) { next(error) }
  })

  app.post('/api/portal/login', async (req, res, next) => {
    try {
      const input = z.object({ companyCode: z.string().trim().min(2).max(30), customerCode: z.string().trim().min(1).max(40), pin: z.string().min(4).max(12) }).parse(req.body)
      const result = await db.query(`SELECT c.* FROM customers c JOIN companies co ON co.id=c.company_id WHERE co.company_code=$1 AND c.customer_code=$2 AND c.active=true`, [input.companyCode.toUpperCase(), input.customerCode.toUpperCase()])
      const customer = result.rows[0]
      if (!customer || !customer.portal_enabled || !customer.portal_pin_hash) {
        await verifyPassword(input.pin, decoyCredentials.salt, decoyCredentials.hash)
        throw Object.assign(new Error('รหัสลูกค้าหรือ PIN ไม่ถูกต้อง'), { status: 401 })
      }
      const valid = await verifyPassword(input.pin, customer.portal_pin_salt, customer.portal_pin_hash)
      if (!valid) throw Object.assign(new Error('รหัสลูกค้าหรือ PIN ไม่ถูกต้อง'), { status: 401 })
      const token = createSessionToken()
      const expiresAt = new Date(Date.now() + sessionTtlHours * 3600 * 1000)
      await db.query(`INSERT INTO portal_sessions(customer_id,company_id,token_hash,expires_at) VALUES($1,$2,$3,$4)`, [customer.id, customer.company_id, hashSessionToken(token), expiresAt])
      res.setHeader('Set-Cookie', sessionCookie({ name: portalCookie, token, maxAge: sessionTtlHours * 3600, secure: cookieSecure || req.secure }))
      res.json({ data: { customer: { id: customer.id, code: customer.customer_code, name: customer.name } } })
    } catch (error) { next(error) }
  })

  app.use('/api/portal', async (req, _res, next) => {
    try {
      if (req.path === '/login') return next()
      const token = parseCookies(req.headers.cookie)[portalCookie]
      if (!token) throw Object.assign(new Error('กรุณาเข้าสู่ระบบลูกค้า'), { status: 401 })
      const result = await db.query(`SELECT s.id session_id,c.* FROM portal_sessions s JOIN customers c ON c.id=s.customer_id WHERE s.token_hash=$1 AND s.revoked_at IS NULL AND s.expires_at>now() AND c.portal_enabled=true AND c.active=true`, [hashSessionToken(token)])
      if (!result.rowCount) throw Object.assign(new Error('เซสชันหมดอายุ กรุณาเข้าสู่ระบบใหม่'), { status: 401 })
      req.portal = { customer_id: result.rows[0].id, company_id: result.rows[0].company_id, session_id: result.rows[0].session_id, customer: result.rows[0] }
      next()
    } catch (error) { next(error) }
  })

  app.get('/api/portal/me', (req, res) => res.json({ data: { id: req.portal.customer.id, code: req.portal.customer.customer_code, name: req.portal.customer.name, taxId: req.portal.customer.tax_id } }))
  app.post('/api/portal/logout', async (req, res, next) => {
    try {
      await db.query('UPDATE portal_sessions SET revoked_at=now() WHERE id=$1', [req.portal.session_id])
      res.setHeader('Set-Cookie', sessionCookie({ name: portalCookie, token: '', maxAge: 0, secure: cookieSecure || req.secure }))
      res.json({ data: { ok: true } })
    } catch (error) { next(error) }
  })

  app.get('/api/portal/invoices', async (req, res, next) => {
    try {
      const result = await db.query(`SELECT ${invoiceListColumns('i')} FROM invoices i WHERE i.company_id=$1 AND i.customer_id=$2 AND i.invoice_number IS NOT NULL AND i.status<>'void' ORDER BY i.invoice_date DESC`, [req.portal.company_id, req.portal.customer_id])
      const data = []
      for (const row of result.rows) {
        const dto = invoiceDto(row)
        data.push({ ...dto, promptPay: await invoicePromptPay(req.portal.company_id, dto) })
      }
      res.json({ data })
    } catch (error) { next(error) }
  })

  app.get('/api/portal/statement', async (req, res, next) => {
    try {
      const result = await db.query(`SELECT ${invoiceListColumns('i')} FROM invoices i WHERE i.company_id=$1 AND i.customer_id=$2 AND i.invoice_number IS NOT NULL AND i.status<>'void' ORDER BY i.invoice_date`, [req.portal.company_id, req.portal.customer_id])
      const rows = result.rows.map(invoiceDto)
      const open = rows.filter(r => r.outstanding > 0)
      res.json({ data: { summary: { invoiceCount: rows.length, openCount: open.length, totalOutstanding: Number(open.reduce((s, r) => s + r.outstanding, 0).toFixed(2)), overdue: Number(open.filter(r => r.overdue).reduce((s, r) => s + r.outstanding, 0).toFixed(2)) }, invoices: rows } })
    } catch (error) { next(error) }
  })

  app.post('/api/portal/payment-claims', async (req, res, next) => {
    try {
      const input = z.object({ invoiceId: z.string().uuid(), amount: decimalInput({ name: 'amount', scale: 2, min: '0.01', max: '1000000000000' }), claimDate: z.iso.date(), reference: z.string().trim().max(255).optional().nullable(), slipNote: z.string().trim().max(2000).optional().nullable() }).parse(req.body)
      const created = await db.transaction(async client => {
        const invoice = await client.query(`SELECT id,invoice_number,grand_total,debit_note_total,credit_note_total,paid_amount,status FROM invoices WHERE id=$1 AND company_id=$2 AND customer_id=$3`, [input.invoiceId, req.portal.company_id, req.portal.customer_id])
        if (!invoice.rowCount) throw Object.assign(new Error('ไม่พบใบแจ้งหนี้ของท่าน'), { status: 404 })
        if (!['issued', 'partially_paid'].includes(invoice.rows[0].status)) throw Object.assign(new Error('ใบแจ้งหนี้นี้ไม่สามารถแจ้งชำระได้'), { status: 409 })
        const outstanding = new Decimal(String(invoice.rows[0].grand_total)).plus(String(invoice.rows[0].debit_note_total)).minus(String(invoice.rows[0].credit_note_total)).minus(String(invoice.rows[0].paid_amount))
        if (new Decimal(input.amount).gt(outstanding)) throw Object.assign(new Error(`ยอดแจ้งชำระเกินยอดคงค้าง (${outstanding.toFixed(2)} บาท)`), { status: 400, code: 'overpayment' })
        const result = await client.query(`INSERT INTO payment_claims(company_id,customer_id,invoice_id,amount,claim_date,reference,slip_note) VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING *`, [req.portal.company_id, req.portal.customer_id, input.invoiceId, input.amount, input.claimDate, input.reference || null, input.slipNote || null])
        return result.rows[0]
      })
      res.status(201).json({ data: { id: created.id, status: created.status, amount: Number(created.amount) } })
    } catch (error) { next(error) }
  })

  // Staff: review payment claims.
  app.get('/api/payment-claims', requireRoles('admin', 'manager'), requireMenuAccess('invoices'), async (req, res, next) => {
    try {
      const status = req.query.status ? z.enum(['pending', 'approved', 'rejected']).parse(req.query.status) : 'pending'
      const result = await db.query(`SELECT pc.*,c.name customer_name,i.invoice_number FROM payment_claims pc JOIN customers c ON c.id=pc.customer_id JOIN invoices i ON i.id=pc.invoice_id WHERE pc.company_id=$1 AND pc.status=$2 ORDER BY pc.created_at DESC LIMIT 500`, [req.context.company_id, status])
      res.json({ data: result.rows.map(paymentClaimDto), count: result.rowCount })
    } catch (error) { next(error) }
  })

  app.post('/api/payment-claims/:id/reject', requireRoles('admin', 'manager'), requireMenuAccess('invoices'), async (req, res, next) => {
    try {
      const id = uuid.parse(req.params.id)
      const { note } = z.object({ note: z.string().trim().max(500).optional().default('') }).parse(req.body || {})
      const result = await db.query(`UPDATE payment_claims SET status='rejected',reviewed_by=$2,reviewed_at=now(),review_note=$3 WHERE id=$1 AND company_id=$4 AND status='pending' RETURNING *`, [id, req.context.user_id, note || null, req.context.company_id])
      if (!result.rowCount) throw Object.assign(new Error('ไม่พบรายการแจ้งชำระที่รอตรวจสอบ'), { status: 404 })
      res.json({ data: { id, status: 'rejected' } })
    } catch (error) { next(error) }
  })

  app.post('/api/payment-claims/:id/approve', requireRoles('admin', 'manager'), requireMenuAccess('invoices'), async (req, res, next) => {
    try {
      const id = uuid.parse(req.params.id)
      const result = await db.transaction(async client => {
        const claimResult = await client.query('SELECT * FROM payment_claims WHERE id=$1 AND company_id=$2 FOR UPDATE', [id, req.context.company_id])
        if (!claimResult.rowCount) throw Object.assign(new Error('ไม่พบรายการแจ้งชำระ'), { status: 404 })
        const claim = claimResult.rows[0]
        if (claim.status !== 'pending') throw Object.assign(new Error('รายการนี้ถูกตรวจสอบไปแล้ว'), { status: 409 })
        const invoiceResult = await client.query('SELECT * FROM invoices WHERE id=$1 AND company_id=$2 FOR UPDATE', [claim.invoice_id, req.context.company_id])
        const invoice = invoiceResult.rows[0]
        if (!['issued', 'partially_paid'].includes(invoice.status)) throw Object.assign(new Error('ใบแจ้งหนี้ไม่อยู่ในสถานะที่รับชำระได้'), { status: 409 })
        const owed = new Decimal(String(invoice.grand_total)).plus(String(invoice.debit_note_total || 0)).minus(String(invoice.credit_note_total || 0))
        const outstanding = owed.minus(String(invoice.paid_amount))
        const applied = new Decimal(String(claim.amount))
        if (applied.gt(outstanding)) throw Object.assign(new Error(`ยอดเกินยอดคงค้าง (${outstanding.toFixed(2)} บาท)`), { status: 400, code: 'overpayment' })
        const invoiceSnapshot = { invoiceNumber: invoice.invoice_number, invoiceDate: invoice.invoice_date, grandTotal: Number(invoice.grand_total), subtotal: Number(invoice.subtotal), discountTotal: Number(invoice.discount_total), shippingAmount: Number(invoice.shipping_amount), taxRate: Number(invoice.tax_rate), taxTotal: Number(invoice.tax_total), taxInclusive: Boolean(invoice.tax_inclusive) }
        const issued = await client.query('SELECT * FROM issue_receipt_number($1,$2,$3::date)', [req.context.company_id, invoice.issuer_company_id, toIsoDate(claim.claim_date)])
        const number = issued.rows[0].document_number
        const title = req.context.job_title || ROLE_TITLE_TH[req.context.user_role] || 'ผู้รับเงิน'
        const receipt = await client.query(`INSERT INTO receipts(company_id,receipt_number,issuer_company_id,issuer_snapshot,customer_id,customer_snapshot,invoice_id,invoice_snapshot,receipt_date,payment_method,payment_reference,applied_amount,withholding_tax_rate,withholding_tax_amount,net_amount,note,sales_person_name,sales_person_title,created_by,updated_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,'transfer',$10,$11,0,0,$11,$12,$13,$14,$15,$15) RETURNING *`, [req.context.company_id, number, invoice.issuer_company_id, invoice.issuer_snapshot, invoice.customer_id, invoice.customer_snapshot, invoice.id, invoiceSnapshot, toIsoDate(claim.claim_date), claim.reference || null, applied.toFixed(2), `อนุมัติจากการแจ้งชำระผ่าน portal`, req.context.display_name, title, req.context.user_id])
        const newPaid = new Decimal(String(invoice.paid_amount)).plus(applied)
        const newStatus = newPaid.gte(owed) ? 'paid' : 'partially_paid'
        await client.query(`UPDATE invoices SET paid_amount=$2,status=$3::invoice_status,version=version+1,updated_by=$4 WHERE id=$1`, [invoice.id, newPaid.toFixed(2), newStatus, req.context.user_id])
        await client.query(`INSERT INTO invoice_status_history(invoice_id,from_status,to_status,note,changed_by) VALUES($1,$2,$3,$4,$5)`, [invoice.id, invoice.status, newStatus, `รับชำระ ${applied.toFixed(2)} บาท (ใบเสร็จ ${number} จาก portal)`, req.context.user_id])
        await client.query(`INSERT INTO receipt_status_history(receipt_id,to_status,note,changed_by) VALUES($1,'issued',$2,$3)`, [receipt.rows[0].id, `ออกใบเสร็จ ${number}`, req.context.user_id])
        await client.query(`UPDATE payment_claims SET status='approved',receipt_id=$2,reviewed_by=$3,reviewed_at=now() WHERE id=$1`, [id, receipt.rows[0].id, req.context.user_id])
        await client.query(`INSERT INTO audit_logs(company_id,user_id,action,entity_type,entity_id,after_data) VALUES($1,$2,'approve_payment_claim','receipt',$3,$4)`, [req.context.company_id, req.context.user_id, receipt.rows[0].id, { claimId: id, receiptNumber: number, applied: applied.toFixed(2) }])
        return { receipt: receipt.rows[0], number }
      })
      res.status(201).json({ data: { claimId: id, status: 'approved', receiptNumber: result.number, receiptId: result.receipt.id } })
    } catch (error) { next(error) }
  })

  // ── Contract pricing + quote follow-up + shareable accept link ─────────────
  app.get('/api/customers/:id/prices', requireMenuAccess('customers'), async (req, res, next) => {
    try {
      const id = uuid.parse(req.params.id)
      const result = await db.query(`SELECT cp.product_id,cp.price,p.sku,p.name,p.unit,p.price catalog_price FROM customer_prices cp JOIN products p ON p.id=cp.product_id WHERE cp.company_id=$1 AND cp.customer_id=$2 ORDER BY p.name`, [req.context.company_id, id])
      res.json({ data: result.rows.map(r => ({ productId: r.product_id, sku: r.sku, name: r.name, unit: r.unit, price: Number(r.price), catalogPrice: r.catalog_price === null ? null : Number(r.catalog_price) })) })
    } catch (error) { next(error) }
  })

  app.post('/api/customers/:id/prices', requireRoles('admin', 'manager'), requireMenuAccess('customers'), async (req, res, next) => {
    try {
      const id = uuid.parse(req.params.id)
      const input = z.object({ productId: z.string().uuid(), price: decimalInput({ name: 'price', scale: 4, min: 0, max: '1000000000000' }) }).parse(req.body)
      const saved = await db.transaction(async client => {
        const customer = await client.query('SELECT id FROM customers WHERE id=$1 AND company_id=$2', [id, req.context.company_id])
        if (!customer.rowCount) throw Object.assign(new Error('ไม่พบข้อมูลลูกค้า'), { status: 404 })
        const product = await client.query('SELECT id FROM products WHERE id=$1 AND company_id=$2', [input.productId, req.context.company_id])
        if (!product.rowCount) throw Object.assign(new Error('ไม่พบสินค้า'), { status: 400, code: 'invalid_reference' })
        const result = await client.query(`INSERT INTO customer_prices(company_id,customer_id,product_id,price,created_by,updated_by) VALUES($1,$2,$3,$4,$5,$5) ON CONFLICT(company_id,customer_id,product_id) DO UPDATE SET price=EXCLUDED.price,updated_by=EXCLUDED.updated_by,updated_at=now() RETURNING *`, [req.context.company_id, id, input.productId, input.price, req.context.user_id])
        return result.rows[0]
      })
      res.status(201).json({ data: { productId: saved.product_id, price: Number(saved.price) } })
    } catch (error) { next(error) }
  })

  app.delete('/api/customers/:id/prices/:productId', requireRoles('admin', 'manager'), requireMenuAccess('customers'), async (req, res, next) => {
    try {
      const id = uuid.parse(req.params.id); const productId = uuid.parse(req.params.productId)
      await db.query('DELETE FROM customer_prices WHERE company_id=$1 AND customer_id=$2 AND product_id=$3', [req.context.company_id, id, productId])
      res.json({ data: { removed: true } })
    } catch (error) { next(error) }
  })

  app.get('/api/reports/quote-followup', requireMenuAccess('reports', 'quotes'), async (req, res, next) => {
    try {
      const days = z.coerce.number().int().min(0).max(365).default(7).parse(req.query.daysBefore ?? 7)
      const result = await db.query(`SELECT ${quotationListColumns('q')},c.name customer_name,q.accepted_at FROM quotations q JOIN customers c ON c.id=q.customer_id
        WHERE q.company_id=$1 AND q.status IN ('approved','sent')
          AND NOT EXISTS (SELECT 1 FROM invoices i WHERE i.source_quotation_id=q.id AND i.status<>'void')
          AND q.valid_until <= current_date + $2::int
        ORDER BY q.valid_until`, [req.context.company_id, days])
      const today = new Date(); today.setUTCHours(0, 0, 0, 0)
      const data = result.rows.map(row => {
        const dto = quoteDto(row)
        const daysToExpiry = Math.floor((new Date(`${toIsoDate(row.valid_until)}T00:00:00.000Z`) - today) / 86400000)
        return { id: dto.id, number: dto.number, customer: dto.customer, total: dto.total, status: dto.status, validUntil: row.valid_until, daysToExpiry, expired: daysToExpiry < 0, accepted: Boolean(row.accepted_at) }
      })
      res.json({ data, count: data.length })
    } catch (error) { next(error) }
  })

  app.post('/api/quotations/:id/share', requireRoles('admin', 'manager', 'sales'), requireMenuAccess('quotes'), async (req, res, next) => {
    try {
      const id = uuid.parse(req.params.id)
      const token = await db.transaction(async client => {
        const q = await client.query('SELECT id,accept_token,created_by FROM quotations WHERE id=$1 AND company_id=$2 FOR UPDATE', [id, req.context.company_id])
        if (!q.rowCount) throw Object.assign(new Error('ไม่พบใบเสนอราคา'), { status: 404 })
        if (req.context.user_role === 'sales' && q.rows[0].created_by !== req.context.user_id) throw Object.assign(new Error('แชร์ได้เฉพาะเอกสารที่ตนเองสร้าง'), { status: 403 })
        if (q.rows[0].accept_token) return q.rows[0].accept_token
        const gen = await client.query('UPDATE quotations SET accept_token=gen_random_uuid() WHERE id=$1 RETURNING accept_token', [id])
        return gen.rows[0].accept_token
      })
      res.json({ data: { token, url: `${config.PUBLIC_BASE_URL || ''}/quote/${token}` } })
    } catch (error) { next(error) }
  })

  app.get('/api/public/quotations/:token', async (req, res, next) => {
    try {
      const token = uuid.parse(req.params.token)
      const header = await db.query(`SELECT q.*,c.name customer_name FROM quotations q JOIN customers c ON c.id=q.customer_id WHERE q.accept_token=$1`, [token])
      if (!header.rowCount) throw Object.assign(new Error('ไม่พบใบเสนอราคา'), { status: 404 })
      const row = header.rows[0]
      const lines = await db.query('SELECT * FROM quotation_items WHERE quotation_id=$1 ORDER BY line_no', [row.id])
      const issuer = await hydrateIssuerSnapshot(db, row.company_id, row.issuer_snapshot)
      res.json({ data: {
        number: row.base_quote_number || row.quote_number, date: row.quote_date, validUntil: row.valid_until, status: row.status, acceptedAt: row.accepted_at,
        customer: row.customer_snapshot || { name: row.customer_name }, issuer,
        lines: lines.rows.map(l => ({ description: l.description, quantity: Number(l.quantity), unit: l.unit, unitPrice: Number(l.unit_price), lineTotal: Number(l.line_total) })),
        subtotal: Number(row.subtotal), discountTotal: Number(row.discount_total), taxRate: Number(row.tax_rate), taxTotal: Number(row.tax_total), grandTotal: Number(row.grand_total),
      } })
    } catch (error) { next(error) }
  })

  app.post('/api/public/quotations/:token/accept', async (req, res, next) => {
    try {
      const token = uuid.parse(req.params.token)
      const result = await db.query(`UPDATE quotations SET accepted_at=coalesce(accepted_at,now()),accepted_via='link' WHERE accept_token=$1 AND status IN ('approved','sent') RETURNING id,accepted_at`, [token])
      if (!result.rowCount) throw Object.assign(new Error('ใบเสนอราคานี้ยังไม่พร้อมให้ยอมรับ (ต้องเป็นสถานะอนุมัติหรือส่งแล้ว)'), { status: 409 })
      await db.query(`INSERT INTO audit_logs(company_id,action,entity_type,entity_id,after_data) SELECT company_id,'accept_quotation','quotation',id,'{"via":"link"}'::jsonb FROM quotations WHERE id=$1`, [result.rows[0].id])
      res.json({ data: { acceptedAt: result.rows[0].accepted_at } })
    } catch (error) { next(error) }
  })

  app.use('/api', (_req, res) => res.status(404).json({ error: 'not_found', message: 'ไม่พบ API ที่เรียกใช้งาน' }))

  if (config.NODE_ENV === 'production') {
    app.use(express.static('dist', {
      maxAge: '1h',
      setHeaders: (res, filePath) => {
        if (filePath.endsWith('index.html')) res.setHeader('Cache-Control', 'no-cache')
      },
    }))
    app.get('/{*splat}', (_req, res) => {
      res.setHeader('Cache-Control', 'no-cache')
      res.sendFile('index.html', { root: 'dist' })
    })
  }

  app.use((error, req, res, _next) => {
    if (error instanceof z.ZodError) return res.status(400).json({ error: 'validation_error', message: 'ข้อมูลไม่ถูกต้อง', details: error.issues })
    if (error.code === '23503') return res.status(400).json({ error: 'invalid_reference', message: 'ข้อมูลที่อ้างอิงไม่มีอยู่ในระบบหรือไม่พร้อมใช้งาน' })
    if (error.code === '23505') return res.status(409).json({ error: 'duplicate_record', message: 'ข้อมูลนี้มีอยู่แล้วในระบบ' })
    if (error.code === '23514') return res.status(400).json({ error: 'financial_integrity_error', message: 'ยอดเอกสารไม่ตรงกับรายการสินค้า' })
    if (error.code === 'P0010') return res.status(409).json({ error: 'accounting_period_closed', message: error.message })
    if (error.code === '22003') return res.status(400).json({ error: 'value_out_of_range', message: 'ตัวเลขที่กรอกเกินขอบเขตที่ระบบรองรับ' })
    // Only errors this code raised deliberately carry a status; anything else is
    // a bug, and its `code`/`name` would hand out PostgreSQL SQLSTATEs or
    // internal exception types.
    const status = error.status || 500
    if (status === 500) {
      req.log?.error({ err: error }, 'Request failed')
      return res.status(500).json({ error: 'internal_error', message: 'เกิดข้อผิดพลาดภายในระบบ' })
    }
    res.status(status).json({ error: error.code || error.name || 'request_failed', message: error.message })
  })
  return app
}
