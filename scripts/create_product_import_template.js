import fs from 'node:fs/promises'
import path from 'node:path'
import writeXlsxFile from 'write-excel-file/node'

const root = path.resolve(new URL('..', import.meta.url).pathname.replace(/^\/(.:)/, '$1'))
const outputDir = path.join(root, 'outputs', 'product-import-template')
const publicDir = path.join(root, 'public', 'templates')
const filename = 'Finfast_Product_Import_Template.xlsx'

const headers = ['SKU', 'SAPItemCode', 'Name', 'Family', 'Category', 'Size', 'PN', 'Thickness', 'Unit', 'Price']
const headerRow = headers.map(value => ({
  value,
  type: String,
  fontWeight: 'bold',
  color: '#FFFFFF',
  backgroundColor: '#14524B',
  align: value === 'Price' ? 'right' : 'left',
  height: 30,
  bottomBorderColor: '#0D3D38',
  bottomBorderStyle: 'medium',
}))

const emptyRows = Array.from({ length: 25 }, () => headers.map((header, index) => ({
  value: null,
  type: index === 9 ? Number : String,
  format: index === 9 ? '#,##0.00' : undefined,
  backgroundColor: index % 2 === 0 ? '#FFFFFF' : '#F7FAF9',
  bottomBorderColor: '#E3ECE9',
  bottomBorderStyle: 'thin',
})))

const instructionRows = [
  [{ value: 'คู่มือเทมเพลตนำเข้าสินค้าและอัปเดตราคา', type: String, fontWeight: 'bold', fontSize: 16, color: '#14524B', height: 34 }],
  [{ value: 'กรอกข้อมูลในชีต Products เท่านั้น โดยห้ามแก้ชื่อหัวคอลัมน์แถวแรก', type: String, fontWeight: 'bold', color: '#A3462C' }],
  [{ value: 'หาก SKU มีอยู่ในระบบแล้ว ระบบจะอัปเดตข้อมูลและราคาเดิม หากเป็น SKU ใหม่ระบบจะเพิ่มเป็นสินค้าใหม่', type: String, wrap: true }],
  [{ value: '', type: String }],
  [{ value: 'คอลัมน์ที่จำเป็น', type: String, fontWeight: 'bold', backgroundColor: '#E7F1EE' }],
  [{ value: 'SKU', type: String, fontWeight: 'bold' }, { value: 'รหัสสินค้า ต้องไม่ซ้ำ และใช้เป็นกุญแจสำหรับอัปเดตราคา', type: String }],
  [{ value: 'Name', type: String, fontWeight: 'bold' }, { value: 'ชื่อสินค้า', type: String }],
  [{ value: 'Price', type: String, fontWeight: 'bold' }, { value: 'ราคาต่อหน่วย เป็นตัวเลขตั้งแต่ 0 ขึ้นไป', type: String }],
  [{ value: '', type: String }],
  [{ value: 'คอลัมน์เสริม', type: String, fontWeight: 'bold', backgroundColor: '#E7F1EE' }],
  [{ value: 'SAPItemCode', type: String, fontWeight: 'bold' }, { value: 'รหัสสินค้าสำหรับเตรียมเชื่อมต่อ SAP Business One', type: String }],
  [{ value: 'Family / Category', type: String, fontWeight: 'bold' }, { value: 'กลุ่มและหมวดหมู่สินค้า', type: String }],
  [{ value: 'Size / PN / Thickness', type: String, fontWeight: 'bold' }, { value: 'ขนาด แรงดัน และความหนา', type: String }],
  [{ value: 'Unit', type: String, fontWeight: 'bold' }, { value: 'หน่วยนับ เช่น ชิ้น ตัว เมตร', type: String }],
  [{ value: '', type: String }],
  [{ value: 'ขั้นตอน: บันทึกไฟล์ → เปิดเมนู อัปเดตราคา → เลือกไฟล์ → ตรวจจำนวนรายการ → ยืนยันนำเข้า', type: String, wrap: true, color: '#315F59' }],
]

const sheets = [
  {
    data: [headerRow, ...emptyRows],
    sheet: 'Products',
    columns: [
      { width: 18 }, { width: 18 }, { width: 42 }, { width: 24 }, { width: 24 },
      { width: 14 }, { width: 14 }, { width: 16 }, { width: 13 }, { width: 16 },
    ],
    stickyRowsCount: 1,
    showGridLines: false,
    zoomScale: 1.1,
  },
  {
    data: instructionRows,
    sheet: 'คำแนะนำ',
    columns: [{ width: 28 }, { width: 72 }],
    showGridLines: false,
    zoomScale: 1.1,
  },
]

await fs.mkdir(outputDir, { recursive: true })
await fs.mkdir(publicDir, { recursive: true })
await writeXlsxFile(sheets, { fontFamily: 'Leelawadee UI', fontSize: 11 }).toFile(path.join(outputDir, filename))
await fs.copyFile(path.join(outputDir, filename), path.join(publicDir, filename))
console.log(path.join(outputDir, filename))
