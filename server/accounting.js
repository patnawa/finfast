// Accounting helpers shared by the API: Thai tax-ID validation, a minimal Thai
// chart of accounts, and a double-entry journal builder used by the GL export.
import Decimal from 'decimal.js'

// Thai Taxpayer Identification Number (เลขประจำตัวผู้เสียภาษี) — 13 digits with a
// mod-11 check digit. Foreign or legacy identifiers that are not 13 digits are
// left alone (returned valid) so overseas suppliers are not blocked; only a
// 13-digit value with a wrong check digit is rejected, which is the common
// data-entry error that would corrupt a ภ.พ.30 buyer line.
export function isValidThaiTaxId(taxId) {
  const value = String(taxId ?? '').trim()
  if (value === '') return { valid: true, checked: false }
  const digits = value.replace(/[\s-]/g, '')
  if (!/^\d{13}$/.test(digits)) return { valid: true, checked: false }
  let sum = 0
  for (let i = 0; i < 12; i += 1) sum += Number(digits[i]) * (13 - i)
  const check = (11 - (sum % 11)) % 10
  return { valid: check === Number(digits[12]), checked: true }
}

export function assertThaiTaxId(taxId, label = 'เลขประจำตัวผู้เสียภาษี') {
  const result = isValidThaiTaxId(taxId)
  if (!result.valid) {
    throw Object.assign(new Error(`${label}ไม่ถูกต้อง (เลข 13 หลักไม่ผ่านการตรวจสอบ)`), { status: 400, code: 'invalid_tax_id' })
  }
  return result
}

// Minimal Thai chart of accounts for the journal export. Codes follow the common
// SME layout so the CSV posts cleanly into FlowAccount / PEAK / Express.
export const ACCOUNTS = {
  cash: { code: '1010', name: 'เงินสดและเงินฝากธนาคาร' },
  inputVat: { code: '1140', name: 'ภาษีซื้อ' },
  ar: { code: '1150', name: 'ลูกหนี้การค้า' },
  whtPrepaid: { code: '1160', name: 'ภาษีเงินได้ถูกหัก ณ ที่จ่าย' },
  ap: { code: '2110', name: 'เจ้าหนี้การค้า' },
  outputVat: { code: '2130', name: 'ภาษีขาย' },
  whtPayable: { code: '2140', name: 'ภาษีหัก ณ ที่จ่ายรอนำส่ง' },
  revenue: { code: '4100', name: 'รายได้จากการขาย/บริการ' },
  purchases: { code: '5100', name: 'ซื้อสินค้า/ค่าใช้จ่าย' },
}

const d = value => new Decimal(value ?? 0)
const money = value => d(value).toDecimalPlaces(2).toFixed(2)

