# Finfast Quote Architecture

## ภาพรวม

```mermaid
flowchart LR
  Web[Responsive Web UI] --> API[Node.js REST API]
  API --> DB[(PostgreSQL)]
  API --> Outbox[Integration Outbox]
  Worker[SAP Sync Worker] --> Outbox
  Worker --> SL[SAP B1 Service Layer OData v4]
  SL --> BP[BusinessPartners]
  SL --> QT[Quotations]
```

เว็บไม่เชื่อม PostgreSQL หรือ SAP โดยตรง ข้อมูลทั้งหมดผ่าน API เพื่อให้ควบคุม validation, transaction, audit และสิทธิ์ผู้ใช้ได้จากจุดเดียว

## หลักการจัดเก็บใบเสนอราคา

- เก็บราคาและรายละเอียดสินค้าเป็น snapshot ใน `quotation_items` เพื่อให้เอกสารเก่ายังคงราคาเดิม แม้ Product master เปลี่ยนราคาในอนาคต
- ใช้ `numeric(18,2)` สำหรับยอดเอกสาร และ `numeric(18,4)` สำหรับจำนวน/ราคาต่อหน่วย
- คำนวณด้วย `decimal.js` ใน API และตรวจซ้ำด้วย generated column ของ PostgreSQL
- running number ถูกออกผ่าน PostgreSQL function `issue_quotation_number` ด้วย atomic upsert ใน `document_sequences` และใช้ลำดับกลางร่วมกันทุกผู้ใช้
- รูปแบบเลขปัจจุบันคือ `QT-YYMM-NNNN`; unique constraint ที่ `quotations(company_id, quote_number)` เป็นด่านป้องกันซ้ำชั้นที่สอง
- browser ไม่มีสิทธิ์กำหนดเลขจริง และโหมดที่ฐานข้อมูลไม่พร้อมจะบันทึกได้เฉพาะ draft ในหน้าจอ ไม่สามารถออกเลขเอกสารทางการ
- ใช้ `version` สำหรับ optimistic concurrency control
- ข้อมูลบริษัทและค่าเริ่มต้นเอกสารเก็บใน `companies`; การแก้ไขใช้ optimistic locking และบันทึก audit log ทุกครั้ง
- ทุกการเปลี่ยนสถานะบันทึกใน `quotation_status_history`

## User roles

| Role | ขอบเขต |
|---|---|
| Admin | จัดการผู้ใช้ทุกระดับและการตั้งค่าระบบ |
| Manager | จัดการ Sales/Viewer และตรวจงานขาย |
| Sales | ลูกค้า สินค้า และใบเสนอราคาตาม workflow |
| Viewer | ดูข้อมูลและรายงานโดยไม่แก้ไข |

สิทธิ์เมนูด้านข้างเก็บใน `users.menu_permissions` เป็นรายการย่อยของเมนูที่บทบาทนั้นรองรับ (`NULL` หมายถึงใช้ค่าเริ่มต้นของบทบาท) โดยบังคับเปิดเมนูภาพรวมไว้เสมอและให้ Admin มีเมนูครบทุกเมนู การตรวจสิทธิ์ทำทั้งใน Sidebar และ middleware `requireMenuAccess` ของ API เพื่อไม่ให้การซ่อนเมนูถูกหลบเลี่ยงด้วยการเรียก URL โดยตรง

API ป้องกันการปิดบัญชีตนเอง ป้องกันการปิด Admin คนสุดท้าย และใช้ `version` ป้องกันผู้ใช้สองคนแก้ไขข้อมูลเดียวกันทับกัน ส่วน production ต้องเชื่อม role เหล่านี้กับ OIDC/SSO ขององค์กร

## SAP Business One mapping

| Finfast Quote | SAP Business One |
|---|---|
| `customers.customer_code` / `sap_card_code` | `BusinessPartners.CardCode` |
| `customers.name` | `BusinessPartners.CardName` |
| `customers.tax_id` | `BusinessPartners.FederalTaxID` |
| `products.sap_item_code` | `Items.ItemCode` / `DocumentLines.ItemCode` |
| `quotations.quote_number` | `Quotations.NumAtCard` |
| `quotations.quote_date` | `Quotations.DocDate` |
| `quotations.valid_until` | `Quotations.DocDueDate` |
| line quantity/price/discount | `DocumentLines.Quantity`, `UnitPrice`, `DiscountPercent` |
| `quotations.sap_doc_entry` | `Quotations.DocEntry` |

SAP Business One Service Layer รองรับ `BusinessPartners` และ `Quotations` แบบ CRUD และใช้ `DocumentLines` สำหรับรายการสินค้า อ้างอิงจาก [Service Layer API Reference](https://help.sap.com/doc/056f69366b5345a386bb8149f1700c19/10.0/en-US/Service%20Layer%20API%20Reference.html)

OData v4 ใช้ path `/b1s/v2` และเป็น protocol หลักตั้งแต่ FP 2405 ส่วนการ login แบบ company user จะได้ `B1SESSION` ซึ่งต้องส่งกลับในคำขอถัดไป อ้างอิง [Working with SAP Business One Service Layer](https://help.sap.com/docs/SAP_BUSINESS_ONE/f110a154dd0f4c20bf7f3ebca9eeb794/60c7a0b745bd486589f05a1da77041f3.html) และ [Session](https://help.sap.com/docs/SAP_BUSINESS_ONE/f110a154dd0f4c20bf7f3ebca9eeb794/763df0f64c3e4c8ba0c65192a13aa117.html)

## Transactional outbox

เมื่อใบเสนอราคาถูกเปลี่ยนเป็นสถานะ `sent` API จะบันทึก event `quotation.sap.create` ใน transaction เดียวกับการเปลี่ยนสถานะ Worker จึงสามารถ retry ได้โดยไม่ทำเอกสารหายเมื่อ SAP หรือ network ไม่พร้อม

- retry แบบ exponential backoff
- ใช้ `FOR UPDATE SKIP LOCKED` รองรับ worker หลาย instance
- ครบ 10 ครั้งย้ายเป็น `dead_letter`
- เก็บ error ล่าสุดใน outbox และ quotation
- ไม่ประมวลผลเมื่อ `SAP_B1_ENABLED=false`
- ค่าเริ่มต้นเป็น `false` และ API จะไม่เปิด timer ของ SAP worker จึงไม่เพิ่มภาระให้ระบบหลักจนกว่าจะเปิดใช้งานอย่างตั้งใจ

## สิ่งที่ต้องยืนยันก่อนเชื่อม SAP จริง

1. SAP Business One version / Feature Package
2. Company DB และวิธี authentication ที่องค์กรใช้
3. ItemCode mapping สำหรับ 2,064 SKU
4. TaxCode, WarehouseCode, Price List และ Currency
5. Approval Procedure ของ Sales Quotation
6. UDF ที่ต้องส่งเพิ่มใน Business Partner หรือ Quotation
7. TLS certificate และ network route จาก application server ไป Service Layer

## Production hardening

- ใช้ OIDC/SSO หรือ identity provider ขององค์กรแทน header จำลองใน development
- เก็บ SAP credential ใน secret manager
- บังคับ HTTPS และใช้ database connection แบบ TLS
- ตั้ง backup, point-in-time recovery และ retention ของ audit log
- ใช้ reverse proxy และ health checks
- เพิ่ม monitoring สำหรับ API latency, database pool และ dead-letter outbox
