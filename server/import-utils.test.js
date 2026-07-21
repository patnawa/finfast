import test from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import readXlsxFile from 'read-excel-file/node'
import mammoth from 'mammoth'
import JSZip from 'jszip'
import { firstSheetMatrix, normalizeProductRows, parseCsv, parseTextProductLines } from '../src/import-utils.js'

test('reads the first worksheet from current and legacy read-excel-file results', () => {
  const matrix = [['SKU', 'Name', 'Price'], ['A-001', 'สินค้า A', 100]]
  assert.deepEqual(firstSheetMatrix([{ sheet: 'Products', data: matrix }]), matrix)
  assert.deepEqual(firstSheetMatrix(matrix), matrix)
})

test('normalizes Excel product columns and formatted prices', () => {
  const rows = normalizeProductRows([{
    SKU: 'excel-001', 'SAP Item Code': 'SAP-001', Name: 'สินค้า Excel', Family: 'ท่อ',
    Category: 'HDPE', Size: '25 มม.', PN: 'PN10', Thickness: '2.5 มม.', Unit: 'ชิ้น', Price: '฿1,250.50',
  }])
  assert.deepEqual(rows, [{
    sku: 'EXCEL-001', sapItemCode: 'SAP-001', name: 'สินค้า Excel', family: 'ท่อ', category: 'HDPE',
    size: '25 มม.', pn: 'PN10', thickness: '2.5 มม.', unit: 'ชิ้น', price: 1250.5,
  }])
  assert.deepEqual(normalizeProductRows([{ SKU: 'EMPTY', Price: 100 }]), [])
  assert.deepEqual(normalizeProductRows([{ SKU: 'NO-PRICE', Name: 'สินค้ายังไม่มีราคา', Unit: 'ชิ้น', Price: '' }]), [{
    sku: 'NO-PRICE', sapItemCode: null, name: 'สินค้ายังไม่มีราคา', family: 'สินค้านำเข้า', category: 'สินค้าอื่น ๆ',
    size: '-', pn: '-', thickness: '-', unit: 'ชิ้น', price: null,
  }])
})

test('bundled Excel template is readable and has stable import headers', async () => {
  const workbookData = await readXlsxFile(fileURLToPath(new URL('../public/templates/Finfast_Product_Import_Template.xlsx', import.meta.url)))
  const matrix = firstSheetMatrix(workbookData)
  assert.deepEqual(matrix[0], ['SKU', 'SAPItemCode', 'Name', 'Family', 'Category', 'Size', 'PN', 'Thickness', 'Unit', 'Price'])
})

test('parses UTF-8 CSV including quoted commas and escaped quotes', () => {
  const rows = parseCsv('\uFEFFSKU,Name,Price\r\nA-1,"Valve, blue","1,250.50"\r\nA-2,"Pipe ""premium""",99')
  assert.deepEqual(rows, [
    { SKU: 'A-1', Name: 'Valve, blue', Price: '1,250.50' },
    { SKU: 'A-2', Name: 'Pipe "premium"', Price: '99' },
  ])
  assert.equal(normalizeProductRows(rows).length, 2)
})

test('extracts importable products from Word-style text lines safely', () => {
  assert.deepEqual(parseTextProductLines(['รายการสินค้า', 'HDPE Pipe 32 mm PN10 1,250.50', 'Valve ฿ 99.00'], 'PDF'), [
    { sku: 'PDF-0002', sapItemCode: null, name: 'HDPE Pipe 32 mm PN10', family: 'สินค้านำเข้า', category: 'สินค้าอื่น ๆ', size: '-', pn: '-', thickness: '-', unit: 'ชิ้น', price: 1250.5 },
    { sku: 'PDF-0003', sapItemCode: null, name: 'Valve', family: 'สินค้านำเข้า', category: 'สินค้าอื่น ๆ', size: '-', pn: '-', thickness: '-', unit: 'ชิ้น', price: 99 },
  ])
})

test('reads a real DOCX package and produces importable product data', async () => {
  const zip = new JSZip()
  zip.file('[Content_Types].xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`)
  zip.folder('_rels').file('.rels', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`)
  zip.folder('word').file('document.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>HDPE Pipe 32 mm 1,250.50</w:t></w:r></w:p><w:p><w:r><w:t>Blue Valve 99.00</w:t></w:r></w:p><w:sectPr/></w:body></w:document>`)
  const buffer = await zip.generateAsync({ type: 'nodebuffer' })
  const extracted = await mammoth.extractRawText({ buffer })
  const products = parseTextProductLines(extracted.value.split('\n').filter(Boolean), 'DOC')
  assert.equal(products.length, 2)
  assert.equal(products[0].name, 'HDPE Pipe 32 mm')
  assert.equal(products[0].price, 1250.5)
})
