# Finfast Quote

เว็บแอปจัดทำใบเสนอราคาและจัดการคลังราคาสินค้าสำหรับ บริษัท สยามพัฒนพงศ์ จำกัด

## ความสามารถหลัก

- คลังสินค้า 2,064 SKU: จาก `newPrice.pdf` 1,361 SKU และภาพโปรโมชันใน `/root/PIPE` 703 SKU (รายการที่ต้นฉบับไม่ระบุราคาจะเก็บราคาว่าง)
- สร้างใบเสนอราคา คำนวณส่วนลด VAT และยอดสุทธิอัตโนมัติ
- พิมพ์หรือบันทึกใบเสนอราคาเป็น PDF ขนาด A4
- ส่งออกใบเสนอราคาเป็น Microsoft Excel (`.xlsx`)
- นำเข้าราคาใหม่จาก Excel, CSV และ Word (`.docx`); PDF รองรับการอ่านตรวจสอบก่อนทำ mapping เท่านั้น
- ดาวน์โหลด Excel template สำหรับเพิ่มสินค้าในอนาคต
- Responsive สำหรับ PC, tablet และ Android
- ปรับขนาดตัวอักษรได้ 3 ระดับ และจดจำค่าของผู้ใช้
- PostgreSQL สำหรับข้อมูลลูกค้า สินค้า ใบเสนอราคา ประวัติสถานะ และ audit log
- REST API พร้อม transaction และ optimistic locking
- เลขใบเสนอราคากลางระดับบริษัท ผู้ใช้ทุกคนใช้ลำดับเดียวกันและฐานข้อมูลป้องกันเลขซ้ำ
- Admin มอบสิทธิ์ให้ผู้ใช้ที่ไว้ใจเลือกข้ามคิวอนุมัติเป็นรายใบได้ โดยระบบบันทึกการตัดสินใจใน Timeline และ Audit log
- User Management พร้อมบทบาท Admin, Manager, Sales และ Viewer
- Admin เปิด/ปิดเมนูด้านข้างให้ผู้ใช้รายคนได้ภายในขอบเขตของบทบาท; เมนูที่ปิดถูกซ่อนใน UI และถูกบล็อกที่ API ด้วย
- Manager จัดการบัญชี Sales/Viewer ได้ ส่วน Sales เห็นใบเสนอราคาและสถิติของตนเองเท่านั้น
- Company Settings สำหรับข้อมูลนิติบุคคล ข้อมูลติดต่อ Prefix เอกสาร VAT และข้อความท้ายใบเสนอราคา
- Quotation History พร้อม status timeline, ผู้ดำเนินการ และสถานะ SAP sync
- SAP Business One integration boundary ผ่าน Service Layer OData v4
- Transactional outbox สำหรับ retry การส่งข้อมูลเข้า SAP โดยไม่ทำข้อมูลสูญหาย

## เริ่มใช้งานแบบฐานข้อมูล PostgreSQL

คัดลอกไฟล์ตั้งค่าและแก้รหัสผ่านฐานข้อมูล:

```powershell
Copy-Item .env.example .env
```

หากติดตั้ง Docker Desktop แล้ว สามารถเปิดทั้ง PostgreSQL และ Web API ได้ด้วย:

```powershell
docker compose up --build
```

เปิด `http://localhost:5000`

หากใช้ PostgreSQL ที่ติดตั้งเอง ให้สร้างฐานข้อมูลตาม `DATABASE_URL` ใน `.env` แล้วรัน:

```powershell
npm.cmd install
npm.cmd run db:migrate
npm.cmd run db:seed
npm.cmd run dev
```

เปิด `http://localhost:5173` โดย Web API จะทำงานที่ port `3003`

## Production build

```powershell
npm.cmd run build
npm.cmd run preview
```

ไฟล์ production จะอยู่ใน `dist/`

## อัปเดตข้อมูลจาก Price list

เมื่อนำ `newPrice.pdf` เวอร์ชันใหม่มาวางแทนไฟล์เดิม หากรูปแบบตารางยังเหมือนเดิม ให้รัน:

```powershell
npm.cmd run extract:catalog
```

สคริปต์จะสร้าง `src/data/catalog.json` และภาพหมวดหมู่สินค้าใน `public/assets/products/` ใหม่ แล้วจึงรัน `npm.cmd run build`

> Production บังคับ HTTPS, secure cookie และจำกัด port แอปให้รับจาก reverse proxy ตามค่าใน `.env` ควรเก็บ secret จริงไว้นอก Git และหมุนรหัสผ่านตามนโยบายองค์กร

## โครงสร้างฐานข้อมูล

