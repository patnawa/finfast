import Decimal from "decimal.js";

// Keep browser previews on the same decimal/half-up policy as the API. Values
// beyond safe integer cents become NaN instead of being silently rounded by a
// Number fallback; the save guard then refuses the document.
export const satang = (value) => {
  if (value === null || value === undefined || value === "") return 0;
  try {
    const decimal = new Decimal(String(value));
    if (!decimal.isFinite()) return Number.NaN;
    const rounded = decimal.toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
    const cents = rounded.mul(100);
    if (!cents.isInteger() || !cents.abs().lte(Number.MAX_SAFE_INTEGER)) return Number.NaN;
    return rounded.toNumber();
  } catch {
    return Number.NaN;
  }
}

export const money = (value) =>
  new Intl.NumberFormat('th-TH', { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(Number(value === null || value === undefined || value === '' ? 0 : value))

export const shortMoney = (value) =>
  new Intl.NumberFormat('th-TH', { notation: 'compact', maximumFractionDigits: 1 }).format(Number(value === null || value === undefined || value === '' ? 0 : value))

export const thaiDate = (value = new Date()) => {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return '-'
  return new Intl.DateTimeFormat('th-TH', { day: 'numeric', month: 'long', year: 'numeric' }).format(date)
}

export const dateInput = (date = new Date()) => {
  const shifted = new Date(date.getTime() - date.getTimezoneOffset() * 60000)
  return shifted.toISOString().slice(0, 10)
}

export const filterCustomers = (customers = [], query = '', limit = 12) => {
  const normalize = (value) => String(value || '').trim().toLocaleLowerCase('th-TH')
  const compact = (value) => normalize(value).replace(/[\s./()-]/g, '')
  const terms = normalize(query).split(/\s+/).filter(Boolean)
  const matches = terms.length
    ? customers.filter((customer) => {
      const searchable = [
        customer.code,
        customer.sapCardCode,
        customer.name,
        customer.taxId,
        customer.phone,
        customer.email,
        customer.contact,
        customer.address,
      ].map(normalize).join(' ')
      const compactSearchable = compact(searchable)
      return terms.every((term) => searchable.includes(term) || compactSearchable.includes(compact(term)))
    })
    : customers

  return matches.slice(0, Math.max(1, Number(limit) || 12))
}

export const PIPE_LENGTH_OPTIONS = [
  { value: 'piece-6', label: 'ท่อน 6 เมตร', type: 'piece', meters: 6 },
  { value: 'piece-12', label: 'ท่อน 12 เมตร', type: 'piece', meters: 12 },
  { value: 'piece-15', label: 'ท่อน 15 เมตร', type: 'piece', meters: 15 },
  { value: 'piece-custom', label: 'ท่อน — กำหนดเอง', type: 'piece', custom: true },
  { value: 'roll-50', label: 'ม้วน 50 เมตร', type: 'roll', meters: 50 },
  { value: 'roll-100', label: 'ม้วน 100 เมตร', type: 'roll', meters: 100 },
  { value: 'roll-custom', label: 'ม้วน — กำหนดเอง', type: 'roll', custom: true },
]

export const isPipeProduct = (product = {}) =>
  String(product.category || '').trim().startsWith('ท่อ')

export const applyProductLength = (product, selection = {}) => {
  const option = PIPE_LENGTH_OPTIONS.find(({ value }) => value === selection.value)
  if (!option) return product

  const meters = option.custom ? Number(selection.customMeters) : option.meters
  if (!Number.isFinite(meters) || meters <= 0) return product

  const productId = product.productId !== undefined
    ? product.productId
    : /^[0-9a-f]{8}-[0-9a-f-]{27}$/i.test(String(product.id))
      ? product.id
      : null
  const packageLabel = option.type === 'roll' ? 'ม้วน' : 'ท่อน'

  return {
    ...product,
    id: `${product.id}::length:${option.type}-${meters}`,
    productId,
    name: `${product.name} (${packageLabel} ${meters.toLocaleString('th-TH')} เมตร)`,
    pipeLength: { type: option.type, meters },
  }
}

export const PRODUCT_STANDARDS = [
  { value: 'tis', label: 'มอก.' },
  { value: 'pwa', label: 'กปภ.' },
]

export const applyProductStandards = (product, selectedStandards = []) => {
  const standards = PRODUCT_STANDARDS.filter(({ value }) => selectedStandards.includes(value))
  if (!standards.length) return product

  const productId = product.productId !== undefined
    ? product.productId
    : /^[0-9a-f]{8}-[0-9a-f-]{27}$/i.test(String(product.id))
      ? product.id
      : null
  const suffix = standards.map(({ label }) => `(${label})`).join(' ')
  const standardKey = standards.map(({ value }) => value).join('-')

  return {
    ...product,
    id: `${product.id}::standards:${standardKey}`,
    productId,
    name: `${product.name} ${suffix}`,
    standards: standards.map(({ value }) => value),
  }
}

export const bahtText = (amount) => {
  const numberText = ['', 'หนึ่ง', 'สอง', 'สาม', 'สี่', 'ห้า', 'หก', 'เจ็ด', 'แปด', 'เก้า']
  const unitText = ['', 'สิบ', 'ร้อย', 'พัน', 'หมื่น', 'แสน']
  const readSix = (number) => {
    const digits = String(Math.floor(number)).split('').reverse()
    let text = ''
    digits.forEach((digit, position) => {
      const value = Number(digit)
      if (!value) return
      if (position === 1 && value === 1) text = `สิบ${text}`
      else if (position === 1 && value === 2) text = `ยี่สิบ${text}`
      else if (position === 0 && value === 1 && digits.length > 1) text = `เอ็ด${text}`
      else text = `${numberText[value]}${unitText[position]}${text}`
    })
    return text
  }
  const readNumber = (number) => {
    if (number >= 1_000_000) {
      const millions = Math.floor(number / 1_000_000)
      const rest = number % 1_000_000
      return `${readNumber(millions)}ล้าน${rest ? readSix(rest) : ''}`
    }
    return readSix(number)
  }
  const amountNumber = Number(amount === null || amount === undefined || amount === "" ? 0 : amount)
  if (!Number.isFinite(amountNumber)) return 'ข้อมูลจำนวนเงินไม่ถูกต้อง'
  const fixed = amountNumber.toFixed(2)
  const [baht, satang] = fixed.split('.').map(Number)
  if (!baht && !satang) return 'ศูนย์บาทถ้วน'
  return `${baht ? `${readNumber(baht)}บาท` : ''}${satang ? `${readNumber(satang)}สตางค์` : 'ถ้วน'}`
}
