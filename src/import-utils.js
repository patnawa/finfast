export const firstSheetMatrix = workbookData => {
  if (!Array.isArray(workbookData)) return []
  return workbookData[0]?.data && Array.isArray(workbookData[0].data) ? workbookData[0].data : workbookData
}

export const parseCsv = text => {
  const rows = []
  let row = [], value = '', quoted = false
  for (let index = 0; index < String(text).length; index++) {
    const char = text[index]
    if (char === '"' && quoted && text[index + 1] === '"') { value += '"'; index++ }
    else if (char === '"') quoted = !quoted
    else if (char === ',' && !quoted) { row.push(value.trim()); value = '' }
    else if ((char === '\n' || char === '\r') && !quoted) {
      if (char === '\r' && text[index + 1] === '\n') index++
      row.push(value.trim()); value = ''
      if (row.some(Boolean)) rows.push(row)
      row = []
    } else value += char
  }
  row.push(value.trim())
  if (row.some(Boolean)) rows.push(row)
  if (!rows.length) return []
  const headers = rows[0].map(header => header.replace(/^\uFEFF/, '').trim())
  return rows.slice(1).map(values => Object.fromEntries(headers.map((header, index) => [header, values[index] ?? ''])))
}

// Generic fallback for price lists exported as PDF or Word text. A product line
// must end with a numeric price, avoiding accidental import of headings/pages.
export const parseTextProductLines = (lines, prefix = 'DOC') => lines.map((rawLine, index) => {
  const line = String(rawLine || '').replace(/\s+/g, ' ').trim()
  const match = line.match(/^(.+?)\s+(?:฿\s*)?([0-9][0-9,]*(?:\.\d{1,2})?)$/)
  if (!match) return null
  const price = Number(match[2].replace(/,/g, ''))
  const name = match[1].trim()
  if (name.length < 2 || !Number.isFinite(price)) return null
  return {
    sku: `${prefix}-${String(index + 1).padStart(4, '0')}`,
    sapItemCode: null,
    name,
    family: 'สินค้านำเข้า',
    category: 'สินค้าอื่น ๆ',
    size: '-', pn: '-', thickness: '-', unit: 'ชิ้น', price,
  }
}).filter(Boolean)

export const normalizeProductRows = rows => rows.map((row, index) => {
  const fields = Object.fromEntries(Object.entries(row).map(([key, value]) => [String(key).trim().toLowerCase().replace(/\s+/g, ''), value]))
  const pick = (...keys) => keys.map(key => fields[String(key).trim().toLowerCase().replace(/\s+/g, '')]).find(value => value !== undefined && value !== null && String(value).trim() !== '')
  const rawPrice = pick('Price', 'ราคา', 'ราคา/หน่วย', 'UnitPrice')
  const price = rawPrice === undefined || rawPrice === null || String(rawPrice).trim() === ''
    ? null
    : typeof rawPrice === 'number' ? rawPrice : Number(String(rawPrice).replace(/[,฿\s]/g, ''))
  return {
    sku: String(pick('SKU', 'รหัสสินค้า', 'รหัส') || `NEW-${index + 1}`).trim().toUpperCase(),
    sapItemCode: String(pick('SAPItemCode', 'SAP Item Code', 'รหัส SAP') || '').trim() || null,
    name: String(pick('Name', 'ชื่อสินค้า', 'รายการ', 'สินค้า') || '').trim(),
    family: String(pick('Family', 'กลุ่มสินค้า') || 'สินค้านำเข้า').trim(),
    category: String(pick('Category', 'หมวดหมู่') || 'สินค้าอื่น ๆ').trim(),
    size: String(pick('Size', 'ขนาด') || '-').trim(),
    pn: String(pick('PN', 'แรงดัน') || '-').trim(),
    thickness: String(pick('Thickness', 'ความหนา') || '-').trim(),
    unit: String(pick('Unit', 'หน่วย') || 'ชิ้น').trim(),
    price,
  }
}).filter(row => row.name && (row.price === null || (Number.isFinite(row.price) && row.price >= 0)))
