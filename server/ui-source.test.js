import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import {
  applyProductLength,
  applyProductStandards,
  bahtText,
  filterCustomers,
  isPipeProduct,
  money,
  satang,
} from '../src/utils.js'
import { quotationPdfFilename } from '../src/pdf.js'
import { calculateQuoteTotals } from './calculations.js'

test('satang() rounds half-up on the decimal value', () => {
  assert.equal(satang(2.675), 2.68)
  assert.equal(satang(1.005), 1.01)
  assert.equal(satang(0.125), 0.13)
  assert.equal(satang(0), 0)
  assert.equal(satang(null), 0)
  assert.equal(satang('12.344'), 12.34)
  // Why this helper exists, pinned as executable notes:
  // 1. an unrounded total is printed differently by the two formatters the
  //    document uses side by side — this is the satang the users saw,
  assert.equal((2.675).toFixed(2), '2.67')
  assert.equal(money(2.675), '2.68')
  // 2. and the obvious fix is wrong: 1.005 * 100 is 100.49999999999999.
  assert.equal(Math.round(1.005 * 100) / 100, 1)
  // Rounding first makes both formatters agree, and matches the server.
  assert.equal(money(satang(2.675)), '2.68')
  assert.equal(satang(2.675).toFixed(2), '2.68')
})

test('the quote builder rounds its totals to satang like the server does', async () => {
  const source = await fs.readFile(new URL('../src/App.jsx', import.meta.url), 'utf8')
  assert.match(source, /const amount = satang\(subtotal - discount \+ shippingAmount\)/)
  assert.match(source, /const vat = quote\.taxInclusive/)
  assert.match(source, /satang\(beforeVat \* \(quote\.vat \/ 100\)\)/)
  assert.match(source, /const total = quote\.taxInclusive \? amount : satang\(beforeVat \+ vat\)/)
  assert.doesNotMatch(source, /const total = beforeVat \+ vat;/)
})

test('shipping can be selected from the master table or entered directly on a quote', async () => {
  const source = await fs.readFile(new URL('../src/App.jsx', import.meta.url), 'utf8')
  const builder = source.slice(source.indexOf('function QuoteBuilder'), source.indexOf('function ProductPicker'))
  assert.match(source, /sales:\s*\[[^\]]*"shipping"/s)
  assert.match(builder, /กำหนดชื่อและราคาค่าขนส่งเอง/)
  assert.match(builder, /customShipping:/)
  assert.match(builder, /quote-shipping-control/)
})