- `customers` - Customer master และ SAP `CardCode`
- `users` - ผู้ใช้งาน บทบาท สถานะ และ SAP Employee ID
- `products` - Product master และ SAP `ItemCode`
- `quotations` / `quotation_items` - หัวเอกสารและ snapshot รายการสินค้า
- `document_sequences` - running number แบบ atomic แยกตามเดือน
- `quotation_status_history` - ประวัติสถานะเอกสาร
- `audit_logs` - ประวัติการเปลี่ยนแปลงสำหรับตรวจสอบย้อนหลัง
- `document_assets` - logo เอกสารแบบ immutable ที่ snapshot อ้างด้วย ID เพื่อลดข้อมูล base64 ซ้ำ
- `integration_outbox` - คิวส่ง SAP ที่รองรับ retry และ dead-letter

Schema และการอัปเกรดฐานข้อมูลอยู่ใน `database/migrations/` โดยระบบบันทึก migration ที่ใช้งานแล้วเพื่อไม่ให้รันซ้ำ

## เลขรันใบเสนอราคา

- รูปแบบปัจจุบันคือ `QT-YYMM-NNNN` เช่น `QT-6907-0001` และเริ่มลำดับใหม่ทุกเดือน
- เลขจริงออกโดย PostgreSQL function `issue_quotation_number` เท่านั้น ไม่ออกเลขจาก browser
- ผู้ใช้ทุกคนในบริษัทใช้ sequence กลางเดียวกัน การขอเลขพร้อมกันใช้ atomic upsert/row lock
- `UNIQUE (company_id, quote_number)` เป็นด่านป้องกันเลขซ้ำเพิ่มเติมในระดับตาราง
- การออกเลข การบันทึกหัวเอกสาร รายการสินค้า ประวัติ และ audit log อยู่ใน transaction เดียวกัน หากบันทึกล้มเหลวทั้งหมดจะ rollback
- เมื่อฐานข้อมูลกลางไม่พร้อม ระบบจะไม่ออกเลขเอกสารจริง เพื่อป้องกันเลขจากหลายอุปกรณ์ชนกัน

ส่วนนี้เพิ่มใน migration `database/migrations/003_central_document_numbering.sql`

## เตรียมเชื่อม SAP Business One

กำหนดค่าใน `.env` และเปิด `SAP_B1_ENABLED=true` เมื่อพร้อมใช้งานจริง ระบบจะเชื่อมจาก backend เท่านั้นและจะไม่ส่งรหัสผ่าน SAP ไปยัง browser

ก่อน sync ใบเสนอราคา ต้องกำหนด:

- `customers.sap_card_code` หรือให้ระบบสร้าง Business Partner
- `products.sap_item_code` ให้ตรงกับ Item Master ใน SAP
- Tax Code และ Warehouse เริ่มต้นใน `.env`

รายละเอียดการ mapping และแนวทาง deploy อยู่ใน `docs/architecture.md`

## การตรวจสอบ

```powershell
npm.cmd test
npm.cmd run lint
npm.cmd run build
npm.cmd audit --omit=dev
npm.cmd run test:e2e
```

ชุดทดสอบครอบคลุม schema migration, การบันทึกลูกค้าและใบเสนอราคา, การคำนวณยอดด้วย decimal-safe arithmetic, เลขกลาง 25 คำขอ, การใช้งานต่างผู้ใช้ และ transaction rollback เมื่อบันทึกล้มเหลว

## Backup, restore drill และ network hardening (Linux production)

- `scripts/backup_postgres.sh` สร้าง custom-format dump, checksum และตรวจว่า archive เปิดอ่านได้ เก็บค่าเริ่มต้น 30 วัน
- `scripts/verify_backup_restore.sh` restore backup ล่าสุดเข้า PostgreSQL ชั่วคราวและตรวจ migration/quotation โดยไม่แตะฐานข้อมูลจริง
- systemd units ใน `deploy/systemd/` ตั้ง backup รายวัน, restore drill รายสัปดาห์ และ firewall rule ที่อนุญาต port 5000 จาก reverse proxy เท่านั้น
- กำหนด `BACKUP_MIRROR_DIR` ใน `/etc/default/finfast-backup` เมื่อ mount NAS หรือ off-site storage แล้ว เพื่อคัดลอก backup ออกจากเครื่องหลัก
- Audit log เก็บค่าเริ่มต้น 2,555 วัน ปรับได้ด้วย `AUDIT_RETENTION_DAYS`

คำสั่งตรวจสถานะ:

```bash
systemctl list-timers 'finfast-*'
systemctl status finfast-firewall.service
sudo /srv/finfast/scripts/backup_postgres.sh
sudo /srv/finfast/scripts/verify_backup_restore.sh
```
