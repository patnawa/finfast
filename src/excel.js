import { satang } from "./utils.js";
import { discountChainFraction, formatDiscountSteps } from "./discount-chain.js";

// Tokens mirror the PDF stylesheet (.paper-* rules in styles.css) so both
// documents render as the same form.
const COLORS = {
  deep: "#164E48", // .paper-table th / .paper-title h1
  deepDark: "#0B3431",
  lime: "#B7DC37", // .paper-topline
  soft: "#F7F9F8",
  tableLine: "#8FA19C", // .paper-table td / .paper-bottom border
  totalsLine: "#D6DEDA", // .paper-totals > div separator
  cardLine: "#D8E2DE", // .paper-customer border
  cardFill: "#FBFCFC", // .paper-customer background
  grandFill: "#EAF2D1", // .paper-grand background
  grandInk: "#174C47", // .paper-grand color
  ink: "#17302E",
  muted: "#78908B", // .paper-customer span
  white: "#FFFFFF",
  red: "#B2473D",
};

const COLUMN_COUNT = 7;
const MIN_TABLE_ROWS = 3;

const blank = (height) => ({ value: "", type: String, height });
const text = (value, style = {}) => ({
  value: String(value ?? ""),
  type: String,
  textColor: COLORS.ink,
  alignVertical: "center",
  ...style,
});
const number = (value, style = {}) => {
  const normalized = value === null || value === undefined || value === "" ? 0 : Number(value);
  if (!Number.isFinite(normalized)) throw new Error("ไม่สามารถสร้าง Excel จากตัวเลขที่ไม่ถูกต้องได้");
  return {
  value: normalized,
  type: Number,
  format: "#,##0.00",
  align: "right",
  alignVertical: "center",
  textColor: COLORS.ink,
  ...style,
  };
};
const merged = (value, columnSpan, style = {}) => [
  text(value, { columnSpan, ...style }),
  ...Array.from({ length: columnSpan - 1 }, () => null),
];
/** Line-item grid, matching the PDF's darker `.paper-table td` rule. */
const tableBordered = {
  borderColor: COLORS.tableLine,
  borderStyle: "thin",
};
/** Customer panel, matching the PDF's lighter `.paper-customer` rule. */
const cardBordered = {
  borderColor: COLORS.cardLine,
  borderStyle: "thin",
};

const displayDate = (value) => {
  if (!value) return "-";
  const date = new Date(`${String(value).slice(0, 10)}T00:00:00.000Z`);
  if (Number.isNaN(date.getTime())) return String(value);
  return new Intl.DateTimeFormat("th-TH", {
    day: "numeric",
    month: "long",
    year: "numeric",
    timeZone: "UTC",
  }).format(date);
};

/** Header band rows mirror the PDF: logo block, company block, document title block. */
const headerRow = (logoHeight, companyCell, titleCell) => [
  { ...blank(logoHeight), columnSpan: 2 },
  null,
  ...merged(companyCell.value, 3, companyCell.style),
  ...merged(titleCell.value, 2, { align: "right", ...titleCell.style }),
];

/** One line of the totals stack, with the remarks panel running alongside it. */
const closingRow = (note, label, value, options = {}) => {
  const grand = Boolean(options.grand);
  // .paper-grand is pale lime with dark green ink — not a solid deep fill.
  const grandStyle = {
    backgroundColor: COLORS.grandFill,
    textColor: COLORS.grandInk,
    fontWeight: "bold",
    fontSize: 12,
  };
  const labelStyle = grand ? grandStyle : { backgroundColor: COLORS.white };
  const valueStyle = grand
    ? grandStyle
    : options.discount
      ? { backgroundColor: COLORS.white, textColor: COLORS.red, fontWeight: "bold" }
      : { backgroundColor: COLORS.white, fontWeight: "bold" };
  return [
    ...merged(note || "", 4, {
      wrap: true,
      alignVertical: "top",
      height: options.height || 22,
      backgroundColor: COLORS.white,
      ...options.noteStyle,
      ...tableBordered,
    }),
    ...merged(label, 2, {
      align: "right",
      ...labelStyle,
      ...tableBordered,
      borderColor: grand ? COLORS.tableLine : COLORS.totalsLine,
    }),
    number(value, {
      ...valueStyle,
      ...tableBordered,
      borderColor: grand ? COLORS.tableLine : COLORS.totalsLine,
    }),
  ];
};

