import test from "node:test";
import assert from "node:assert/strict";
import readXlsxFile from "read-excel-file/node";
import writeXlsxFile from "write-excel-file/node";
import { strFromU8, unzipSync } from "fflate";
import {
  buildQuotationWorkbook,
  quotationExcelFilename,
} from "../src/excel.js";
import { applyPrintFit } from "../src/excel-print.js";
import { firstSheetMatrix } from "../src/import-utils.js";

const quotation = {
  company: {
    legalName: "บริษัท ตัวอย่างมืออาชีพ จำกัด",
    branchName: "สำนักงานใหญ่",
    address: "99 ถนนทดสอบ กรุงเทพมหานคร",
    taxId: "0105559999999",
    phone: "02-999-9999",
    email: "sales@example.test",
    quotationFooter: "ขอบพระคุณที่ไว้วางใจเรา",
  },
  customer: {
    name: "บริษัท ลูกค้า จำกัด",
    address: "88 ถนนลูกค้า กรุงเทพมหานคร",
    taxId: "0105558888888",
    contact: "ฝ่ายจัดซื้อ",
    phone: "02-888-8888",
  },
  salesperson: { name: "พนักงานขาย", title: "Sales Executive" },
  quote: {
    date: "2026-07-16",
    validity: 15,
    vat: 7,
    credit: "เครดิต 30 วัน",
    delivery: "ภายใน 7 วัน",
    note: "รวมค่าขนส่งแล้ว",
  },
  quoteNumber: "QT/26:001 Rev.1",
  lines: [
    {
      name: "สินค้าทดสอบคุณภาพสูง",
      qty: 3,
      unit: "ชิ้น",
      price: 100.25,
      discountSteps: [10],
    },
  ],
  shippingRate: {
    id: "9cd648f1-c95b-45c4-989e-a921e1215078",
    code: "BKK-01",
    name: "จัดส่งกรุงเทพฯ",
    description: "รถ 6 ล้อ",
    amount: 100,
  },
  totals: {
    subtotal: 300.75,
    discount: 30.08,
    shipping: 100,
    beforeVat: 370.67,
    vat: 25.95,
    total: 396.62,
    bahtText: "สามร้อยเก้าสิบหกบาทหกสิบสองสตางค์",
  },
};

test("quotation workbook is a branded, reconciled document", () => {
  const workbook = buildQuotationWorkbook(quotation);

  assert.equal(workbook.sheet, "ใบเสนอราคา");
  assert.equal(workbook.orientation, "portrait");
  assert.equal(workbook.showGridLines, false);
  assert.equal(workbook.columns.length, 7);
  assert.ok(workbook.data.every((row) => row.length === 7));

  // Accent bar, then the company/title header band.
  assert.equal(workbook.data[0][0].backgroundColor, "#164E48");
  assert.equal(workbook.data[0][5].backgroundColor, "#B7DC37");
  assert.equal(workbook.data[1][2].value, quotation.company.legalName);
  assert.equal(workbook.data[1][5].value, "ใบเสนอราคา");
  assert.deepEqual(workbook.logoAnchor, { row: 2, column: 1 });

  const header = workbook.data[workbook.headerRow - 1];
  assert.equal(header.length, 7);
  assert.equal(header[1].value, "รายการ\nDescription");
  assert.equal(header[5].value, "ส่วนลด\nDiscount (%)");
  assert.equal(header[6].value, "จำนวนเงิน\nAmount");
  assert.equal(header[0].textColor, "#FFFFFF");

  const line = workbook.data[workbook.headerRow];
  assert.equal(line[4].value, 100.25);
  assert.equal(line[5].value, "10%");
  assert.equal(line[6].value, 270.67);
  assert.equal(line[6].fontWeight, "bold");

  const shippingRow = workbook.data.find(
    (row) => String(row[4]?.value || "").includes("ค่าขนส่ง / Shipping"),
  );
  assert.equal(shippingRow[6].value, 100);

  const grandTotalRow = workbook.data.find(
    (row) => row[4]?.value === "รวมเงินทั้งสิ้น / GRAND TOTAL",
  );
  // .paper-grand: pale lime fill with dark green ink, matching the PDF.
  assert.equal(grandTotalRow[6].value, quotation.totals.total);
  assert.equal(grandTotalRow[6].backgroundColor, "#EAF2D1");
  assert.equal(grandTotalRow[6].textColor, "#174C47");
  assert.equal(grandTotalRow[4].backgroundColor, "#EAF2D1");
  assert.ok(
    workbook.data.some((row) =>
      String(row[0]?.value || "").includes(quotation.totals.bahtText),
    ),
  );
});

test("remarks run beside the totals stack instead of inside it", () => {
  const workbook = buildQuotationWorkbook(quotation);
  const notesHeading = workbook.data.findIndex(
    (row) => row[0]?.value === "หมายเหตุ / REMARKS",
  );

  assert.ok(notesHeading > 0);
  assert.equal(workbook.data[notesHeading][4].value, "รวมเงิน / Subtotal");
  assert.match(workbook.data[notesHeading + 1][0].value, /^1\. กำหนดยืนราคา 15 วัน/);
  assert.equal(workbook.data[notesHeading + 1][4].value, "ส่วนลด / Discount");
  assert.equal(workbook.data[notesHeading + 1][6].textColor, "#B2473D");
  assert.match(workbook.data[notesHeading + 4][0].value, /^4\. ค่าขนส่ง จัดส่งกรุงเทพฯ · รถ 6 ล้อ$/);
});