test('the printed amount and the baht text on a draft never disagree', () => {
  // The builder used to hand raw floats to both: money() rounds the decimal value
  // half-up while bahtText()'s toFixed(2) rounds the binary double, so a document
  // could read ฿2.68 directly above "สองบาทหกสิบเจ็ดสตางค์".
  for (const [quantity, unitPrice, taxRate] of [
    [1, 2.5, 7], [1, 0.125, 7], [3, 10.01, 7], [8600, 28, 7], [7, 1.0005, 7],
  ]) {
    const beforeVat = satang(satang(quantity * unitPrice))
    const total = satang(beforeVat + satang(beforeVat * (taxRate / 100)))
    const spoken = bahtText(total)
    const printed = money(total)
    const [baht, sa] = total.toFixed(2).split('.')
    assert.equal(printed, new Intl.NumberFormat('th-TH', { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(total))
    assert.ok(
      sa === '00' ? spoken.endsWith('ถ้วน') : spoken.includes('สตางค์'),
      `${quantity} x ${unitPrice}: ${printed} vs ${spoken}`,
    )
    // and the figure the preview shows is the one the server will store
    const stored = calculateQuoteTotals([{ description: 'x', quantity, unitPrice, discountPercent: 0 }], taxRate)
    assert.equal(total, stored.grandTotal, `preview total must match the stored grand total for ${quantity} x ${unitPrice}`)
    assert.equal(Number(baht) >= 0, true)
  }
})

test('quotation PDF filenames are safe for mobile downloads', () => {
  assert.equal(
    quotationPdfFilename('QT/26:001 Rev.1'),
    'Quotation-QT-26-001 Rev.1.pdf',
  )
})

test('selected product standards become distinct quotation descriptions', () => {
  const product = {
    id: '9cd648f1-c95b-45c4-989e-a921e1215078',
    name: 'ท่อ HDPE PE100 110 มม. PN10',
  }
  const standardized = applyProductStandards(product, ['pwa', 'tis'])

  assert.equal(standardized.productId, product.id)
  assert.equal(standardized.name, 'ท่อ HDPE PE100 110 มม. PN10 (มอก.) (กปภ.)')
  assert.equal(standardized.id, `${product.id}::standards:tis-pwa`)
  assert.deepEqual(standardized.standards, ['tis', 'pwa'])
  assert.strictEqual(applyProductStandards(product, []), product)
})

test('quotation customer search accepts names, codes, tax ids, and compact phone numbers', () => {
  const customers = [
    { code: 'C-001', name: 'บริษัท ตัวอย่าง จำกัด', taxId: '0123456789012', phone: '02-123-4567' },
    { code: 'C-002', name: 'ร้านทดสอบ', taxId: '9876543210000', phone: '081-999-0000' },
  ]

  assert.equal(filterCustomers(customers, 'ตัวอย่าง')[0].code, 'C-001')
  assert.equal(filterCustomers(customers, 'C-002')[0].name, 'ร้านทดสอบ')
  assert.equal(filterCustomers(customers, '0123456789012')[0].code, 'C-001')
  assert.equal(filterCustomers(customers, '021234567')[0].code, 'C-001')
})

test('pipe length selections become distinct quotation descriptions', () => {
  const product = {
    id: '9cd648f1-c95b-45c4-989e-a921e1215078',
    category: 'ท่อ HDPE',
    name: 'ท่อ HDPE PE100 110 มม. PN10',
  }
  const configured = applyProductLength(product, { value: 'roll-custom', customMeters: '75' })

  assert.equal(isPipeProduct(product), true)
  assert.equal(isPipeProduct({ ...product, category: 'ข้อต่อ HDPE' }), false)
  assert.equal(configured.productId, product.id)
  assert.equal(configured.name, 'ท่อ HDPE PE100 110 มม. PN10 (ม้วน 75 เมตร)')
  assert.equal(configured.id, `${product.id}::length:roll-75`)
})

test('product picker previews the configured description before adding a line', async () => {
  const source = await fs.readFile(new URL('../src/App.jsx', import.meta.url), 'utf8')
  const picker = source.slice(source.indexOf('function ProductPicker'), source.indexOf('function QuotePreview'))

  assert.match(picker, /const configuredProduct = configureCatalogProduct\(product\)/)
  assert.match(picker, /รายละเอียดที่จะเพิ่ม/)
  assert.match(picker, /<strong>\{configuredProduct\.name\}<\/strong>/)
  assert.match(picker, /aria-live="polite"/)
})

test('sidebar does not display a hard-coded quotation count', async () => {
  const source = await fs.readFile(new URL('../src/components.jsx', import.meta.url), 'utf8')
  assert.doesNotMatch(source, /id\s*===\s*['"]quotes['"][\s\S]{0,120}<b>\s*3\s*<\/b>/)
})

test('quotation and user UI keep API state stable and prevent duplicate saves', async () => {
  const source = await fs.readFile(new URL('../src/App.jsx', import.meta.url), 'utf8')
  assert.match(source, /setQuotes\(quoteData\.value\.data\)/)
  assert.match(source, /const \[quotes, setQuotes\] = useState\(\[\]\)/)
  assert.doesNotMatch(source, /seededQuotes/)
  assert.match(source, /if \(saving\) return/)
  assert.match(source, /\}, \[backendOnline, search\]\)/)
  assert.doesNotMatch(source, /ข้อมูลจะถูกบันทึกในอุปกรณ์นี้โดยอัตโนมัติ/)
})

test('saved drafts, customer selection, approvals, and imports use durable workflows', async () => {
  const source = await fs.readFile(new URL('../src/App.jsx', import.meta.url), 'utf8')
  const importSource = await fs.readFile(new URL('../src/pages/ImportCenter.jsx', import.meta.url), 'utf8')

  assert.match(source, /quotationDetailToEditor/)
  assert.match(source, /const editDraft = async/)
  assert.match(source, /เปิดแก้ไข/)
  assert.match(source, /if \(!customer\?\.id\)/)
  assert.match(source, /onSelect\(\{ \.\.\.initialCustomer, name: nextQuery \}\)/)
  assert.match(source, /quotationDetailToPreview/)
  assert.match(source, /ตรวจเอกสาร/)
  assert.match(source, /Promise\.allSettled/)
  assert.match(source, /setTimeout\(bootstrap, 10000\)/)
  assert.match(importSource, /reviewConfirmed/)
  assert.match(importSource, /duplicateSkus/)
  assert.match(importSource, /REVIEW_PAGE_SIZE = 50/)
  assert.doesNotMatch(source, /setCatalog\(\(current\) => \[\.\.\.current, \.\.\.custom\]\)/)
})

test('quotation creators can explicitly bypass approval for one document with an audit trail', async () => {
  const source = await fs.readFile(new URL('../src/App.jsx', import.meta.url), 'utf8')
  const apiSource = await fs.readFile(new URL('../src/api.js', import.meta.url), 'utf8')
  const builder = source.slice(source.indexOf('function QuoteBuilder'), source.indexOf('function ProductPicker'))

  assert.match(builder, /const \[skipApproval, setSkipApproval\]/)
  assert.match(builder, /user\?\.canBypassQuotationApproval/)
  assert.match(builder, /ให้ผู้จัดทำตัดสินใจใบนี้/)
  assert.match(builder, /skipApproval,/)
  assert.match(builder, /onSubmitApproval\(savedQuote\.id, \{ skipApproval \}\)/)
  assert.match(source, /self_approve_quotation: "ผู้จัดทำยืนยันเอกสารเอง"/)
  assert.match(apiSource, /submitQuotation: \(id, options = \{\}\)/)
  assert.match(source, /สิทธิ์ข้ามการอนุมัติรายใบ/)
  assert.match(source, /canBypassQuotationApproval: Boolean\(user\.canBypassQuotationApproval\)/)
})

test('mobile quotation and import rows use touch-friendly card layouts', async () => {
  const appSource = await fs.readFile(new URL('../src/App.jsx', import.meta.url), 'utf8')
  const importSource = await fs.readFile(new URL('../src/pages/ImportCenter.jsx', import.meta.url), 'utf8')
  const styles = await fs.readFile(new URL('../src/styles.css', import.meta.url), 'utf8')

  assert.match(appSource, /data-label="จำนวนเงิน"/)
  assert.match(importSource, /data-label="ราคา"/)
  assert.match(styles, /\.line-table thead \{ display:none; \}/)
  assert.match(styles, /\.import-review-table thead \{ display:none; \}/)
  assert.match(styles, /env\(safe-area-inset-bottom\)/)
  assert.match(styles, /min-height:44px/)
})

test('quotation preview prints discount between unit price and amount', async () => {
  const source = await fs.readFile(new URL('../src/App.jsx', import.meta.url), 'utf8')
  const preview = source.slice(source.indexOf('function QuotePreview'), source.indexOf('function CustomerDirectory'))
  const unitPriceHeader = preview.indexOf('<small>Unit Price</small>')
  const discountHeader = preview.indexOf('<small>Discount (%)</small>')
  const amountHeader = preview.indexOf('<small>Amount</small>')

  assert.ok(unitPriceHeader >= 0 && unitPriceHeader < discountHeader)
  assert.ok(discountHeader < amountHeader)
  // The document prints the negotiated chain ("50%+3%+3%"), not a single scalar.
  assert.match(preview, /formatDiscountSteps\(line\.discountSteps\)/)
  assert.doesNotMatch(preview, /Number\(line\.discount \|\| 0\)/)
  assert.match(preview, /colSpan="7"/)
})

test('multi-page quotations reserve page space and repeat the company header', async () => {
  const source = await fs.readFile(new URL('../src/App.jsx', import.meta.url), 'utf8')
  const pdfSource = await fs.readFile(new URL('../src/pdf.js', import.meta.url), 'utf8')
  const styles = await fs.readFile(new URL('../src/styles.css', import.meta.url), 'utf8')
  const preview = source.slice(source.indexOf('function QuotePreview'), source.indexOf('function CustomerDirectory'))

  assert.match(preview, /paginateQuotationLines\(lines/)
  assert.match(preview, /paperPages\.map\(\(page\) =>/)
  assert.match(preview, /data-pdf-page/)
  assert.match(preview, /page\.isLast &&/)
  assert.match(preview, /className="paper-header"/)
  assert.match(preview, /หน้า \{page\.pageNumber\}\/\{paperPages\.length\}/)
  assert.match(styles, /\.quotation-paper \{[^}]*height:1123px/s)
  assert.match(styles, /\.quotation-page \+ \.quotation-page \{ margin-top:24px/)
  assert.match(styles, /\.pdf-rendering \.quotation-page \+ \.quotation-page \{ margin-top:0/)
  assert.match(pdfSource, /element\.classList\.add\("pdf-rendering"\)/)
  assert.match(pdfSource, /pagebreak: \{ mode: \["legacy"\] \}/)
})

test('import UI does not claim that arbitrary PDFs are imported into inventory', async () => {
  const appSource = await fs.readFile(new URL('../src/App.jsx', import.meta.url), 'utf8')
  const importSource = await fs.readFile(new URL('../src/pages/ImportCenter.jsx', import.meta.url), 'utf8')
  const componentSource = await fs.readFile(new URL('../src/components.jsx', import.meta.url), 'utf8')
  assert.doesNotMatch(importSource, /นำเข้าข้อมูลจาก PDF และ Microsoft Office/)
  assert.doesNotMatch(importSource, /<small>PDF, Excel, CSV, Word<\/small>/)
  assert.doesNotMatch(componentSource, /รองรับ PDF และ Microsoft Office/)
  assert.match(importSource, /อ่านตรวจสอบ PDF/)
  assert.match(appSource, /lazy\(\(\) => import\("\.\/pages\/ImportCenter\.jsx"\)\)/)
})

test('quotation history exposes the next workflow actions', async () => {
  const source = await fs.readFile(new URL('../src/App.jsx', import.meta.url), 'utf8')
  assert.match(source, /transitionQuote\(quote, ["']sent["']\)/)
  assert.doesNotMatch(source, /transitionQuote\(quote, ["']draft["']\)/)
  assert.match(source, /สร้าง Revision เพื่อแก้ไข/)
  assert.match(source, /createQuotationRevision/)
  assert.match(source, /สถานะ \/ ผลอนุมัติ/)
  assert.match(source, /อนุมัติโดย/)
  assert.match(source, /latestApprovalNote/)
  assert.match(source, /openApprovedDocument/)
  assert.match(source, /ดาวน์โหลด \/ แชร์ PDF/)
  assert.match(source, /ยืนยันว่าส่งแล้ว/)
  assert.match(source, /Audit log ทุกการดำเนินการ/)
  assert.match(source, /print_or_save_pdf/)
  assert.match(source, /createQuotationPdf/)
  assert.match(source, /navigator\.canShare/)
  assert.match(source, /navigator\.share\(\{ files: \[pdfAsset\.file\] \}\)/)
  assert.match(source, /pdfFileToBase64/)
  assert.match(source, /api\.createPdfDownload/)
  assert.match(source, /href=\{pdfAsset\.downloadUrl\}/)
  assert.match(source, /download=\{pdfAsset\.downloadFilename\}/)
  assert.match(source, /triggerFileDownload\(asset\.downloadUrl, asset\.downloadFilename\)/)
  assert.match(source, /downloadPdfToDevice\(asset\)/)
  assert.match(source, /\.toBlob\(\)/)
  assert.match(source, /api\.createXlsxDownload/)
  assert.match(source, /triggerFileDownload/)
  assert.doesNotMatch(source, /downloadInHiddenFrame|downloadFrameRef/)
  assert.match(source, /ดาวน์โหลด Excel \(\.xlsx\)/)
  assert.match(source, /preview-excel-button/)
  assert.match(source, /buildQuotationWorkbook/)
  assert.match(source, /quotationWorkbookLogo/)
  assert.match(source, /cacheQuotationPdf/)
  assert.match(source, /getCachedQuotationPdf/)
  assert.match(source, /บันทึก PDF ลงเครื่อง/)
  assert.match(source, /ดู PDF ใน Browser/)
  assert.match(source, /openQuoteFromDashboard/)
  assert.match(source, /ดูรายละเอียดเอกสาร/)
  assert.match(source, /focusedQuoteId/)
  assert.match(source, /AuditLogCenter/)
  assert.match(source, /Export Excel/)
  assert.match(source, /logAuditExport/)
  assert.match(source, /window\.history\.pushState/)
  assert.match(source, /window\.history\.replaceState/)
  assert.match(source, /addEventListener\(["']popstate["']/)
  assert.match(source, /window\.location\.hash/)
  assert.match(source, /ผู้ใช้ออนไลน์/)
  assert.match(source, /Revision ล่าสุด/)
  assert.match(source, /currentUser\.role === ["']admin["']/)
  assert.match(source, /account-state.*offline/)
})

test('viewer can open customer directory without mutation controls', async () => {
  const source = await fs.readFile(new URL('../src/App.jsx', import.meta.url), 'utf8')
  assert.match(source, /viewer:\s*\["dashboard",\s*"customers",\s*"catalog",\s*"history"\]/)
  assert.match(source, /const canEdit = \["admin", "manager", "sales"\]\.includes\(currentUser\?\.role\)/)
  assert.match(source, /\{canEdit && \(/)
  const customerDirectory = source.slice(source.indexOf('function CustomerDirectory'), source.indexOf('function ProductCatalog'))
  assert.doesNotMatch(customerDirectory, /page === "audit"/)
})

test('sidebar menu permissions are assigned per user and enforced by the API', async () => {
  const appSource = await fs.readFile(new URL('../src/App.jsx', import.meta.url), 'utf8')
  const componentSource = await fs.readFile(new URL('../src/components.jsx', import.meta.url), 'utf8')
  const serverSource = await fs.readFile(new URL('./app.js', import.meta.url), 'utf8')
  assert.match(appSource, /สิทธิ์เมนูด้านข้าง/)
  assert.match(appSource, /form.allowedPages.includes\(id\)/)
  assert.match(appSource, /pagesForUser\(currentUser\)/)
  assert.match(componentSource, /export const allNavItems/)
  assert.match(componentSource, /systemNavItems.filter/)
  assert.match(serverSource, /const requireMenuAccess =/)
  assert.match(serverSource, /menu_access_denied/)
  assert.match(serverSource, /menu_permissions/)
})

test('the quotation editor hides approval controls when approvals are switched off', async () => {
  const source = await fs.readFile(new URL('../src/App.jsx', import.meta.url), 'utf8')

  // The switch must reach the editor, not just the approvals admin page.
  assert.match(source, /approvalPolicy=\{company\?\.approvalPolicy\}/)
  assert.match(source, /const approvalsEnabled = Boolean\(approvalPolicy\?\.enabled\)/)

  // The bypass toggle needs both the company switch and the per-user right;
  // before this it rendered on the permission alone.
  assert.match(source, /const showBypassToggle =\s*\n?\s*approvalsEnabled && Boolean\(user\?\.canBypassQuotationApproval\)/)
  assert.match(source, /\{showBypassToggle && \(/)
  assert.doesNotMatch(source, /\{user\?\.canBypassQuotationApproval && \(\s*\n\s*<label className=\{`quote-approval-bypass/)

  // A document that cannot be queued must not say it is being sent for approval.
  assert.match(source, /!approvalsEnabled\s*\n?\s*\?\s*"ยืนยันเอกสาร"/)
  assert.match(source, /ระบบอนุมัติปิดอยู่ เอกสารจะถูกยืนยันทันทีเมื่อกดส่ง/)
})

test('quoting an off-catalog price needs a right only an admin can grant', async () => {
  const source = await fs.readFile(new URL('./app.js', import.meta.url), 'utf8')
  const guard = source.slice(source.indexOf('const validateQuoteProducts'), source.indexOf('const canonicalizeQuoteLines'))

  // The gate itself.
  assert.match(guard, /const canOverridePrice = \['admin', 'manager'\]\.includes\(context\.user_role\) \|\| Boolean\(context\.can_manage_products\)/)
  assert.match(guard, /if \(differsFromCatalog && !canOverridePrice\)/)
  assert.match(guard, /status: 403, code: 'price_override_required'/)

  // A missing effective price (no catalog or contract price) is an override too,
  // not a free pass. Contract pricing makes the customer's price the effective one.
  assert.match(guard, /effectivePrice === null \|\| !requestedPrice\.eq\(effectivePrice\)/)

  // The permitted path must not additionally demand a reason string: no UI
  // sends one, so requiring it blocked every off-catalog quotation.
  assert.doesNotMatch(guard, /!line\.priceOverrideReason/)

  // can_manage_products is settable by admins only.
  assert.match(source, /user_role !== 'admin'[\s\S]{0,400}?canManageProducts/)
})