export const quotationExcelFilename = (quoteNumber) => {
  const safe = String(quoteNumber || "DRAFT")
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, "-")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 140);
  return `Quotation-${safe || "DRAFT"}.xlsx`;
};

export const buildQuotationWorkbook = ({
  company = {},
  customer = {},
  salesperson = {},
  quote = {},
  quoteNumber = "DRAFT",
  lines = [],
  shippingRate = null,
  totals = {},
}) => {
  const data = [];
  const push = (row) => {
    if (row.length !== COLUMN_COUNT)
      throw new Error(
        `Quotation workbook rows must contain exactly ${COLUMN_COUNT} columns`,
      );
    data.push(row);
  };

  // Accent bar across the top of the sheet, matching the PDF's .paper-topline.
  push([
    ...merged("", 5, { height: 5, backgroundColor: COLORS.deep }),
    ...merged("", 2, { height: 5, backgroundColor: COLORS.lime }),
  ]);

  push(
    headerRow(
      26,
      {
        value: company.legalName || "บริษัท",
        style: {
          fontSize: 14,
          fontWeight: "bold",
          textColor: COLORS.deep,
        },
      },
      {
        value: "ใบเสนอราคา",
        style: { fontSize: 20, fontWeight: "bold", textColor: COLORS.deep },
      },
    ),
  );
  push(
    headerRow(
      16,
      {
        value: company.branchName || "",
        style: {
          textColor: COLORS.muted,
          ...(company.branchName ? { fontWeight: "bold" } : {}),
        },
      },
      {
        value: "QUOTATION",
        style: { fontSize: 11, fontWeight: "bold", textColor: COLORS.muted },
      },
    ),
  );
  push(
    headerRow(
      30,
      {
        value: company.address || "",
        style: {
          wrap: true,
          alignVertical: "top",
          height: 30,
          textColor: COLORS.muted,
        },
      },
      {
        value: `เลขที่ / No.  ${quoteNumber}`,
        style: { fontWeight: "bold", textColor: COLORS.deepDark },
      },
    ),
  );
  push(
    headerRow(
      16,
      {
        value: company.taxId ? `เลขประจำตัวผู้เสียภาษี ${company.taxId}` : "",
        style: { textColor: COLORS.muted },
      },
      {
        value: `วันที่ / Date  ${displayDate(quote.date)}`,
        style: { textColor: COLORS.muted },
      },
    ),
  );
  push(
    headerRow(
      16,
      {
        value: [company.phone && `โทร. ${company.phone}`, company.email]
          .filter(Boolean)
          .join(" · "),
        style: { textColor: COLORS.muted },
      },
      { value: "", style: {} },
    ),
  );
  // Rule under the header, standing in for the PDF's 2px bottom border.
  push([
    ...merged("", 7, { height: 3, backgroundColor: COLORS.deep }),
  ]);
  push([...merged("", 7, { height: 8 })]);

  // Customer card: two columns, mirroring the PDF's bordered .paper-customer grid.
  const cardLabel = {
    fontSize: 9,
    fontWeight: "bold",
    textColor: COLORS.muted,
    backgroundColor: COLORS.cardFill,
    ...cardBordered,
  };
  push([
    ...merged("นามผู้รับ / CUSTOMER", 4, { height: 18, ...cardLabel }),
    ...merged("ข้อมูลภาษีและผู้ติดต่อ / TAX & CONTACT", 3, {
      height: 18,
      ...cardLabel,
    }),
  ]);
  push([
    ...merged(customer.name || "-", 4, {
      height: 20,
      fontSize: 11,
      fontWeight: "bold",
      backgroundColor: COLORS.cardFill,
      ...cardBordered,
    }),
    ...merged(`เลขประจำตัวผู้เสียภาษี  ${customer.taxId || "-"}`, 3, {
      height: 20,
      backgroundColor: COLORS.cardFill,
      ...cardBordered,
    }),
  ]);
  push([
    ...merged(customer.address || "-", 4, {
      height: 34,
      wrap: true,
      alignVertical: "top",
      textColor: COLORS.muted,
      backgroundColor: COLORS.cardFill,
      ...cardBordered,
    }),
    ...merged(
      `ผู้ติดต่อ  ${customer.contact || "-"}\nโทร.  ${customer.phone || "-"}`,
      3,
      {
        height: 34,
        wrap: true,
        alignVertical: "top",
        textColor: COLORS.muted,
        backgroundColor: COLORS.cardFill,
        ...cardBordered,
      },
    ),
  ]);
  push([
    ...merged(
      "บริษัทฯ มีความยินดีขอเรียนเสนอราคาสินค้ามาเพื่อพิจารณา ดังรายละเอียดต่อไปนี้",
      7,
      { height: 26, fontStyle: "italic", textColor: COLORS.muted },
    ),
  ]);

  const tableHeaderRow = data.length + 1;
  const headers = [
    "ลำดับ\nNo.",
    "รายการ\nDescription",
    "จำนวน\nQTY",
    "หน่วย\nUnit",
    "ราคา/หน่วย\nUnit Price",
    "ส่วนลด\nDiscount (%)",
    "จำนวนเงิน\nAmount",
  ];
  push(
    headers.map((header, index) =>
      text(header, {
        height: 32,
        align: index === 1 ? "left" : "center",
        wrap: true,
        fontWeight: "bold",
        textColor: COLORS.white,
        backgroundColor: COLORS.deep,
        // .paper-table th borders match its own fill, so the band reads as solid.
        borderColor: COLORS.deep,
        borderStyle: "thin",
      }),
    ),
  );

  lines.forEach((line, index) => {
    const gross = satang(Number(line.qty) * Number(line.price));
    // One rounding, on the discount — the same policy as the server.
    const lineDiscount = satang(gross * discountChainFraction(line.discountSteps));
    // satang() here only clears IEEE-754 noise: both operands are already
    // exact to two places, so this is not a second rounding of the net.
    const net = satang(gross - lineDiscount);
    const fill = index % 2 ? COLORS.soft : COLORS.white;
    const base = { backgroundColor: fill, ...tableBordered };
    push([
      number(index + 1, { format: "0", align: "center", ...base }),
      text(line.name, { height: 28, wrap: true, ...base }),
      number(line.qty, { format: "#,##0.##", align: "center", ...base }),
      text(line.unit, { align: "center", ...base }),
      number(line.price, base),
      // The negotiated chain, e.g. "50%+3%+3%", so the customer can reconcile
      // each step rather than only its combined effect.
      text(formatDiscountSteps(line.discountSteps), {
        align: "center",
        wrap: true,
        ...(lineDiscount ? { textColor: COLORS.red } : {}),
        ...base,
      }),
      number(net, { fontWeight: "bold", ...base }),
    ]);
  });

  if (!lines.length) {
    push([
      ...merged("ยังไม่มีรายการสินค้า", 7, {
        height: 56,
        align: "center",
        alignVertical: "center",
        textColor: COLORS.muted,
        backgroundColor: COLORS.white,
        ...tableBordered,
      }),
    ]);
  }

  // Pad short quotations so the table keeps a filled, form-like body like the PDF.
  const padding = Math.max(0, MIN_TABLE_ROWS - Math.max(lines.length, 1));
  for (let index = 0; index < padding; index += 1) {
    const fill = (lines.length + index) % 2 ? COLORS.soft : COLORS.white;
    push(
      Array.from({ length: COLUMN_COUNT }, () =>
        text("", { height: 26, backgroundColor: fill, ...tableBordered }),
      ),
    );
  }

  const remarks = [
    `กำหนดยืนราคา ${Number(quote.validity || 0).toLocaleString("th-TH")} วัน นับตั้งแต่วันที่ในใบเสนอราคา`,
    quote.credit && String(quote.credit).trim(),
    quote.delivery && `ระยะเวลาจัดส่ง ${String(quote.delivery).trim()}`,
    shippingRate &&
      `ค่าขนส่ง ${shippingRate.name}${shippingRate.description ? ` · ${shippingRate.description}` : ""}`,
    quote.note && String(quote.note).trim(),
  ].filter(Boolean);

  const totalsStack = [
    ["รวมเงิน / Subtotal", totals.subtotal],
    ["ส่วนลด / Discount", totals.discount, { discount: true }],
    [
      `ค่าขนส่ง / Shipping${shippingRate?.name ? ` (${shippingRate.name})` : ""}`,
      totals.shipping || 0,
    ],
    [
      quote.taxInclusive ? "ฐานภาษี / VAT base" : "ยอดก่อนภาษี / Before VAT",
      totals.beforeVat,
    ],
    [
      `ภาษีมูลค่าเพิ่ม / VAT ${Number(quote.vat || 0).toLocaleString("th-TH")}%${quote.taxInclusive ? " (รวมในราคา)" : ""}`,
      totals.vat,
    ],
    ["รวมเงินทั้งสิ้น / GRAND TOTAL", totals.total, { grand: true, height: 28 }],
  ];

  // Remarks panel sits beside the totals stack, matching the PDF's .paper-bottom grid.
  const notes = [
    { value: "หมายเหตุ / REMARKS", style: { fontWeight: "bold", textColor: COLORS.deep, backgroundColor: COLORS.white } },
    ...remarks.map((remark, index) => ({
      value: `${index + 1}. ${remark}`,
      style: { textColor: COLORS.muted, backgroundColor: COLORS.white },
    })),
  ];
  totalsStack.forEach(([label, value, options = {}], index) => {
    const note = notes[index];
    push(
      closingRow(note?.value || "", label, value, {
        ...options,
        noteStyle: note?.style || { backgroundColor: COLORS.white },
      }),
    );
  });

  push([
    ...merged(`(${String(totals.bahtText || "")})`, 7, {
      height: 26,
      align: "right",
      fontWeight: "bold",
      textColor: COLORS.grandInk,
      backgroundColor: COLORS.white,
      ...tableBordered,
    }),
  ]);
  push([...merged("", 7, { height: 40 })]);
  push([
    ...merged("ลงชื่อ ................................................ ผู้เสนอราคา", 3, {
      align: "center",
      textColor: COLORS.muted,
    }),
    ...merged("ลงชื่อ ................................................ ผู้สั่งซื้อ", 4, {
      align: "center",
      textColor: COLORS.muted,
    }),
  ]);
  push([
    ...merged(`( ${salesperson.name || "-"} )`, 3, {
      align: "center",
      fontWeight: "bold",
    }),
    ...merged("( ................................................ )", 4, {
      align: "center",
      fontWeight: "bold",
    }),
  ]);
  push([
    ...merged(salesperson.title || "ผู้เสนอราคา", 3, {
      align: "center",
      fontSize: 9,
      textColor: COLORS.muted,
    }),
    ...merged("วันที่ ........../........../..........", 4, {
      align: "center",
      fontSize: 9,
      textColor: COLORS.muted,
    }),
  ]);
  push([...merged("", 7, { height: 10 })]);
  push([
    ...merged(company.quotationFooter || company.legalName || "", 7, {
      height: 24,
      align: "center",
      fontSize: 9,
      textColor: COLORS.white,
      backgroundColor: COLORS.deepDark,
    }),
  ]);

  return {
    data,
    sheet: "ใบเสนอราคา",
    // Widths total 93 so the sheet prints inside A4 portrait without spilling
    // to a second page: write-excel-file exposes no fit-to-width option.
    columns: [
      { width: 6 },
      { width: 33 },
      { width: 8 },
      { width: 7 },
      { width: 13 },
      { width: 10 },
      { width: 15 },
    ],
    orientation: "portrait",
    showGridLines: false,
    zoomScale: 1,
    headerRow: tableHeaderRow,
    logoAnchor: { row: 2, column: 1 },
  };
};