// Turn source documents (already footed by the database) into balanced journal
// lines. Every entry's debits equal its credits. Amounts arrive as numeric
// strings/numbers; Decimal keeps the arithmetic exact.
export function buildGeneralJournal({ invoices = [], notes = [], receipts = [], bills = [], whts = [] }) {
  const lines = []
  const push = (entry, account, side, amount, extra = {}) => {
    if (d(amount).isZero()) return
    lines.push({
      date: entry.date,
      docType: entry.docType,
      docNumber: entry.docNumber,
      accountCode: account.code,
      accountName: account.name,
      debit: side === 'debit' ? money(amount) : '0.00',
      credit: side === 'credit' ? money(amount) : '0.00',
      description: entry.description || '',
      party: entry.party || '',
      partyTaxId: entry.partyTaxId || '',
      ...extra,
    })
  }

  for (const inv of invoices) {
    const grand = d(inv.grand_total)
    const vat = d(inv.tax_total)
    const revenue = grand.minus(vat)
    const entry = { date: inv.tax_date, docType: 'invoice', docNumber: inv.invoice_number, description: 'ขายสินค้า/บริการ', party: inv.party_name, partyTaxId: inv.party_tax_id }
    push(entry, ACCOUNTS.ar, 'debit', grand)
    push(entry, ACCOUNTS.revenue, 'credit', revenue)
    push(entry, ACCOUNTS.outputVat, 'credit', vat)
  }

  for (const note of notes) {
    const grand = d(note.grand_total)
    const vat = d(note.tax_total)
    const revenue = grand.minus(vat)
    const isCredit = note.note_type === 'credit'
    const entry = { date: note.tax_date, docType: note.note_type === 'credit' ? 'credit_note' : 'debit_note', docNumber: note.note_number, description: isCredit ? 'ใบลดหนี้' : 'ใบเพิ่มหนี้', party: note.party_name, partyTaxId: note.party_tax_id }
    // A debit note behaves like an invoice; a credit note reverses it.
    push(entry, ACCOUNTS.ar, isCredit ? 'credit' : 'debit', grand)
    push(entry, ACCOUNTS.revenue, isCredit ? 'debit' : 'credit', revenue)
    push(entry, ACCOUNTS.outputVat, isCredit ? 'debit' : 'credit', vat)
  }

  for (const receipt of receipts) {
    const applied = d(receipt.applied_amount)
    const wht = d(receipt.withholding_tax_amount)
    const net = applied.minus(wht)
    const entry = { date: receipt.receipt_date, docType: 'receipt', docNumber: receipt.receipt_number, description: 'รับชำระเงิน', party: receipt.party_name, partyTaxId: receipt.party_tax_id }
    push(entry, ACCOUNTS.cash, 'debit', net)
    push(entry, ACCOUNTS.whtPrepaid, 'debit', wht)
    push(entry, ACCOUNTS.ar, 'credit', applied)
  }

  for (const bill of bills) {
    const grand = d(bill.grand_total)
    const vat = d(bill.tax_total)
    const base = grand.minus(vat)
    const entry = { date: bill.bill_date, docType: 'supplier_bill', docNumber: bill.bill_number, description: 'ซื้อสินค้า/ค่าใช้จ่าย', party: bill.party_name, partyTaxId: bill.party_tax_id }
    push(entry, ACCOUNTS.purchases, 'debit', base)
    push(entry, ACCOUNTS.inputVat, 'debit', vat)
    push(entry, ACCOUNTS.ap, 'credit', grand)
  }

  for (const wht of whts) {
    const amount = d(wht.wht_amount)
    const entry = { date: wht.cert_date, docType: 'wht_cert', docNumber: wht.cert_number, description: `หัก ณ ที่จ่าย ${wht.income_type || ''}`.trim(), party: wht.party_name, partyTaxId: wht.party_tax_id }
    push(entry, ACCOUNTS.ap, 'debit', amount)
    push(entry, ACCOUNTS.whtPayable, 'credit', amount)
  }

  lines.sort((a, b) => {
    const da = String(a.date || ''); const db = String(b.date || '')
    if (da !== db) return da < db ? -1 : 1
    return String(a.docNumber || '') < String(b.docNumber || '') ? -1 : 1
  })
  return lines
}

const csvCell = value => {
  const text = value === null || value === undefined ? '' : String(value)
  return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text
}

export function journalToCsv(lines) {
  const header = ['วันที่', 'ประเภทเอกสาร', 'เลขที่เอกสาร', 'รหัสบัญชี', 'ชื่อบัญชี', 'เดบิต', 'เครดิต', 'คำอธิบาย', 'คู่ค้า', 'เลขผู้เสียภาษี']
  const rows = lines.map(line => [
    String(line.date || '').slice(0, 10), line.docType, line.docNumber, line.accountCode, line.accountName,
    line.debit, line.credit, line.description, line.party, line.partyTaxId,
  ])
  return '﻿' + [header, ...rows].map(row => row.map(csvCell).join(',')).join('\r\n') + '\r\n'
}