test("short quotations are padded to a full-looking table body", () => {
  const workbook = buildQuotationWorkbook(quotation);
  const body = workbook.data.slice(
    workbook.headerRow,
    workbook.headerRow + 3,
  );

  assert.equal(body.length, 3);
  assert.equal(body[0][1].value, "สินค้าทดสอบคุณภาพสูง");
  assert.equal(body[1][1].value, "");
  assert.equal(body[2][1].value, "");
  assert.ok(body.every((row) => row.every((cell) => cell.borderStyle === "thin")));
});

test("quotation workbook writes a valid xlsx file", async () => {
  const workbook = buildQuotationWorkbook(quotation);
  const buffer = await writeXlsxFile(
    workbook.data,
    {
      sheet: workbook.sheet,
      columns: workbook.columns,
      orientation: workbook.orientation,
      showGridLines: workbook.showGridLines,
      zoomScale: workbook.zoomScale,
      stickyRowsCount: workbook.headerRow,
    },
    { fontFamily: "Sarabun", fontSize: 10 },
  ).toBuffer();
  const cells = firstSheetMatrix(await readXlsxFile(buffer)).flat();

  assert.ok(buffer.length > 5_000);
  assert.ok(cells.includes(quotation.company.legalName));
  assert.ok(cells.includes("สินค้าทดสอบคุณภาพสูง"));
  assert.ok(cells.includes("รวมเงินทั้งสิ้น / GRAND TOTAL"));
  assert.ok(cells.includes("หมายเหตุ / REMARKS"));
});

test("quotation Excel filenames are safe across desktop and mobile", () => {
  assert.equal(
    quotationExcelFilename("QT/26:001 Rev.1"),
    "Quotation-QT-26-001 Rev.1.xlsx",
  );
});

test("print fit forces one page wide without altering the sheet contents", async () => {
  const workbook = buildQuotationWorkbook(quotation);
  const raw = await writeXlsxFile(
    workbook.data,
    {
      sheet: workbook.sheet,
      columns: workbook.columns,
      orientation: workbook.orientation,
      showGridLines: workbook.showGridLines,
      zoomScale: workbook.zoomScale,
      stickyRowsCount: workbook.headerRow,
    },
    { fontFamily: "Sarabun", fontSize: 10 },
  ).toBuffer();
  const fitted = applyPrintFit(raw);

  // Contents must survive the unzip/patch/rezip round trip untouched.
  const before = firstSheetMatrix(await readXlsxFile(Buffer.from(raw)));
  const after = firstSheetMatrix(await readXlsxFile(Buffer.from(fitted)));
  assert.deepEqual(after, before);

  const sheet = strFromU8(
    unzipSync(new Uint8Array(fitted))["xl/worksheets/sheet1.xml"],
  );
  assert.match(sheet, /<pageSetUpPr fitToPage="1"\/>/);
  assert.match(sheet, /<pageSetup fitToWidth="1" fitToHeight="0"/);
  assert.match(sheet, /<pageMargins left="0.43" right="0.43"/);
  // `sheetPr` is only valid as the worksheet's first child element.
  assert.match(sheet, /<worksheet\b[^>]*><sheetPr>/);
});

test("print fit is idempotent", async () => {
  const workbook = buildQuotationWorkbook(quotation);
  const raw = await writeXlsxFile(
    workbook.data,
    { sheet: workbook.sheet, columns: workbook.columns, orientation: workbook.orientation },
    { fontFamily: "Sarabun", fontSize: 10 },
  ).toBuffer();
  const sheetOf = (bytes) =>
    strFromU8(unzipSync(new Uint8Array(bytes))["xl/worksheets/sheet1.xml"]);
  const once = applyPrintFit(raw);
  const twice = applyPrintFit(once);

  assert.equal(
    (sheetOf(twice).match(/<sheetPr>/g) || []).length,
    1,
    "re-applying must not stack duplicate print settings",
  );
  assert.equal(sheetOf(once), sheetOf(twice));
});

test("the discount column prints the negotiated chain, not its combined effect", () => {
  const workbook = buildQuotationWorkbook({
    ...quotation,
    lines: [{ name: "ท่อ", qty: 1, unit: "เส้น", price: 1000, discountSteps: [50, 3, 3] }],
  });
  const line = workbook.data[workbook.headerRow];

  assert.equal(line[5].value, "50%+3%+3%");
  // 1000 * 0.5 * 0.97 * 0.97 = 470.45, rounded once on the discount.
  assert.equal(line[6].value, 470.45);
});

test("a line with no discount prints a dash", () => {
  const workbook = buildQuotationWorkbook({
    ...quotation,
    lines: [{ name: "ท่อ", qty: 2, unit: "เส้น", price: 50, discountSteps: [] }],
  });
  const line = workbook.data[workbook.headerRow];

  assert.equal(line[5].value, "-");
  assert.equal(line[6].value, 100);
});
