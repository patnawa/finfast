import { Suspense, lazy, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowLeft,
  ArrowRight,
  BadgeCheck,
  Box,
  Check,
  CheckCircle2,
  ChevronDown,
  CircleDollarSign,
  Clock3,
  Download,
  Edit3,
  Eye,
  FileCheck2,
  FileDown,
  FileSpreadsheet,
  FileText,
  Filter,
  Import,
  Info,
  Layers3,
  PackageCheck,
  Plus,
  Printer,
  RefreshCw,
  Save,
  Search,
  Send,
  Settings2,
  Share2,
  ShieldCheck,
  ShoppingCart,
  Trash2,
  UploadCloud,
  UserPlus,
  Users,
  X,
  Zap,
  History,
  LockKeyhole,
  Building2,
  Database,
  Globe2,
  LogIn,
  KeyRound,
  Wifi,
  ExternalLink,
  Truck,
  ReceiptText,
} from "lucide-react";
import {
  allNavItems,
  EmptyState,
  Header,
  MobileNav,
  SearchInput,
  Sidebar,
  StatIcon,
} from "./components";
import {
  PIPE_LENGTH_OPTIONS,
  PRODUCT_STANDARDS,
  applyProductLength,
  applyProductStandards,
  bahtText,
  dateInput,
  filterCustomers,
  isPipeProduct,
  money,
  satang,
  shortMoney,
  thaiDate,
} from "./utils";
import { api, setUnauthorizedHandler } from "./api";
import {
  cacheQuotationPdf,
  createQuotationPdf,
  getCachedQuotationPdf,
  pdfFileToBase64,
  quotationPdfFilename,
} from "./pdf";
import { applyPrintFit } from "./excel-print.js";
import {
  MAX_DISCOUNT_STEPS,
  discountChainFraction,
  formatDiscountSteps,
  normalizeDiscountSteps,
} from "./discount-chain.js";
import {
  buildQuotationWorkbook,
  quotationExcelFilename,
} from "./excel";
import { paginateQuotationLines } from "./quotation-pages";

const ImportCenter = lazy(() => import("./pages/ImportCenter.jsx"));
const BillingCenter = lazy(() => import("./pages/BillingCenter.jsx"));
const ReportsCenter = lazy(() => import("./pages/ReportsCenter.jsx"));
const PurchasesCenter = lazy(() => import("./pages/PurchasesCenter.jsx"));

// SAP Business One stays wired up on the server (client, outbox worker, columns,
// audit trail) but the integration is switched off, so every sync surface reads
// "ยังไม่ส่ง"/"ยังไม่เชื่อม" and is pure noise. Flip this to true to bring the whole
// SAP UI back when the integration goes live — nothing else needs changing.
const SAP_UI_ENABLED = false;

const initialCompany = {
  code: "FINFAST",
  companyCode: "FINFAST",
  legalName: "บริษัท สยามพัฒนพงศ์ จำกัด",
  address: "59/8 หมู่ 6 ต.สามเมือง อ.ลาดบัวหลวง จ.พระนครศรีอยุธยา 13230",
  phone: "062-5987825",
  taxId: "",
  email: "",
  website: "",
  currencyCode: "THB",
  defaultTaxRate: 7,
  quotePrefix: "QT",
  quotationFooter: "บริษัท สยามพัฒนพงศ์ จำกัด · SPP HDPE PIPE",
  logoData: null,
  isDefault: true,
  active: true,
  version: 1,
};

const statusThai = {
  draft: "ร่าง",
  pending_approval: "รออนุมัติ",
  approved: "อนุมัติแล้ว",
  sent: "ส่งแล้ว",
  rejected: "ไม่อนุมัติ",
  expired: "หมดอายุ",
  cancelled: "ยกเลิก",
};
const quoteNumberLabel = (quote) =>
  `${quote?.number || quote?.quote_number || "DRAFT"}${Number(quote?.revisionNo ?? quote?.revision_no ?? 0) > 0 ? ` Rev.${quote.revisionNo ?? quote.revision_no}` : ""}`;
const invoiceStatusThai = {
  draft: "ร่าง",
  issued: "ออกเอกสารแล้ว",
  partially_paid: "ชำระบางส่วน",
  paid: "ชำระครบแล้ว",
  void: "ยกเลิก",
};
const receiptStatusThai = { issued: "ออกแล้ว", void: "ยกเลิก" };
const paymentMethodThai = {
  cash: "เงินสด",
  transfer: "โอนเงิน",
  cheque: "เช็ค",
  credit_card: "บัตรเครดิต",
  other: "อื่น ๆ",
};
const roleLabels = {
  admin: "ผู้ดูแลระบบ",
  manager: "ผู้จัดการ",
  sales: "ฝ่ายขาย",
  viewer: "ดูข้อมูลเท่านั้น",
};
const rolePages = {
  admin: [
    "dashboard",
    "quotes",
    "invoices",
    "receipts",
    "purchases",
    "reports",
    "customers",
    "catalog",
    "shipping",
    "import",
    "approvals",
    "history",
    "users",
    "login-activity",
    "audit",
    "company",
    "settings",
  ],
  manager: [
    "dashboard",
    "quotes",
    "invoices",
    "receipts",
    "purchases",
    "reports",
    "customers",
    "catalog",
    "shipping",
    "import",
    "approvals",
    "history",
    "users",
    "login-activity",
    "company",
  ],
  sales: ["dashboard", "quotes", "customers", "catalog", "shipping", "history"],
  viewer: ["dashboard", "customers", "catalog", "history"],
};
const pagesForUser = (user) =>
  Array.isArray(user?.allowedPages)
    ? user.allowedPages
    : rolePages[user?.role] || ["dashboard"];
// "โหมดง่าย": show only the menus a shop needs day-to-day and hide the advanced
// ones (purchasing, approvals, users, audit…) so a new owner isn't overwhelmed.
const ESSENTIAL_PAGES = [
  "dashboard", "quotes", "history", "invoices", "receipts", "customers", "catalog", "reports", "company",
];
const initialCustomer = {
  id: null,
  code: "",
  name: "",
  address: "",
  taxId: "",
  phone: "",
  contact: "",
  paymentTermsDays: 30,
};

const quotationValidityDays = (data) =>
  Math.max(
    1,
    Math.round(
      (new Date(data.valid_until) - new Date(data.quote_date)) / 86400000,
    ),
  );

const quotationDetailToEditor = (data, savedQuote = null) => ({
  id: data.id,
  skipApproval: Boolean(data.approval_bypass),
  savedQuote: savedQuote || {
    id: data.id,
    number: data.base_quote_number || data.quote_number,
    revisionNo: Number(data.revision_no || 0),
    status: data.status,
    version: Number(data.version),
  },
  customer: data.customer,
  issuerCompanyId: data.issuer_company_id,
  shippingRateId:
    data.shipping_rate_id || (data.shipping_snapshot ? "custom" : ""),
  shippingRate: data.shipping_snapshot
    ? { ...data.shipping_snapshot, amount: Number(data.shipping_amount || 0) }
    : null,
  quote: {
    number: data.base_quote_number || data.quote_number,
    revisionNo: Number(data.revision_no || 0),
    date: data.quote_date,
    validity: quotationValidityDays(data),
    vat: Number(data.tax_rate),
    taxInclusive: Boolean(data.tax_inclusive),
    credit: data.credit_terms || "",
    delivery: data.delivery_terms || "",
    note: data.notes || "",
  },
  lines: data.lines.map((line) => ({
    id: line.id,
    productId: line.product_id,
    sku: line.sku,
    name: line.description,
    qty: Number(line.quantity),
    unit: line.unit,
    price: Number(line.unit_price),
    discount: Number(line.discount_percent || 0),
    image: "/assets/products/pe100.png",
  })),
});

const quotationDetailToPreview = (data, quoteId = data.id) => {
  const subtotal = Number(data.subtotal);
  const discount = Number(data.discount_total);
  const shipping = Number(data.shipping_amount || 0);
  const amount = satang(subtotal - discount + shipping);
  const beforeVat = data.tax_inclusive
    ? satang(amount / (1 + Number(data.tax_rate) / 100))
    : amount;
  return {
    quoteId,
    company: data.issuer_snapshot || {},
    customer: data.customer || {},
    salesperson: {
      name: data.sales_person_name,
      title: data.sales_person_title,
    },
    shippingRate: data.shipping_snapshot
      ? { ...data.shipping_snapshot, amount: shipping }
      : null,
    quote: {
      number: data.base_quote_number || data.quote_number,
      revisionNo: Number(data.revision_no || 0),
      date: data.quote_date,
      validity: quotationValidityDays(data),
      credit: data.credit_terms,
      delivery: data.delivery_terms,
      note: data.notes,
      vat: Number(data.tax_rate),
      taxInclusive: Boolean(data.tax_inclusive),
    },
    lines: data.lines.map((line) => ({
      id: line.id,
      name: line.description,
      qty: Number(line.quantity),
      unit: line.unit,
      price: Number(line.unit_price),
      discount: Number(line.discount_percent || 0),
    })),
    totals: {
      subtotal,
      discount,
      shipping,
      beforeVat,
      vat: data.tax_inclusive ? satang(amount - beforeVat) : Number(data.tax_total),
      total: Number(data.grand_total),
    },
  };
};

const blobToBase64 = (blob) =>
  new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result || "");
      const comma = result.indexOf(",");
      if (comma < 0) reject(new Error("ไม่สามารถเตรียมไฟล์สำหรับดาวน์โหลดได้"));
      else resolve(result.slice(comma + 1));
    };
    reader.onerror = () => reject(new Error("ไม่สามารถอ่านไฟล์ที่สร้างได้"));
    reader.readAsDataURL(blob);
  });

// iOS Safari ignores downloads started in hidden iframes and Android Chrome
// blocks them as non-gesture downloads, so trigger downloads with an anchor.
const triggerFileDownload = (url, filename) => {
  const anchor = document.createElement("a");
  anchor.href = url;
  if (filename) anchor.download = filename;
  // If the browser refuses the download (e.g. the link expired), _blank keeps
  // the failure in a throwaway tab instead of navigating the app away.
  anchor.target = "_blank";
  anchor.rel = "noopener";
  anchor.hidden = true;
  document.body.appendChild(anchor);
  anchor.click();
  window.setTimeout(() => anchor.remove(), 1_000);
};

// Unwinding the preview's history entry is deferred by a tick so that a
// remount (StrictMode runs effect -> cleanup -> effect) cancels it. Calling
// history.back() straight from the cleanup lands after the remount, and the
// fresh popstate listener would read it as a back press and close the preview.
let pendingHistoryUnwind = null;

const saveWorkbook = async (filename, sheetName, columns, rows) => {
  const { default: writeXlsxFile } = await import("write-excel-file/browser");
  const cellBorder = { borderColor: "#C9D7D2", borderStyle: "thin" };
  const header = columns.map((column, index) => ({
    value: column.header,
    type: String,
    height: 28,
    fontWeight: "bold",
    textColor: "#FFFFFF",
    backgroundColor: "#14524B",
    align: index === 0 ? "center" : "left",
    alignVertical: "center",
    wrap: true,
    ...cellBorder,
  }));
  const body = rows.map((row, rowIndex) =>
    columns.map((column, columnIndex) => {
      const value = row[column.key] ?? "";
      const numeric = typeof value === "number";
      return {
        value,
        type: numeric ? Number : String,
        height: 23,
        align: numeric ? "right" : columnIndex === 0 ? "center" : "left",
        alignVertical: "center",
        wrap: !numeric,
        ...(numeric ? { format: "#,##0.00" } : {}),
        backgroundColor: rowIndex % 2 ? "#F7F9F8" : "#FFFFFF",
        ...cellBorder,
      };
    }),
  );
  const blob = await writeXlsxFile([header, ...body], {
    sheet: sheetName,
    columns: columns.map((column) => ({ width: column.width })),
    stickyRowsCount: 1,
    showGridLines: false,
    orientation: columns.length > 6 ? "landscape" : "portrait",
    zoomScale: 0.9,
  }, {
    fontFamily: "Sarabun",
    fontSize: 10,
  }).toBlob();
  const base64 = await blobToBase64(blob);
  const download = await api.createXlsxDownload({ filename, base64 });
  triggerFileDownload(download.data.url, download.data.filename);
  return download.data;
};

const quotationWorkbookLogo = async (company, anchor = { row: 1, column: 1 }) => {
  const source = company.logoData || "/assets/finfast-logo.png";
  try {
    const response = await fetch(source);
    if (!response.ok) return [];
    const sourceBlob = await response.blob();
    const objectUrl = URL.createObjectURL(sourceBlob);
    const image = new Image();
    const dimensions = await new Promise((resolve, reject) => {
      image.onload = () => resolve({ width: image.naturalWidth, height: image.naturalHeight });
      image.onerror = () => reject(new Error("Logo could not be loaded"));
      image.src = objectUrl;
    });
    const sourceScale = Math.min(
      1,
      440 / Math.max(1, dimensions.width),
      200 / Math.max(1, dimensions.height),
    );
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(dimensions.width * sourceScale));
    canvas.height = Math.max(1, Math.round(dimensions.height * sourceScale));
    canvas.getContext("2d").drawImage(image, 0, 0, canvas.width, canvas.height);
    URL.revokeObjectURL(objectUrl);
    const content = await new Promise((resolve) =>
      canvas.toBlob(resolve, "image/png"),
    );
    if (!content) return [];
    const displayScale = Math.min(110 / canvas.width, 52 / canvas.height);
    return [
      {
        content,
        contentType: "image/png",
        width: Math.max(1, Math.round(canvas.width * displayScale)),
        height: Math.max(1, Math.round(canvas.height * displayScale)),
        dpi: 96,
        anchor,
        offsetX: 6,
        offsetY: 6,
        title: company.legalName || "Company logo",
        description: "โลโก้บริษัทผู้ออกใบเสนอราคา",
      },
    ];
  } catch {
    return [];
  }
};

const saveQuotationWorkbook = async (document) => {
  const { default: writeXlsxFile } = await import("write-excel-file/browser");
  const workbook = buildQuotationWorkbook({
    ...document,
    totals: {
      ...document.totals,
      bahtText: bahtText(document.totals.total),
    },
  });
  const images = await quotationWorkbookLogo(
    document.company,
    workbook.logoAnchor,
  );
  const rawBlob = await writeXlsxFile(workbook.data, {
    sheet: workbook.sheet,
    columns: workbook.columns,
    orientation: workbook.orientation,
    showGridLines: workbook.showGridLines,
    zoomScale: workbook.zoomScale,
    stickyRowsCount: workbook.headerRow,
    images,
  }, {
    fontFamily: "Sarabun",
    fontSize: 10,
  }).toBlob();
  const blob = new Blob([applyPrintFit(await rawBlob.arrayBuffer())], {
    type: rawBlob.type,
  });
  const filename = quotationExcelFilename(document.quoteNumber);
  const base64 = await blobToBase64(blob);
  const download = await api.createXlsxDownload({ filename, base64 });
  triggerFileDownload(download.data.url, download.data.filename);
  return download.data;
};

function App() {
  const knownPages = Object.values(rolePages).flat();
  const pageFromUrl = window.location.hash.replace(/^#\/?/, "");
  const [page, setPageState] = useState(
    knownPages.includes(pageFromUrl) ? pageFromUrl : "dashboard",
  );
  const [currentUser, setCurrentUser] = useState(null);
  const [authLoading, setAuthLoading] = useState(true);
  const [passwordOpen, setPasswordOpen] = useState(false);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [simpleMode, setSimpleMode] = useState(
    () => localStorage.getItem("finfast-simple-mode") !== "off",
  );
  const toggleSimpleMode = () => {
    setSimpleMode((current) => {
      const next = !current;
      localStorage.setItem("finfast-simple-mode", next ? "on" : "off");
      return next;
    });
  };
  const [catalog, setCatalog] = useState([]);
  const [shippingRates, setShippingRates] = useState([]);
  const [customers, setCustomers] = useState([]);
  const [quotes, setQuotes] = useState([]);
  const [dashboardData, setDashboardData] = useState(null);
  const [company, setCompany] = useState(initialCompany);
  const [issuerCompanies, setIssuerCompanies] = useState([initialCompany]);
  const [backendOnline, setBackendOnline] = useState(false);
  const [fontScale, setFontScale] = useState(
    () => localStorage.getItem("finfast-font-scale") || "comfortable",
  );
  const [toast, setToast] = useState("");
  const [builderKey, setBuilderKey] = useState(0);
  const [focusedQuoteId, setFocusedQuoteId] = useState(null);
  const [editingQuote, setEditingQuote] = useState(null);
  const [invoicePrefill, setInvoicePrefill] = useState(null);

  const setPage = (nextPage, options = {}) => {
    const resolvedPage = typeof nextPage === "function" ? nextPage(page) : nextPage;
    if (!knownPages.includes(resolvedPage)) return;
    if (currentUser && !pagesForUser(currentUser).includes(resolvedPage)) return;
    setPageState(resolvedPage);
    const url = `${window.location.pathname}${window.location.search}#${resolvedPage}`;
    if (options.replace || resolvedPage === page) window.history.replaceState({ finfastPage: resolvedPage }, "", url);
    else window.history.pushState({ finfastPage: resolvedPage }, "", url);
  };

  const pageMeta = {
    dashboard: ["ภาพรวม", "ติดตามงานขายและใบเสนอราคาของคุณ"],
    quotes: ["ใบเสนอราคา", "สร้างและจัดการเอกสารเสนอราคา"],
    invoices: ["ใบแจ้งหนี้ / ใบกำกับภาษี", "ออกใบแจ้งหนี้ ใบลดหนี้/เพิ่มหนี้ ติดตามการชำระเงิน"],
    receipts: ["ใบเสร็จรับเงิน", "บันทึกการรับชำระและออกใบเสร็จ · ใบรับรองหัก ณ ที่จ่าย"],
    purchases: ["จัดซื้อ / เจ้าหนี้", "ผู้ขาย · บิลซื้อ (ภาษีซื้อ) · หนังสือรับรองหัก ณ ที่จ่าย"],
    reports: ["รายงานการเงิน", "ภ.พ.30 · ภาษีซื้อ-ขายสุทธิ · ลูกหนี้ · วิเคราะห์การขาย"],
    customers: [
      "ข้อมูลลูกค้า",
      `${customers.length.toLocaleString("th-TH")} รายชื่อในฐานข้อมูล`,
    ],
    catalog: [
      "คลังสินค้า",
      `${catalog.length.toLocaleString("th-TH")} รายการจาก Price list`,
    ],
    shipping: [
      "ตารางค่าขนส่ง",
      `${shippingRates.length.toLocaleString("th-TH")} รายการพร้อมเลือกในใบเสนอราคา`,
    ],
    import: ["ศูนย์นำเข้าข้อมูล", "นำเข้า Excel, CSV, Word และตรวจสอบ PDF"],
    history: ["ประวัติใบเสนอราคา", "ค้นหาและตรวจสอบการเปลี่ยนแปลงย้อนหลัง"],
    approvals: [
      "ศูนย์อนุมัติเอกสาร",
      "ตรวจวงเงิน ตัดสินใจ และติดตามงานที่รออนุมัติ",
    ],
    users: ["ผู้ใช้งานและสิทธิ์", "จัดการทีมและบทบาทการเข้าถึงระบบ"],
    "login-activity": ["ประวัติเข้าใช้งาน", "ติดตามการเข้าสู่ระบบและออกจากระบบของผู้ใช้ทุกคน"],
    audit: ["Audit Log", "ตรวจสอบทุกการดำเนินการและ export หลักฐาน"],
    company: ["ข้อมูลบริษัท", "ข้อมูลทางกฎหมายและข้อมูลติดต่อที่แสดงบนเอกสาร"],
    settings: ["ตั้งค่าระบบ", "เลขเอกสาร ภาษี สกุลเงิน และการแสดงผล"],
  };

  useEffect(() => {
    const initialPage = knownPages.includes(pageFromUrl) ? pageFromUrl : "dashboard";
    window.history.replaceState({ finfastPage: initialPage }, "", `${window.location.pathname}${window.location.search}#${initialPage}`);
    const restorePage = (event) => {
      const hashPage = window.location.hash.replace(/^#\/?/, "");
      const restored = event.state?.finfastPage || hashPage;
      setPageState(knownPages.includes(restored) ? restored : "dashboard");
    };
    window.addEventListener("popstate", restorePage);
    return () => window.removeEventListener("popstate", restorePage);
  }, []);

  useEffect(() => {
    setUnauthorizedHandler(() => {
      setCurrentUser(null);
      setBackendOnline(false);
      setAuthLoading(false);
    });
    api
      .me()
      .then((response) => setCurrentUser(response.data))
      .catch(() => setCurrentUser(null))
      .finally(() => setAuthLoading(false));
    return () => setUnauthorizedHandler(null);
  }, []);

  useEffect(() => {
    if (!currentUser) return;
    const timer = window.setInterval(
      () =>
        api
          .me()
          .then((response) => setCurrentUser(response.data))
          .catch(() => {}),
      60000,
    );
    return () => window.clearInterval(timer);
  }, [currentUser?.id]);

  useEffect(() => {
    const factors = { standard: 1.4, comfortable: 1.65, large: 2.0 };
    document.documentElement.style.setProperty(
      "--font-scale",
      factors[fontScale] || factors.comfortable,
    );
    localStorage.setItem("finfast-font-scale", fontScale);
  }, [fontScale]);

  useEffect(() => {
    if (!currentUser || currentUser.mustChangePassword) return;
    let active = true;
    let retryTimer;
    const bootstrap = async () => {
      const results = await Promise.allSettled([
        api.health(),
        api.products(),
        api.customers("", "all"),
        api.quotations(),
        api.company(),
        api.issuerCompanies(),
        api.shippingRates(),
        api.dashboard(),
      ]);
      if (!active) return;
      const [, products, customerData, quoteData, companyData, issuerData, shippingData, dashboard] =
        results;
      if (products.status === "fulfilled") setCatalog(products.value.data);
      if (customerData.status === "fulfilled") setCustomers(customerData.value.data);
      if (quoteData.status === "fulfilled") setQuotes(quoteData.value.data);
      if (companyData.status === "fulfilled") setCompany(companyData.value.data);
      if (issuerData.status === "fulfilled")
        setIssuerCompanies(issuerData.value.data);
      if (shippingData.status === "fulfilled")
        setShippingRates(shippingData.value.data);
      if (dashboard.status === "fulfilled") setDashboardData(dashboard.value.data);
      const online = results.every((result) => result.status === "fulfilled");
      setBackendOnline(online);
      if (!online) retryTimer = window.setTimeout(bootstrap, 10000);
    };
    bootstrap();
    return () => {
      active = false;
      window.clearTimeout(retryTimer);
    };
  }, [currentUser?.id, currentUser?.mustChangePassword]);

  useEffect(() => {
    if (!currentUser || currentUser.mustChangePassword || page !== "dashboard")
      return;
    const refresh = () =>
      api
        .dashboard()
        .then((response) => setDashboardData(response.data))
        .catch(() => {});
    refresh();
    const timer = window.setInterval(refresh, 60000);
    return () => window.clearInterval(timer);
  }, [currentUser?.id, currentUser?.mustChangePassword, page]);

  useEffect(() => {
    if (currentUser?.mustChangePassword) setPasswordOpen(true);
    const allowed = pagesForUser(currentUser);
    if (currentUser && !allowed.includes(page)) setPage("dashboard", { replace: true });
  }, [currentUser, page]);

  // Each toast owns the dismiss timer. Leaving the previous one running meant a
  // second message inherited whatever was left of the first one's 2.8 seconds.
  const toastTimer = useRef(null);
  const notify = (message) => {
    setToast(message);
    if (toastTimer.current) window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => {
      toastTimer.current = null;
      setToast("");
    }, 2800);
  };
  useEffect(() => () => window.clearTimeout(toastTimer.current), []);

  const createQuote = () => {
    if (
      !["admin", "manager", "sales"].includes(currentUser?.role) ||
      !pagesForUser(currentUser).includes("quotes")
    )
      return notify("บัญชีนี้ไม่มีสิทธิ์สร้างใบเสนอราคา");
    setEditingQuote(null);
    setBuilderKey((v) => v + 1);
    setPage("quotes");
  };

  const createRevision = async (quote) => {
    if (!backendOnline)
      return notify("ต้องเชื่อมต่อฐานข้อมูลกลางก่อนสร้าง Revision");
    const revisionResponse = await api.createQuotationRevision(quote.id);
    const { data } = await api.quotation(revisionResponse.data.id);
    setEditingQuote(quotationDetailToEditor(data, revisionResponse.data));
    setQuotes((current) => [
      revisionResponse.data,
      ...current.filter((item) => item.id !== revisionResponse.data.id),
    ]);
    setBuilderKey((value) => value + 1);
    setPage("quotes");
    notify(
      `สร้าง ${quoteNumberLabel(revisionResponse.data)} แล้ว ต้นฉบับเดิมยังคงถูกล็อกไว้`,
    );
  };

  const createInvoiceFromQuotation = (quote) => {
    if (!backendOnline)
      return notify("ต้องเชื่อมต่อฐานข้อมูลกลางก่อนสร้างใบแจ้งหนี้");
    setInvoicePrefill(quote.id);
    setPage("invoices");
  };

  const editDraft = async (quote) => {
    if (!backendOnline)
      return notify("ต้องเชื่อมต่อฐานข้อมูลกลางก่อนเปิดฉบับร่าง");
    if (quote.status !== "draft")
      return notify("เปิดแก้ไขได้เฉพาะเอกสารฉบับร่าง");
    try {
      const { data } = await api.quotation(quote.id);
      setEditingQuote(quotationDetailToEditor(data));
      setBuilderKey((value) => value + 1);
      setPage("quotes");
    } catch (error) {
      notify(error.message || "ไม่สามารถเปิดฉบับร่างได้");
    }
  };

  const openQuoteFromDashboard = (quote) => {
    if (!quote?.id) return notify("ไม่พบข้อมูลเอกสารนี้ในฐานข้อมูลกลาง");
    setFocusedQuoteId(quote.id);
    setPage("history");
  };

  const addImported = async (products) => {
    if (!backendOnline)
      throw new Error("ต้องเชื่อมต่อฐานข้อมูลกลางก่อนนำเข้าสินค้า");
    const custom = products.map((product, index) => ({
      id: `IMP-${Date.now()}-${index + 1}`,
      sku: product.sku || `NEW-${String(index + 1).padStart(4, "0")}`,
      name: product.name || `สินค้าใหม่ ${index + 1}`,
      family: product.family || "สินค้านำเข้า",
      category: product.category || "สินค้าอื่น ๆ",
      sapItemCode: product.sapItemCode || null,
      size: product.size || "-",
      pn: product.pn || "-",
      thickness: product.thickness || "-",
      unit: product.unit || "ชิ้น",
      price:
        product.price === "" || product.price === null || product.price === undefined
          ? null
          : Number(product.price),
      sourcePage: 0,
      image: "/assets/products/pe100.png",
      active: true,
    }));
    await api.importProducts(
      custom.map((item) => ({
        sku: item.sku,
        sapItemCode: item.sapItemCode,
        name: item.name,
        family: item.family,
        category: item.category,
        size: item.size,
        pn: item.pn,
        thickness: item.thickness,
        unit: item.unit,
        price: item.price,
      })),
    );
    const refreshed = await api.products();
    setCatalog(refreshed.data);
    notify(`นำเข้าสินค้า ${products.length} รายการแล้ว`);
  };

  const cycleFontScale = () =>
    setFontScale((current) =>
      current === "standard"
        ? "comfortable"
        : current === "comfortable"
          ? "large"
          : "standard",
    );

  const saveCustomer = async (customer) => {
    if (!backendOnline)
      throw new Error("ต้องเชื่อมต่อฐานข้อมูลกลางก่อนบันทึกลูกค้า");
    if (customer.id) {
      const updated = await api.updateCustomer(customer.id, customer);
      setCustomers((current) =>
        current
          .map((item) =>
            item.id === customer.id ? { ...item, ...updated.data } : item,
          )
          .sort((a, b) => a.name.localeCompare(b.name, "th")),
      );
      notify("แก้ไขข้อมูลลูกค้าเรียบร้อย");
      return updated.data;
    }
    const created = await api.createCustomer(customer);
    setCustomers((current) =>
      [...current, created.data].sort((a, b) =>
        a.name.localeCompare(b.name, "th"),
      ),
    );
    notify("บันทึกข้อมูลลูกค้าเรียบร้อย");
    return created.data;
  };

  const changeCustomerStatus = async (customer, active, reason) => {
    if (!backendOnline)
      throw new Error("ต้องเชื่อมต่อฐานข้อมูลกลางก่อนจัดการสถานะลูกค้า");
    const response = await api.updateCustomerStatus(
      customer.id,
      active,
      reason,
      customer.version,
    );
    setCustomers((current) =>
      current.map((item) =>
        item.id === customer.id ? { ...item, ...response.data } : item,
      ),
    );
    notify(
      active
        ? "เปิดใช้งานลูกค้าเรียบร้อยแล้ว"
        : "พักการใช้งานลูกค้าเรียบร้อยแล้ว",
    );
    return response.data;
  };

  const saveManualProduct = async (product) => {
    if (!backendOnline)
      throw new Error("ต้องเชื่อมต่อฐานข้อมูลกลางก่อนเพิ่มสินค้า");
    const response = await api.createProduct(product);
    setCatalog((current) =>
      [response.data, ...current].sort((a, b) =>
        `${a.family} ${a.name}`.localeCompare(`${b.family} ${b.name}`, "th"),
      ),
    );
    notify("เพิ่มสินค้าในคลังเรียบร้อยแล้ว");
    return response.data;
  };

  const login = async (credentials) => {
    const response = await api.login(credentials);
    setCurrentUser(response.data);
    setPage("dashboard");
    return response.data;
  };

  const logout = async () => {
    try {
      await api.logout();
    } catch {
      // Local sign-out still clears client state if the session already expired.
    }
    setCurrentUser(null);
    setBackendOnline(false);
    setCatalog([]);
    setShippingRates([]);
    setCustomers([]);
    setQuotes([]);
    setDashboardData(null);
  };

  if (authLoading)
    return (
      <div className="auth-loading">
        <div className="brand-mark">
          <span />
        </div>
        <div className="spinner" />
        <p>กำลังตรวจสอบการเข้าสู่ระบบ...</p>
      </div>
    );
  if (!currentUser) return <LoginPage onLogin={login} />;

  const allowedPages = pagesForUser(currentUser);
  const visiblePages = simpleMode
    ? allowedPages.filter((page) => ESSENTIAL_PAGES.includes(page))
    : allowedPages;
  const canCreateQuote =
    ["admin", "manager", "sales"].includes(currentUser.role) &&
    allowedPages.includes("quotes");

  return (
    <div className="app-shell">
      <Sidebar
        page={page}
        onNavigate={setPage}
        open={sidebarOpen}
        onClose={() => setSidebarOpen(false)}
        user={currentUser}
        allowedPages={visiblePages}
        simpleMode={simpleMode}
        onToggleSimple={toggleSimpleMode}
        onLogout={logout}
        onProfile={() => setPasswordOpen(true)}
      />
      <div className="app-content">
        <Header
          title={pageMeta[page][0]}
          subtitle={pageMeta[page][1]}
          onMenu={() => setSidebarOpen(true)}
          onCreate={createQuote}
          canCreate={canCreateQuote}
          fontScale={fontScale}
          onFontScale={cycleFontScale}
        />
        <main className="workspace">
          {page === "dashboard" && (
            <Dashboard
              dashboard={dashboardData}
              onCreate={createQuote}
              onNavigate={setPage}
              onOpenQuote={openQuoteFromDashboard}
              allowedPages={allowedPages}
              canCreateQuote={canCreateQuote}
            />
          )}
          {page === "quotes" && (
            <QuoteBuilder
              key={builderKey}
              initialDocument={editingQuote}
              user={currentUser}
              approvalPolicy={company?.approvalPolicy}
              companies={issuerCompanies}
              catalog={catalog}
              shippingRates={shippingRates}
              customers={customers.filter(
                (customer) => customer.active !== false,
              )}
              backendOnline={backendOnline}
              onSave={async (payload, document) => {
                if (backendOnline) {
                  const isUpdate = Boolean(editingQuote?.id);
                  const response = isUpdate
                    ? await api.updateQuotation(editingQuote.id, {
                        ...payload,
                        version: editingQuote.savedQuote?.version,
                      })
                    : await api.createQuotation(payload);
                  const saved = {
                    ...response.data,
                    customer: payload.customer.name,
                  };
                  setQuotes((current) => [
                    saved,
                    ...current.filter((q) => q.id !== saved.id),
                  ]);
                  // Keep the whole document here, not just its id: a later save
                  // updates this quotation, so if the builder remounts (the user
                  // navigated away and back) it has to restore the same content
                  // instead of PATCHing a blank draft over the stored lines.
                  setEditingQuote({
                    id: response.data.id,
                    savedQuote: response.data,
                    skipApproval: document.skipApproval,
                    customer: document.customer,
                    issuerCompanyId: document.issuerCompanyId,
                    shippingRateId: document.shippingRateId,
                    shippingRate: document.shippingRate,
                    quote: {
                      ...document.quote,
                      number: response.data.number,
                      revisionNo: response.data.revisionNo || 0,
                    },
                    lines: document.lines,
                  });
                  api
                    .dashboard()
                    .then((result) => setDashboardData(result.data))
                    .catch(() => {});
                  notify(
                    isUpdate
                      ? "บันทึก Revision เรียบร้อยแล้ว"
                      : "บันทึกใบเสนอราคาเข้าฐานข้อมูลแล้ว",
                  );
                  return response.data;
                }
                throw new Error(
                  "ต้องเชื่อมต่อฐานข้อมูลกลางก่อนออกเลขใบเสนอราคา",
                );
              }}
              onSubmitApproval={async (id, options) => {
                const response = await api.submitQuotation(id, options);
                setQuotes((current) =>
                  current.map((item) =>
                    item.id === id ? { ...item, ...response.data } : item,
                  ),
                );
                notify(
                  response.data.status === "approved"
                    ? "เอกสารได้รับอนุมัติอัตโนมัติแล้ว"
                    : "ส่งเอกสารเข้าระบบอนุมัติแล้ว",
                );
                return response.data;
              }}
              notify={notify}
            />
          )}
          {page === "customers" && (
            <CustomerDirectory
              customers={customers}
              currentUser={currentUser}
              onSave={saveCustomer}
              onStatusChange={changeCustomerStatus}
              onOpenQuote={openQuoteFromDashboard}
              backendOnline={backendOnline}
              notify={notify}
            />
          )}
          {page === "history" && (
            <QuotationHistory
              quotes={quotes}
              focusedQuoteId={focusedQuoteId}
              onFocusedQuoteHandled={() => setFocusedQuoteId(null)}
              currentUser={currentUser}
              canManageQuotes={allowedPages.includes("quotes")}
              backendOnline={backendOnline}
              onEditDraft={editDraft}
              onCreateRevision={createRevision}
              onCreateInvoice={createInvoiceFromQuotation}
              canCreateInvoice={allowedPages.includes("invoices")}
              onQuoteUpdated={(updated) =>
                setQuotes((current) =>
                  current.map((item) =>
                    item.id === updated.id ? { ...item, ...updated } : item,
                  ),
                )
              }
              notify={notify}
            />
          )}
          {page === "approvals" && (
            <ApprovalCenter
              currentUser={currentUser}
              backendOnline={backendOnline}
              onQuotesChanged={() =>
                api
                  .quotations()
                  .then((result) => setQuotes(result.data))
                  .catch(() => {})
              }
              notify={notify}
            />
          )}
          {page === "users" && (
            <UserManagement
              backendOnline={backendOnline}
              currentUser={currentUser}
              allowedPages={allowedPages}
              onCurrentUserUpdated={(user) =>
                setCurrentUser((current) => ({ ...current, ...user }))
              }
              onChangeOwnPassword={() => setPasswordOpen(true)}
              notify={notify}
            />
          )}
          {page === "login-activity" && (
            <LoginActivity backendOnline={backendOnline} notify={notify} />
          )}
          {page === "audit" && <AuditLogCenter notify={notify} />}
          {(page === "company" || page === "settings") && (
            <CompanySettings
              key={page}
              company={company}
              issuerCompanies={issuerCompanies}
              section={page}
              backendOnline={backendOnline}
              fontScale={fontScale}
              onFontScale={setFontScale}
              onSaved={setCompany}
              onIssuersSaved={setIssuerCompanies}
              notify={notify}
            />
          )}
          {page === "catalog" && (
            <Catalog
              catalog={catalog}
              backendOnline={backendOnline}
              canCreate={
                ["admin", "manager"].includes(currentUser.role) ||
                (currentUser.role === "sales" &&
                  Boolean(currentUser.canManageProducts))
              }
              onCreate={saveManualProduct}
              notify={notify}
            />
          )}
          {page === "shipping" && (
            <ShippingRateManagement
              backendOnline={backendOnline}
              canManage={["admin", "manager"].includes(currentUser.role)}
              onActiveRatesChanged={setShippingRates}
              notify={notify}
            />
          )}
          {page === "import" && (
            <Suspense fallback={<div className="panel-loading"><div className="spinner" />กำลังโหลดศูนย์นำเข้า...</div>}>
              <ImportCenter
                onImport={addImported}
                notify={notify}
                backendOnline={backendOnline}
                catalog={catalog}
              />
            </Suspense>
          )}
          {(page === "invoices" || page === "receipts") && (
            <Suspense fallback={<div className="panel-loading"><div className="spinner" />กำลังโหลด...</div>}>
              <BillingCenter
                mode={page}
                currentUser={currentUser}
                notify={notify}
                backendOnline={backendOnline}
                prefillQuotationId={page === "invoices" ? invoicePrefill : null}
                onConsumePrefill={() => setInvoicePrefill(null)}
                onNavigate={setPage}
              />
            </Suspense>
          )}
          {page === "reports" && (
            <Suspense fallback={<div className="panel-loading"><div className="spinner" />กำลังโหลดรายงาน...</div>}>
              <ReportsCenter notify={notify} backendOnline={backendOnline} />
            </Suspense>
          )}
          {page === "purchases" && (
            <Suspense fallback={<div className="panel-loading"><div className="spinner" />กำลังโหลด...</div>}>
              <PurchasesCenter notify={notify} backendOnline={backendOnline} currentUser={currentUser} />
            </Suspense>
          )}
        </main>
      </div>
      <MobileNav page={page} onNavigate={setPage} allowedPages={visiblePages} />
      {passwordOpen && (
        <PasswordModal
          user={currentUser}
          required={currentUser.mustChangePassword}
          onClose={() =>
            !currentUser.mustChangePassword && setPasswordOpen(false)
          }
          onChanged={() => {
            setCurrentUser((user) => ({ ...user, mustChangePassword: false }));
            setPasswordOpen(false);
            notify("เปลี่ยนรหัสผ่านเรียบร้อยแล้ว");
          }}
          notify={notify}
        />
      )}
      {toast && (
        <div className="toast">
          <CheckCircle2 size={19} />
          {toast}
        </div>
      )}
    </div>
  );
}

function LoginPage({ onLogin }) {
  const [form, setForm] = useState({
    companyCode: "FINFAST",
    username: "",
    password: "",
  });
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const submit = async (event) => {
    event.preventDefault();
    setLoading(true);
    setError("");
    try {
      await onLogin(form);
    } catch (loginError) {
      setError(loginError.message || "ไม่สามารถเข้าสู่ระบบได้");
    } finally {
      setLoading(false);
    }
  };
  return (
    <main className="login-page">
      <section className="login-showcase">
        <div className="login-brand">
          <div className="brand-mark">
            <span />
          </div>
          <div>
            <strong>Finfast Quote</strong>
            <small>Quotation studio</small>
          </div>
        </div>
        <div className="login-copy">
          <span className="eyebrow dark">
            <ShieldCheck size={15} />
            SECURE WORKSPACE
          </span>
          <h1>
            ระบบจัดทำใบเสนอราคา
            <br />
            Finfast Quotation Studio
          </h1>
          <p>
            ข้อมูลลูกค้า ราคา และเอกสารของทีมถูกจัดเก็บในฐานข้อมูลกลาง
            พร้อมสิทธิ์การเข้าถึงตามหน้าที่
          </p>
          <div className="login-features">
            <span>
              <CheckCircle2 />
              Session ปลอดภัย
            </span>
            <span>
              <CheckCircle2 />
              สิทธิ์ตามบทบาท
            </span>
            <span>
              <CheckCircle2 />
              ติดตามผู้ใช้ออนไลน์
            </span>
          </div>
        </div>
        <small className="login-version">
          Finfast Quotation System · PostgreSQL
        </small>
      </section>
      <section className="login-form-side">
        <form className="login-card" onSubmit={submit}>
          <div className="login-icon">
            <LockKeyhole size={25} />
          </div>
          <h2>เข้าสู่ระบบ</h2>
          <p>ใช้บัญชีที่ผู้ดูแลระบบกำหนดให้คุณ</p>
          {error && (
            <div className="login-error">
              <Info size={17} />
              {error}
            </div>
          )}
          <label>
            <span>รหัสบริษัท</span>
            <input
              required
              value={form.companyCode}
              onChange={(event) =>
                setForm({
                  ...form,
                  companyCode: event.target.value.toUpperCase(),
                })
              }
              autoComplete="organization"
            />
          </label>
          <label>
            <span>ชื่อผู้ใช้</span>
            <input
              required
              value={form.username}
              onChange={(event) =>
                setForm({ ...form, username: event.target.value })
              }
              autoComplete="username"
              placeholder="ชื่อผู้ใช้"
            />
          </label>
          <label>
            <span>รหัสผ่าน</span>
            <PasswordInput
              required
              value={form.password}
              onChange={(value) => setForm({ ...form, password: value })}
              autoComplete="current-password"
            />
          </label>
          <button
            className="primary-button full login-submit"
            disabled={loading}
          >
            {loading ? (
              <RefreshCw className="spin-icon" size={18} />
            ) : (
              <LogIn size={18} />
            )}
            {loading ? "กำลังเข้าสู่ระบบ..." : "เข้าสู่ระบบ"}
          </button>
          <div className="login-help">
            <ShieldCheck size={15} />
            <span>บัญชีจะถูกล็อกชั่วคราวเมื่อกรอกรหัสผ่านผิดหลายครั้ง</span>
          </div>
        </form>
      </section>
    </main>
  );
}

function PasswordInput({
  value,
  onChange,
  required = false,
  minLength,
  autoComplete,
}) {
  const [visible, setVisible] = useState(false);
  return (
    <div className="password-input-wrap">
      <input
        required={required}
        minLength={minLength}
        type={visible ? "text" : "password"}
        autoComplete={autoComplete}
        value={value}
        onChange={(event) => onChange(event.target.value)}
      />
      <button
        type="button"
        className="password-visibility"
        onClick={() => setVisible((current) => !current)}
      >
        {visible ? "ซ่อน" : "แสดง"}
      </button>
      {value && <small className="password-count">{value.length} ตัว</small>}
    </div>
  );
}

function PasswordModal({ user, required, onClose, onChanged, notify }) {
  const [form, setForm] = useState({
    currentPassword: "",
    newPassword: "",
    confirmPassword: "",
  });
  const [saving, setSaving] = useState(false);
  const submit = async (event) => {
    event.preventDefault();
    if (form.newPassword !== form.confirmPassword)
      return notify("รหัสผ่านใหม่และการยืนยันไม่ตรงกัน");
    setSaving(true);
    try {
      await api.changePassword({
        currentPassword: form.currentPassword,
        newPassword: form.newPassword,
      });
      onChanged();
    } catch (error) {
      notify(error.message);
    } finally {
      setSaving(false);
    }
  };
  return (
    <div className="modal-backdrop">
      <form className="customer-modal password-modal" onSubmit={submit}>
        <div className="modal-head">
          <div>
            <h2>
              {required ? "ตั้งรหัสผ่านใหม่ก่อนใช้งาน" : "เปลี่ยนรหัสผ่าน"}
            </h2>
            <p>{user.username} · Session อื่นจะออกจากระบบอัตโนมัติ</p>
          </div>
          {!required && (
            <button type="button" className="icon-button" onClick={onClose}>
              <X />
            </button>
          )}
        </div>
        <div className="password-policy">
          <KeyRound size={19} />
          <div>
            <strong>รหัสผ่านแบบง่าย</strong>
            <p>อย่างน้อย 6 ตัวอักษร ไม่บังคับรูปแบบพิเศษ</p>
          </div>
        </div>
        <div className="form-grid">
          <label className="field">
            <span>รหัสผ่านปัจจุบัน</span>
            <PasswordInput
              required
              value={form.currentPassword}
              onChange={(value) => setForm({ ...form, currentPassword: value })}
              autoComplete="current-password"
            />
          </label>
          <label className="field">
            <span>รหัสผ่านใหม่</span>
            <PasswordInput
              required
              minLength="6"
              value={form.newPassword}
              onChange={(value) => setForm({ ...form, newPassword: value })}
              autoComplete="new-password"
            />
          </label>
          <label className="field">
            <span>ยืนยันรหัสผ่านใหม่</span>
            <PasswordInput
              required
              minLength="6"
              value={form.confirmPassword}
              onChange={(value) => setForm({ ...form, confirmPassword: value })}
              autoComplete="new-password"
            />
          </label>
        </div>
        <div className="modal-actions">
          {!required && (
            <button
              type="button"
              className="secondary-button"
              onClick={onClose}
            >
              ยกเลิก
            </button>
          )}
          <button className="primary-button" disabled={saving}>
            {saving ? (
              <RefreshCw className="spin-icon" size={17} />
            ) : (
              <KeyRound size={17} />
            )}
            {saving ? "กำลังเปลี่ยน..." : "เปลี่ยนรหัสผ่าน"}
          </button>
        </div>
      </form>
    </div>
  );
}

function Dashboard({
  dashboard,
  onCreate,
  onNavigate,
  onOpenQuote,
  allowedPages,
  canCreateQuote,
}) {
  const recentQuotes = dashboard?.recentQuotations || [];
  const monthDifference = dashboard
    ? dashboard.quotesThisMonth - dashboard.quotesPreviousMonth
    : 0;
  const monthComparison = !dashboard
    ? "กำลังโหลดจากฐานข้อมูล..."
    : `${monthDifference >= 0 ? "+" : ""}${monthDifference} ใบจากเดือนก่อน`;
  const closeComparison = !dashboard
    ? "กำลังโหลดจากฐานข้อมูล..."
    : dashboard.closeRate30Days === null
      ? "ยังไม่มีการตัดสินใน 30 วัน"
      : dashboard.closeRateChange === null
        ? "ยังไม่มีข้อมูลก่อนหน้าให้เทียบ"
        : `${dashboard.closeRateChange >= 0 ? "+" : ""}${dashboard.closeRateChange}% เทียบ 30 วันก่อน`;
  const stats = [
    {
      label: "ใบเสนอราคาเดือนนี้",
      value: dashboard
        ? dashboard.quotesThisMonth.toLocaleString("th-TH")
        : "—",
      sub: monthComparison,
      type: "quote",
      tone: "green",
    },
    {
      label: "มูลค่าใบเสนอราคาเดือนนี้",
      value: dashboard ? `฿${shortMoney(dashboard.valueThisMonth)}` : "—",
      sub: `Revision ล่าสุด · ไม่รวมยกเลิก/ไม่อนุมัติ`,
      type: "value",
      tone: "blue",
    },
    {
      label: "สินค้าพร้อมใช้",
      value: dashboard ? dashboard.activeProducts.toLocaleString("th-TH") : "—",
      sub: "ข้อมูลจริงจากคลังสินค้า",
      type: "product",
      tone: "lime",
    },
    {
      label: "อัตราอนุมัติ 30 วัน",
      value:
        dashboard && dashboard.closeRate30Days !== null
          ? `${dashboard.closeRate30Days}%`
          : "—",
      sub: closeComparison,
      type: "file",
      tone: "amber",
    },
  ];
  return (
    <div className="dashboard-page page-stack">
      <section className="hero-card">
        <div className="hero-copy">
          <div className="eyebrow">
            <Zap size={15} fill="currentColor" />
            QUOTATION STUDIO
          </div>
          <h2>
            ออกใบเสนอราคา
            <br />
            <span>ง่าย เร็ว แม่นยำ</span>
          </h2>
          <p>
            เลือกสินค้าจาก Price list กลาง ระบบคิดส่วนลด ภาษี
            และจัดเอกสารให้พร้อมส่งอัตโนมัติ
          </p>
          <div className="hero-assurance" aria-label="จุดเด่นของระบบใบเสนอราคา">
            <span>
              <Database size={15} />
              Price list กลาง
            </span>
            <span>
              <CircleDollarSign size={15} />
              คำนวณอัตโนมัติ
            </span>
            <span>
              <FileCheck2 size={15} />
              เอกสารพร้อมส่ง
            </span>
          </div>
          {canCreateQuote && (
            <button className="hero-button" onClick={onCreate}>
              <Plus size={19} />
              สร้างใบเสนอราคาใหม่
              <ArrowRight size={18} />
            </button>
          )}
        </div>
        <div className="hero-visual">
          <div className="document-card back" />
          <div className="document-card front">
            <div className="doc-head">
              <div className="mini-logo" />
              <span>QUOTATION</span>
            </div>
            <div className="doc-lines">
              <i />
              <i />
              <i />
            </div>
            <div className="doc-table">
              <i />
              <i />
              <i />
              <i />
            </div>
            <div className="doc-total">
              <span>ยอดล่าสุด</span>
              <strong>
                {dashboard
                  ? `฿${shortMoney(dashboard.latestQuotationValue)}`
                  : "—"}
              </strong>
            </div>
          </div>
          <div className="float-badge badge-one">
            <BadgeCheck size={18} />
            {dashboard?.followUpCount ?? "—"} งานติดตาม
          </div>
          <div className="float-badge badge-two">
            <Clock3 size={17} />
            {dashboard?.quotesThisMonth ?? "—"} ใบเดือนนี้
          </div>
        </div>
      </section>

      <section className="stat-grid">
        {stats.map((stat) => (
          <article className="stat-card" key={stat.label}>
            <div className={`stat-icon ${stat.tone}`}>
              <StatIcon type={stat.type} />
            </div>
            <div>
              <p>{stat.label}</p>
              <strong>{stat.value}</strong>
              <small>{stat.sub}</small>
            </div>
          </article>
        ))}
      </section>

      <div className="dashboard-grid">
        <section className="panel recent-panel">
          <div className="panel-head">
            <div>
              <h3>ใบเสนอราคาล่าสุด</h3>
              <p>รายการที่แก้ไขล่าสุดของทีม</p>
            </div>
            {allowedPages.includes("history") && (
              <button
                className="text-button"
                onClick={() => onNavigate("history")}
              >
                ดูทั้งหมด
                <ArrowRight size={16} />
              </button>
            )}
          </div>
          <div className="quote-list">
            {recentQuotes.map((quote) => (
              <div className="quote-row" key={quote.id || quote.number}>
                <div className="file-tile">
                  <FileText size={20} />
                </div>
                <div className="quote-main">
                  <strong>{quoteNumberLabel(quote)}</strong>
                  <span>{quote.customer}</span>
                </div>
                <div className="quote-date">{thaiDate(quote.date)}</div>
                <strong className="quote-value">฿{money(quote.total)}</strong>
                <span className={`status status-${quote.status}`}>
                  {statusThai[quote.status] || quote.status}
                </span>
                {(allowedPages.includes("history") ||
                  allowedPages.includes("quotes") ||
                  allowedPages.includes("approvals")) && (
                  <button
                    className="icon-button"
                    onClick={() => onOpenQuote(quote)}
                    aria-label={`ดูรายละเอียด ${quote.number}`}
                    title="ดูรายละเอียดเอกสาร"
                  >
                    <Eye size={18} />
                  </button>
                )}
              </div>
            ))}
            {dashboard && recentQuotes.length === 0 && (
              <div className="empty-state">
                <div className="empty-icon">
                  <FileText size={28} />
                </div>
                <h3>ยังไม่มีใบเสนอราคา</h3>
                <p>เมื่อบันทึกใบเสนอราคา รายการล่าสุดจะแสดงที่นี่อัตโนมัติ</p>
              </div>
            )}
          </div>
        </section>
        <section className="panel quick-panel">
          <div className="panel-head">
            <div>
              <h3>เครื่องมือด่วน</h3>
              <p>งานที่ใช้เป็นประจำ</p>
            </div>
          </div>
          <div className="quick-actions">
            {canCreateQuote && (
              <button onClick={onCreate}>
                <span className="quick-icon primary">
                  <Plus />
                </span>
                <div>
                  <strong>สร้างใบเสนอราคา</strong>
                  <small>เริ่มเอกสารใหม่</small>
                </div>
                <ArrowRight size={17} />
              </button>
            )}
            {allowedPages.includes("catalog") && (
              <button onClick={() => onNavigate("catalog")}>
                <span className="quick-icon blue">
                  <Search />
                </span>
                <div>
                  <strong>ค้นหาสินค้า</strong>
                  <small>
                    {dashboard
                      ? dashboard.activeProducts.toLocaleString("th-TH")
                      : "—"}{" "}
                    รายการพร้อมใช้
                  </small>
                </div>
                <ArrowRight size={17} />
              </button>
            )}
            {allowedPages.includes("import") && (
              <button onClick={() => onNavigate("import")}>
                <span className="quick-icon amber">
                  <Import />
                </span>
                <div>
                  <strong>นำเข้าราคาใหม่</strong>
                  <small>Excel, CSV, Word · พรีวิว PDF</small>
                </div>
                <ArrowRight size={17} />
              </button>
            )}
          </div>
          <div className="online-team">
            <div className="online-team-head"><div><span className="online-dot" /><strong>ผู้ใช้ออนไลน์</strong></div><span>{dashboard?.onlineUsers?.length ?? 0} คน</span></div>
            <div className="online-user-list">
              {(dashboard?.onlineUsers || []).map((onlineUser) => <div className="online-user" key={onlineUser.id}><span className="online-avatar">{onlineUser.displayName?.slice(0, 1) || "U"}<i /></span><div><strong>{onlineUser.displayName}</strong><small>{onlineUser.jobTitle || roleLabels[onlineUser.role] || onlineUser.role}</small></div></div>)}
              {dashboard && !dashboard.onlineUsers?.length && <p className="online-empty">ยังไม่มีผู้ใช้ออนไลน์ใน {dashboard.onlineWindowMinutes || 5} นาทีล่าสุด</p>}
            </div>
            <small className="online-window">อัปเดตจากกิจกรรมใน {dashboard?.onlineWindowMinutes || 5} นาทีล่าสุด</small>
          </div>
        </section>
      </div>
    </div>
  );
}

function CustomerSearchSelect({ customers, customer, onSelect }) {
  const [query, setQuery] = useState(customer?.name || "");
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const rootRef = useRef(null);
  const results = useMemo(
    () => filterCustomers(customers, query),
    [customers, query],
  );

  useEffect(() => {
    setQuery(customer?.name || "");
  }, [customer?.id, customer?.name]);

  useEffect(() => {
    setActiveIndex(0);
  }, [query]);

  useEffect(() => {
    const closeOnOutsideClick = (event) => {
      if (!rootRef.current?.contains(event.target)) setOpen(false);
    };
    document.addEventListener("pointerdown", closeOnOutsideClick);
    return () => document.removeEventListener("pointerdown", closeOnOutsideClick);
  }, []);

  const chooseCustomer = (item) => {
    onSelect(item);
    setQuery(item.name || item.code || "");
    setOpen(false);
  };

  const handleKeyDown = (event) => {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setOpen(true);
      if (results.length)
        setActiveIndex((current) => Math.min(current + 1, results.length - 1));
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      setActiveIndex((current) => Math.max(current - 1, 0));
    } else if (event.key === "Enter" && open && results[activeIndex]) {
      event.preventDefault();
      chooseCustomer(results[activeIndex]);
    } else if (event.key === "Escape") {
      setOpen(false);
    }
  };

  return (
    <div className="field span-2 customer-combobox" ref={rootRef}>
      <label htmlFor="quote-customer-search">
        <span>เลือกลูกค้า / บริษัท</span>
      </label>
      <div className="customer-combobox-control">
        <Search size={16} />
        <input
          id="quote-customer-search"
          type="search"
          value={query}
          placeholder="พิมพ์ชื่อ รหัสลูกค้า เลขภาษี หรือเบอร์โทร..."
          autoComplete="off"
          role="combobox"
          aria-autocomplete="list"
          aria-expanded={open}
          aria-controls="quote-customer-results"
          aria-activedescendant={
            open && results[activeIndex]
              ? `quote-customer-option-${activeIndex}`
              : undefined
          }
          onFocus={(event) => {
            event.target.select();
            setOpen(true);
          }}
          onChange={(event) => {
            const nextQuery = event.target.value;
            setQuery(nextQuery);
            if (nextQuery !== (customer?.name || ""))
              onSelect({ ...initialCustomer, name: nextQuery });
            setOpen(true);
          }}
          onKeyDown={handleKeyDown}
        />
        <ChevronDown size={16} className={open ? "open" : ""} />
      </div>
      {open && (
        <div
          className="customer-combobox-results"
          id="quote-customer-results"
          role="listbox"
        >
          {results.length ? (
            results.map((item, index) => (
              <button
                type="button"
                id={`quote-customer-option-${index}`}
                role="option"
                aria-selected={String(item.id) === String(customer?.id)}
                className={index === activeIndex ? "active" : ""}
                key={item.id || `${item.code}-${item.name}`}
                onMouseEnter={() => setActiveIndex(index)}
                onClick={() => chooseCustomer(item)}
              >
                <strong>{item.name || "ไม่ระบุชื่อ"}</strong>
                <small>
                  {[item.code || item.sapCardCode, item.phone, item.taxId]
                    .filter(Boolean)
                    .join(" · ") || "ไม่มีข้อมูลเพิ่มเติม"}
                </small>
              </button>
            ))
          ) : (
            <p>ไม่พบลูกค้าที่ตรงกับคำค้นหา</p>
          )}
        </div>
      )}
    </div>
  );
}

function QuoteBuilder({
  initialDocument,
  user,
  approvalPolicy,
  companies,
  catalog,
  shippingRates = [],
  customers,
  backendOnline,
  onSave,
  onSubmitApproval,
  notify,
}) {
  const [step, setStep] = useState(1);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [customer, setCustomer] = useState(
    initialDocument?.customer || initialCustomer,
  );
  const defaultCompany =
    companies.find((item) => item.isDefault) || companies[0] || initialCompany;
  const [issuerCompanyId, setIssuerCompanyId] = useState(
    initialDocument?.issuerCompanyId || defaultCompany.id || "",
  );
  const selectedCompany =
    companies.find((item) => item.id === issuerCompanyId) || defaultCompany;
  const [quote, setQuote] = useState(
    initialDocument?.quote || {
      number: "DRAFT",
      revisionNo: 0,
      date: dateInput(),
      validity: 3,
      vat: defaultCompany.defaultTaxRate ?? 7,
      credit: "เครดิต 30 วัน นับจากวางบิล",
      delivery: "20-25 วัน หลังจากได้รับใบสั่งซื้อสินค้า",
      note: "",
      taxInclusive: false,
    },
  );
  const [shippingRateId, setShippingRateId] = useState(
    initialDocument?.shippingRateId || "",
  );
  const [customShipping, setCustomShipping] = useState({
    name:
      initialDocument?.shippingRateId === "custom"
        ? initialDocument.shippingRate?.name || "ค่าขนส่ง"
        : "ค่าขนส่ง",
    description:
      initialDocument?.shippingRateId === "custom"
        ? initialDocument.shippingRate?.description || ""
        : "",
    amount:
      initialDocument?.shippingRateId === "custom"
        ? initialDocument.shippingRate?.amount ?? ""
        : "",
  });
  const selectedShippingRate =
    shippingRateId === "custom"
      ? {
          id: null,
          code: "CUSTOM",
          name: customShipping.name.trim() || "ค่าขนส่ง",
          description: customShipping.description.trim() || null,
          amount: Number(customShipping.amount || 0),
          custom: true,
        }
      : (initialDocument?.shippingRate?.id === shippingRateId
          ? initialDocument.shippingRate
          : null) || shippingRates.find((item) => item.id === shippingRateId);
  const shippingAmount = satang(Number(selectedShippingRate?.amount || 0));
  const [lines, setLines] = useState(initialDocument?.lines || []);
  const [saving, setSaving] = useState(false);
  const idempotencyKeyRef = useRef(globalThis.crypto?.randomUUID?.() || null);
  const [savedQuote, setSavedQuote] = useState(
    initialDocument?.savedQuote || null,
  );
  const [skipApproval, setSkipApproval] = useState(
    Boolean(user?.canBypassQuotationApproval && initialDocument?.skipApproval),
  );
  // With approvals switched off every submission is confirmed immediately, so a
  // "ส่งอนุมัติ" button and a bypass toggle would describe a queue that does not
  // exist. Mirrors approvalControlsVisible() in server/approval-policy.js.
  const approvalsEnabled = Boolean(approvalPolicy?.enabled);
  const showBypassToggle =
    approvalsEnabled && Boolean(user?.canBypassQuotationApproval);
  const customerSectionRef = useRef(null);
  const itemsSectionRef = useRef(null);
  const summarySectionRef = useRef(null);
  const isEditableDraft =
    quote.number === "DRAFT" || savedQuote?.status === "draft";
  const salesPerson = {
    name: user?.displayName || "-",
    title: user?.jobTitle || roleLabels[user?.role] || "ผู้เสนอราคา",
  };

  useEffect(() => {
    if (companies.some((item) => item.id === issuerCompanyId)) return;
    const issuer = companies.find((item) => item.isDefault) || companies[0];
    if (issuer?.id) setIssuerCompanyId(issuer.id);
  }, [companies, issuerCompanyId]);

  useEffect(() => {
    if (!user?.canBypassQuotationApproval) setSkipApproval(false);
  }, [user?.canBypassQuotationApproval]);

  // Mirror the server's rounding (satang per line, then derive from the rounded
  // figures) so the preview shows exactly what gets stored, and so the printed
  // amount and the Thai baht text below it always agree.
  const subtotal = satang(
    lines.reduce((sum, line) => sum + satang(line.qty * line.price), 0),
  );
  const discount = satang(
    lines.reduce(
      (sum, line) =>
        sum +
        satang(
          satang(line.qty * line.price) *
            discountChainFraction(line.discountSteps),
        ),
      0,
    ),
  );
  const amount = satang(subtotal - discount + shippingAmount);
  const beforeVat = quote.taxInclusive
    ? satang(amount / (1 + quote.vat / 100))
    : amount;
  const vat = quote.taxInclusive
    ? satang(amount - beforeVat)
    : satang(beforeVat * (quote.vat / 100));
  const total = quote.taxInclusive ? amount : satang(beforeVat + vat);

  const addProduct = (product) => {
    setLines((current) => {
      const found = current.find((line) => line.id === product.id);
      if (found)
        return current.map((line) =>
          line.id === product.id ? { ...line, qty: line.qty + 1 } : line,
        );
      return [...current, { ...product, qty: 1, discountSteps: [] }];
    });
    notify("เพิ่มสินค้าในใบเสนอราคาแล้ว");
  };
  // Tiered discounts are edited as a chain. A line with a single step behaves
  // exactly as the old single field did.
  const withSteps = (line) =>
    line.discountSteps?.length ? [...line.discountSteps] : [0];
  const updateDiscountStep = (id, index, value) =>
    setLines((current) =>
      current.map((line) => {
        if (line.id !== id) return line;
        const steps = withSteps(line);
        steps[index] = Number(value) || 0;
        return { ...line, discountSteps: steps };
      }),
    );
  const addDiscountStep = (id) =>
    setLines((current) =>
      current.map((line) =>
        line.id === id && withSteps(line).length < MAX_DISCOUNT_STEPS
          ? { ...line, discountSteps: [...withSteps(line), 0] }
          : line,
      ),
    );
  const removeDiscountStep = (id, index) =>
    setLines((current) =>
      current.map((line) =>
        line.id === id
          ? { ...line, discountSteps: withSteps(line).filter((_, at) => at !== index) }
          : line,
      ),
    );
  const updateLine = (id, field, value) =>
    setLines((current) =>
      current.map((line) =>
        line.id === id
          ? { ...line, [field]: field === "price" && value === "" ? "" : Number(value) }
          : line,
      ),
    );
  const removeLine = (id) =>
    setLines((current) => current.filter((line) => line.id !== id));
  const save = async () => {
    if (saving) return;
    if (!isEditableDraft)
      return notify(`ใบเสนอราคา ${quoteNumberLabel(quote)} ไม่อยู่ในสถานะร่าง`);
    if (!lines.length) return notify("กรุณาเพิ่มสินค้าอย่างน้อย 1 รายการ");
    if (
      lines.some(
        (line) =>
          !Number.isFinite(Number(line.qty)) ||
          Number(line.qty) <= 0 ||
          line.price === "" ||
          line.price === null ||
          line.price === undefined ||
          !Number.isFinite(Number(line.price)) ||
          Number(line.price) < 0 ||
          normalizeDiscountSteps(line.discountSteps).some(
            (step) => !Number.isFinite(Number(step)) || Number(step) < 0 || Number(step) > 100,
          ),
      )
    )
      return notify("กรุณาตรวจสอบจำนวน ราคา และส่วนลดของสินค้าทุกรายการ");
    if (!Number.isFinite(Number(quote.vat)) || Number(quote.vat) < 0 || Number(quote.vat) > 100)
      return notify("กรุณาระบุอัตรา VAT ที่ถูกต้อง");
    if (!customer?.id)
      return notify("กรุณาเลือกลูกค้าจากผลการค้นหาก่อนบันทึก");
    if (
      shippingRateId === "custom" &&
      (!customShipping.name.trim() ||
        customShipping.amount === "" ||
        Number(customShipping.amount) < 0)
      )
      return notify("กรุณาระบุชื่อและราคาค่าขนส่ง");
    if (shippingRateId === "custom" && !Number.isFinite(Number(customShipping.amount)))
      return notify("กรุณาระบุค่าขนส่งที่เป็นตัวเลข");
    if (!backendOnline)
      return notify("ต้องเชื่อมต่อฐานข้อมูลกลางก่อนออกเลขใบเสนอราคา");
    setSaving(true);
    try {
      const saved = await onSave(
        {
        issuerCompanyId: selectedCompany.id,
        shippingRateId:
          shippingRateId === "custom" ? null : selectedShippingRate?.id || null,
        shippingRateVersion:
          shippingRateId === "custom"
            ? null
            : selectedShippingRate?.version || null,
        customShipping:
          shippingRateId === "custom"
            ? {
                name: customShipping.name.trim(),
                description: customShipping.description.trim() || null,
                amount: Number(customShipping.amount),
              }
            : null,
        number: quote.number,
        total,
        customer,
        quoteDate: quote.date,
        validityDays: quote.validity,
        taxRate: quote.vat,
        taxInclusive: Boolean(quote.taxInclusive),
        idempotencyKey: idempotencyKeyRef.current || undefined,
        creditTerms: quote.credit,
        deliveryTerms: quote.delivery,
        notes: quote.note,
        skipApproval,
        lines: lines.map((line) => ({
          // Reloaded lines carry an explicit productId (a real product id or null
          // for ad-hoc lines). New catalog lines have no productId — their id IS the
          // product id — so recover it from the id; new custom lines resolve to null.
          productId:
            line.productId !== undefined
              ? line.productId
              : /^[0-9a-f]{8}-[0-9a-f-]{27}$/i.test(line.id)
                ? line.id
                : null,
          sku: line.sku || null,
          description: line.name,
          quantity: line.qty,
          unit: line.unit,
          unitPrice: line.price,
          discountSteps: normalizeDiscountSteps(line.discountSteps),
        })),
        },
        // The builder unmounts when the user leaves this page, so hand the live
        // document up as well: restoring from an id alone rebuilds a blank draft
        // that still saves over the stored quotation.
        {
          customer,
          issuerCompanyId: selectedCompany.id,
          shippingRateId,
          shippingRate: selectedShippingRate,
          skipApproval,
          quote,
          lines,
        },
      );
      if (saved?.number) {
        setQuote((current) => ({
          ...current,
          number: saved.number,
          revisionNo: saved.revisionNo || 0,
        }));
        setSavedQuote(saved);
      }
    } catch (error) {
      notify(error.message || "ไม่สามารถบันทึกใบเสนอราคาได้");
    } finally {
      setSaving(false);
    }
  };
  const submitForApproval = async () => {
    if (!savedQuote?.id || saving) return;
    setSaving(true);
    try {
      const updated = await onSubmitApproval(savedQuote.id, { skipApproval });
      setSavedQuote(updated);
    } catch (error) {
      notify(error.message || "ไม่สามารถส่งเอกสารเพื่ออนุมัติได้");
    } finally {
      setSaving(false);
    }
  };

  const selectCustomer = (selectedCustomer) =>
    setCustomer({ ...(selectedCustomer || initialCustomer) });
  const goToStep = (nextStep) => {
    setStep(nextStep);
    [customerSectionRef, itemsSectionRef, summarySectionRef][
      nextStep - 1
    ]?.current?.scrollIntoView({ behavior: "smooth", block: "start" });
  };
  const selectIssuerCompany = (id) => {
    const issuer = companies.find((item) => item.id === id);
    setIssuerCompanyId(id);
    if (issuer)
      setQuote((current) => ({
        ...current,
        vat: issuer.defaultTaxRate ?? current.vat,
      }));
  };

  return (
    <div className="quote-builder page-stack">
      <div className="builder-toolbar">
        <div className="steps">
          {["ลูกค้า", "สินค้า", "สรุป"].map((label, index) => (
            <button
              key={label}
              className={
                step === index + 1 ? "active" : step > index + 1 ? "done" : ""
              }
              onClick={() => goToStep(index + 1)}
            >
              <span>{step > index + 1 ? <Check size={14} /> : index + 1}</span>
              {label}
            </button>
          ))}
        </div>
      </div>

      <div className="builder-layout">
        <section className="builder-main page-stack">
          <div className="form-card customer-summary" ref={customerSectionRef}>
            <div className="card-title">
              <div>
                <span className="title-icon">
                  <Users size={19} />
                </span>
                <div>
                  <h3>ลูกค้า</h3>
                </div>
              </div>
            </div>
            <div className="form-grid three">
              <CustomerSearchSelect
                customers={customers}
                customer={customer}
                onSelect={selectCustomer}
              />
              <label className="field">
                <span>เลขประจำตัวผู้เสียภาษี</span>
                <input
                  value={customer.taxId}
                  onChange={(e) =>
                    setCustomer({ ...customer, taxId: e.target.value })
                  }
                />
              </label>
              <label className="field span-2">
                <span>ที่อยู่</span>
                <input
                  value={customer.address}
                  onChange={(e) =>
                    setCustomer({ ...customer, address: e.target.value })
                  }
                />
              </label>
              <label className="field">
                <span>โทรศัพท์</span>
                <input
                  value={customer.phone}
                  onChange={(e) =>
                    setCustomer({ ...customer, phone: e.target.value })
                  }
                />
              </label>
            </div>
          </div>

          <div className="form-card issuer-summary">
            <div className="card-title">
              <div>
                <span className="title-icon blue">
                  <Building2 size={19} />
                </span>
                <div>
                  <h3>บริษัทผู้ออกใบเสนอราคา</h3>
                  <p>เลือกชื่อบริษัทและโลโก้ที่จะแสดงบนเอกสาร</p>
                </div>
              </div>
            </div>
            <label className="field">
              <span>บริษัทผู้ออกเอกสาร</span>
              <select
                value={issuerCompanyId}
                onChange={(event) => selectIssuerCompany(event.target.value)}
              >
                {companies.map((item) => (
                  <option
                    key={item.id || item.companyCode}
                    value={item.id || ""}
                  >
                    {item.legalName}
                    {item.branchName ? ` — ${item.branchName}` : ""}
                  </option>
                ))}
              </select>
            </label>
            <div className="issuer-inline-preview">
              <img
                src={selectedCompany.logoData || "/assets/finfast-logo.png"}
                alt=""
              />
              <div>
                <strong>{selectedCompany.legalName}</strong>
                <span>{selectedCompany.address || "ยังไม่ได้ระบุที่อยู่"}</span>
                <small>
                  เลขประจำตัวผู้เสียภาษี {selectedCompany.taxId || "-"}
                </small>
              </div>
            </div>
          </div>

          <div className="form-card items-card" ref={itemsSectionRef}>
            <div className="card-title">
              <div>
                <span className="title-icon blue">
                  <ShoppingCart size={19} />
                </span>
                <div>
                  <h3>สินค้า</h3>
                  <p>
                    {lines.length
                      ? `${lines.length} รายการ`
                      : "ยังไม่มีสินค้า"}
                  </p>
                </div>
              </div>
              <button
                className="primary-button compact"
                onClick={() => setPickerOpen(true)}
              >
                <Plus size={17} />
                เพิ่ม
              </button>
            </div>
            {!lines.length ? (
              <EmptyState onAdd={() => setPickerOpen(true)} />
            ) : (
              <div className="line-table-wrap">
                <table className="line-table">
                  <thead>
                    <tr>
                      <th>#</th>
                      <th>รายการ</th>
                      <th>จำนวน</th>
                      <th>หน่วย</th>
                      <th>ราคา/หน่วย</th>
                      <th>ส่วนลด %</th>
                      <th>จำนวนเงิน</th>
                      <th />
                    </tr>
                  </thead>
                  <tbody>
                    {lines.map((line, index) => (
                      <tr key={line.id}>
                        <td data-label="#">{index + 1}</td>
                        <td data-label="รายการ">
                          <div className="line-product">
                            <img src={line.image} />
                            <div>
                              <strong>{line.name}</strong>
                              <small>
                                {line.custom
                                  ? "รายการเฉพาะกิจ"
                                  : line.sku}
                              </small>
                            </div>
                          </div>
                        </td>
                        <td data-label="จำนวน">
                          <input
                            type="number"
                            min="1"
                            value={line.qty}
                            onChange={(e) =>
                              updateLine(line.id, "qty", e.target.value)
                            }
                          />
                        </td>
                        <td data-label="หน่วย">{line.unit}</td>
                        <td data-label="ราคา/หน่วย">
                          <input
                            className="price-input"
                            type="number"
                            min="0"
                            value={line.price ?? ""}
                            onChange={(e) =>
                              updateLine(line.id, "price", e.target.value)
                            }
                          />
                        </td>
                        <td data-label="ส่วนลด %">
                          <div className="discount-chain">
                            {(line.discountSteps?.length
                              ? line.discountSteps
                              : [0]
                            ).map((step, index) => (
                              <div className="discount-step" key={index}>
                                {index > 0 && <span aria-hidden="true">+</span>}
                                <input
                                  type="number"
                                  min="0"
                                  max="100"
                                  aria-label={`ส่วนลดขั้นที่ ${index + 1}`}
                                  value={step}
                                  onChange={(e) =>
                                    updateDiscountStep(line.id, index, e.target.value)
                                  }
                                />
                                {index > 0 && (
                                  <button
                                    type="button"
                                    className="icon-button danger"
                                    aria-label={`ลบส่วนลดขั้นที่ ${index + 1}`}
                                    onClick={() => removeDiscountStep(line.id, index)}
                                  >
                                    <X size={13} />
                                  </button>
                                )}
                              </div>
                            ))}
                            {(line.discountSteps?.length || 1) < MAX_DISCOUNT_STEPS && (
                              <button
                                type="button"
                                className="discount-add-step"
                                onClick={() => addDiscountStep(line.id)}
                              >
                                + เพิ่มขั้น
                              </button>
                            )}
                            {normalizeDiscountSteps(line.discountSteps).filter(
                              (step) => step > 0,
                            ).length > 1 && (
                              <small className="discount-effective">
                                รวม{" "}
                                {(discountChainFraction(line.discountSteps) * 100).toLocaleString(
                                  "th-TH",
                                  { maximumFractionDigits: 4 },
                                )}
                                %
                              </small>
                            )}
                          </div>
                        </td>
                        <td data-label="จำนวนเงิน">
                          <strong>
                            {line.price === "" || line.price === null || line.price === undefined
                              ? ""
                              : `฿${money(satang(satang(line.qty * line.price) - satang(satang(line.qty * line.price) * discountChainFraction(line.discountSteps))))}`}
                          </strong>
                        </td>
                        <td data-label="ลบรายการ">
                          <button
                            className="icon-button danger"
                            onClick={() => removeLine(line.id)}
                          >
                            <Trash2 size={17} />
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          <div className="form-card terms-card">
            <div className="card-title">
              <div>
                <span className="title-icon amber">
                  <FileText size={19} />
                </span>
                <div>
                  <h3>เงื่อนไขและหมายเหตุ</h3>
                  <p>จะแสดงท้ายใบเสนอราคา</p>
                </div>
              </div>
            </div>
            <div className="form-grid two">
              <label className="field">
                <span>เครดิตการชำระเงิน</span>
                <input
                  value={quote.credit}
                  onChange={(e) =>
                    setQuote({ ...quote, credit: e.target.value })
                  }
                />
              </label>
              <label className="field">
                <span>ระยะเวลาจัดส่ง</span>
                <input
                  value={quote.delivery}
                  onChange={(e) =>
                    setQuote({ ...quote, delivery: e.target.value })
                  }
                />
              </label>
              <label className="field span-2">
                <span>หมายเหตุเพิ่มเติม</span>
                <textarea
                  value={quote.note}
                  onChange={(e) => setQuote({ ...quote, note: e.target.value })}
                  rows="3"
                />
              </label>
            </div>
          </div>
        </section>

        <aside className="summary-column">
          <div className="summary-card sticky-card" ref={summarySectionRef}>
            <div className="summary-head">
              <div>
                <h3>สรุป</h3>
                <span className="draft-pill">ฉบับร่าง</span>
              </div>
              <p>
                {quote.number === "DRAFT"
                  ? "ระบบจะออกเลขกลางเมื่อบันทึก"
                  : quoteNumberLabel(quote)}
              </p>
            </div>
            <div className="mini-form">
              <label>
                <span>วันที่ออกเอกสาร</span>
                <input
                  type="date"
                  value={quote.date}
                  onChange={(e) => setQuote({ ...quote, date: e.target.value })}
                />
              </label>
              <label>
                <span>ยืนราคา (วัน)</span>
                <input
                  type="number"
                  value={quote.validity}
                  onChange={(e) =>
                    setQuote({ ...quote, validity: Number(e.target.value) })
                  }
                />
              </label>
            </div>
            <div className="quote-shipping-control">
              <label>
                <span><Truck size={15} />ค่าขนส่ง</span>
                <select
                  value={shippingRateId}
                  onChange={(e) => setShippingRateId(e.target.value)}
                >
                  <option value="">ไม่คิดค่าขนส่ง</option>
                  <option value="custom">กำหนดชื่อและราคาค่าขนส่งเอง</option>
                  {shippingRates.map((rate) => (
                    <option key={rate.id} value={rate.id}>
                      {rate.code} · {rate.name} — ฿{money(rate.amount)}
                    </option>
                  ))}
                  {shippingRateId !== "custom" &&
                    selectedShippingRate &&
                    !shippingRates.some(
                      (rate) => rate.id === selectedShippingRate.id,
                    ) && (
                      <option value={selectedShippingRate.id}>
                        {selectedShippingRate.code} · {selectedShippingRate.name} — ฿
                        {money(selectedShippingRate.amount)} (ปิดใช้งานแล้ว)
                      </option>
                    )}
                </select>
              </label>
              {shippingRateId === "custom" && (
                <div className="custom-shipping-fields">
                  <input
                    value={customShipping.name}
                    maxLength="255"
                    placeholder="ชื่อ เช่น ค่าขนส่งไปหน้างาน"
                    onChange={(e) =>
                      setCustomShipping({ ...customShipping, name: e.target.value })
                    }
                  />
                  <input
                    type="number"
                    min="0"
                    step="0.01"
                    inputMode="decimal"
                    value={customShipping.amount}
                    placeholder="ราคา (บาท)"
                    onChange={(e) =>
                      setCustomShipping({ ...customShipping, amount: e.target.value })
                    }
                  />
                </div>
              )}
              {selectedShippingRate?.description && (
                <small>{selectedShippingRate.description}</small>
              )}
              {!shippingRates.length && shippingRateId !== "custom" && (
                <small>ตารางยังไม่มีรายการ — เลือก “กำหนดชื่อและราคาเอง” เพื่อใช้งานได้ทันที</small>
              )}
            </div>
            <div className="summary-lines">
              <div>
                <span>รวมราคาสินค้า</span>
                <strong>฿{money(subtotal)}</strong>
              </div>
              <div>
                <span>ส่วนลด</span>
                <strong className="discount-text">-฿{money(discount)}</strong>
              </div>
              <div>
                <span>
                  ค่าขนส่ง
                  {selectedShippingRate ? ` · ${selectedShippingRate.name}` : ""}
                </span>
                <strong>฿{money(shippingAmount)}</strong>
              </div>
              <div>
                <span>{quote.taxInclusive ? "ฐานภาษี (ถอดจากราคารวม VAT)" : "ยอดก่อนภาษี"}</span>
                <strong>฿{money(beforeVat)}</strong>
              </div>
              <div className="vat-row">
                <span>
                  ภาษีมูลค่าเพิ่ม{" "}
                  <input
                    type="number"
                    value={quote.vat}
                    onChange={(e) =>
                      setQuote({ ...quote, vat: Number(e.target.value) })
                    }
                  />
                  %
                </span>
                <strong>฿{money(vat)}</strong>
              </div>
              <label className="vat-inclusive-toggle">
                <input
                  type="checkbox"
                  checked={Boolean(quote.taxInclusive)}
                  onChange={(e) => setQuote({ ...quote, taxInclusive: e.target.checked })}
                />
                ราคาที่กรอกเป็นราคารวม VAT แล้ว
              </label>
            </div>
            <div className="grand-total">
              <span>ยอดรวมสุทธิ</span>
              <strong>฿{money(total)}</strong>
              <small>{bahtText(total)}</small>
            </div>
            {showBypassToggle && (
              <label className={`quote-approval-bypass ${skipApproval ? "selected" : ""}`}>
                <input
                  type="checkbox"
                  checked={skipApproval}
                  disabled={!isEditableDraft}
                  onChange={(event) => setSkipApproval(event.target.checked)}
                />
                <span>
                  <strong>ให้ผู้จัดทำตัดสินใจใบนี้</strong>
                  <small>
                    ข้ามคิวอนุมัติและยืนยันเอกสารทันทีเมื่อกดส่ง
                  </small>
                </span>
              </label>
            )}
            <div className="summary-buttons">
              <button
                className="primary-button full"
                onClick={() => setPreviewOpen(true)}
              >
                <Eye size={18} />
                พรีวิว
              </button>
              {savedQuote?.status === "draft" ? (
                <>
                  <button
                    className="secondary-button full"
                    onClick={save}
                    disabled={saving}
                  >
                    <Save size={18} />
                    {saving ? "กำลังบันทึก..." : "บันทึก"}
                  </button>
                  <button
                    className="hero-button full"
                    onClick={submitForApproval}
                    disabled={saving}
                  >
                    <Send size={18} />
                    {!approvalsEnabled
                      ? "ยืนยันเอกสาร"
                      : skipApproval
                        ? "ยืนยันโดยผู้จัดทำ"
                        : "ส่งอนุมัติ"}
                  </button>
                </>
              ) : (
                <button
                  className="secondary-button full"
                  onClick={save}
                  disabled={saving || !isEditableDraft}
                >
                  <Save size={18} />
                  {saving ? "กำลังบันทึก..." : "บันทึก"}
                </button>
              )}
            </div>
            <div className="safe-note">
              <CheckCircle2 size={16} />
              <span>
                {savedQuote?.status === "pending_approval"
                  ? "เอกสารอยู่ระหว่างรอผู้มีวงเงินเพียงพออนุมัติ"
                  : !approvalsEnabled
                    ? "ระบบอนุมัติปิดอยู่ เอกสารจะถูกยืนยันทันทีเมื่อกดส่ง"
                    : skipApproval
                      ? "การตัดสินใจข้ามอนุมัติจะถูกบันทึกใน Timeline และ Audit log"
                      : "บันทึกร่างก่อน แล้วจึงส่งเข้าสู่กระบวนการอนุมัติ"}
              </span>
            </div>
          </div>
        </aside>
      </div>
      {pickerOpen && (
        <ProductPicker
          catalog={catalog}
          onAdd={addProduct}
          onClose={() => setPickerOpen(false)}
        />
      )}
      {previewOpen && (
        <QuotePreview
          company={selectedCompany}
          customer={customer}
          salesperson={salesPerson}
          quote={quote}
          lines={lines}
          shippingRate={selectedShippingRate}
          totals={{
            subtotal,
            discount,
            shipping: shippingAmount,
            beforeVat,
            vat,
            total,
          }}
          onClose={() => setPreviewOpen(false)}
          notify={notify}
        />
      )}
    </div>
  );
}

function ProductPicker({ catalog, onAdd, onClose }) {
  const [search, setSearch] = useState("");
  const [family, setFamily] = useState("ทั้งหมด");
  const [selectedStandards, setSelectedStandards] = useState([]);
  const [productLengths, setProductLengths] = useState({});
  const [customOpen, setCustomOpen] = useState(false);
  const [custom, setCustom] = useState({ name: "", unit: "ชิ้น", price: "" });
  const selectedStandardLabels = PRODUCT_STANDARDS.filter(({ value }) =>
    selectedStandards.includes(value),
  ).map(({ label }) => label);
  const toggleStandard = (value) =>
    setSelectedStandards((current) =>
      current.includes(value)
        ? current.filter((standard) => standard !== value)
        : [...current, value],
    );
  const updateProductLength = (productId, value) =>
    setProductLengths((current) => ({
      ...current,
      [productId]: {
        value,
        customMeters:
          current[productId]?.value === value
            ? current[productId]?.customMeters || ""
            : "",
      },
    }));
  const updateCustomLength = (productId, customMeters) =>
    setProductLengths((current) => ({
      ...current,
      [productId]: { ...current[productId], customMeters },
    }));
  const validProductLength = (product) => {
    if (!isPipeProduct(product)) return true;
    const selection = productLengths[product.id];
    if (!selection?.value.endsWith("-custom")) return true;
    return Number(selection.customMeters) > 0;
  };
  const configureCatalogProduct = (product) => {
    const standardized = applyProductStandards(product, selectedStandards);
    return isPipeProduct(product)
      ? applyProductLength(standardized, productLengths[product.id])
      : standardized;
  };
  const addCatalogProduct = (product) =>
    onAdd(configureCatalogProduct(product));
  const customValid =
    Boolean(custom.name.trim()) &&
    custom.price !== "" &&
    Number(custom.price) >= 0;
  const addCustom = () => {
    if (!customValid) return;
    // Ad-hoc line: lives only on this quotation, never added to the shared catalog.
    onAdd(
      applyProductStandards(
        {
          id: `custom-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
          productId: null,
          sku: null,
          name: custom.name.trim(),
          unit: custom.unit.trim() || "ชิ้น",
          price: Number(custom.price),
          image: "/assets/products/pe100.png",
          custom: true,
        },
        selectedStandards,
      ),
    );
    setCustom({ name: "", unit: "ชิ้น", price: "" });
  };
  const familyOptions = useMemo(
    () => [
      "ทั้งหมด",
      ...new Set(catalog.map((product) => product.family).filter(Boolean)),
    ],
    [catalog],
  );
  const filtered = useMemo(() => {
    const terms = search
      .trim()
      .toLocaleLowerCase("th")
      .split(/\s+/)
      .filter(Boolean);
    return catalog
      .filter((product) => {
        const searchable = [
          product.sku,
          product.sapItemCode,
          product.name,
          product.family,
          product.category,
          product.size,
          product.pn,
          product.thickness,
          product.unit,
          product.price,
          product.sourcePage,
        ]
          .filter((value) => value !== null && value !== undefined)
          .join(" ")
          .toLocaleLowerCase("th");
        return (
          (family === "ทั้งหมด" || product.family === family) &&
          terms.every((term) => searchable.includes(term))
        );
      })
      .slice(0, 120);
  }, [catalog, family, search]);
  return (
    <div className="modal-backdrop">
      <div className="picker-modal">
        <div className="modal-head">
          <div>
            <h2>เลือกสินค้า</h2>
            <p>
              ค้นหาจาก Price list จำนวน {catalog.length.toLocaleString("th-TH")}{" "}
              รายการ
            </p>
          </div>
          <button className="icon-button" onClick={onClose}>
            <X />
          </button>
        </div>
        <div className="picker-controls">
          <SearchInput
            value={search}
            onChange={setSearch}
            placeholder="ค้นหาทุกข้อมูลสินค้า: รหัส ชื่อ ขนาด PN ราคา..."
          />
          <label className="select-wrap">
            <Filter size={17} />
            <select value={family} onChange={(e) => setFamily(e.target.value)}>
              {familyOptions.map((item) => (
                <option key={item}>{item}</option>
              ))}
            </select>
            <ChevronDown size={15} />
          </label>
          <div className="picker-standard-picker">
            <div className="picker-standard-copy">
              <BadgeCheck size={18} />
              <div>
                <strong>มาตรฐานสินค้า</strong>
                <small>
                  {selectedStandardLabels.length
                    ? `จะเพิ่ม ${selectedStandardLabels.map((label) => `(${label})`).join(" ")} ต่อท้ายรายละเอียดสินค้า`
                    : "ไม่ระบุมาตรฐาน (เลือกได้มากกว่า 1 รายการ)"}
                </small>
              </div>
            </div>
            <div
              className="picker-standard-options"
              role="group"
              aria-label="เลือกมาตรฐานสินค้า"
            >
              {PRODUCT_STANDARDS.map((standard) => {
                const selected = selectedStandards.includes(standard.value);
                return (
                  <button
                    key={standard.value}
                    type="button"
                    className={selected ? "selected" : ""}
                    aria-pressed={selected}
                    onClick={() => toggleStandard(standard.value)}
                  >
                    {selected && <Check size={14} />}
                    {standard.label}
                  </button>
                );
              })}
            </div>
          </div>
          <button
            type="button"
            className={`secondary-button compact ${customOpen ? "active" : ""}`}
            onClick={() => setCustomOpen((open) => !open)}
          >
            <Plus size={16} />
            เพิ่มรายการที่ไม่มีในคลัง
          </button>
        </div>
        {customOpen && (
          <div className="picker-custom-line">
            <label className="field">
              <span>ชื่อรายการ *</span>
              <input
                value={custom.name}
                onChange={(e) => setCustom({ ...custom, name: e.target.value })}
                placeholder="เช่น ค่าติดตั้ง หรือ งานสั่งผลิตพิเศษ"
              />
            </label>
            <label className="field">
              <span>หน่วย</span>
              <input
                value={custom.unit}
                onChange={(e) => setCustom({ ...custom, unit: e.target.value })}
                placeholder="ชิ้น"
              />
            </label>
            <label className="field">
              <span>ราคา/หน่วย *</span>
              <input
                type="number"
                min="0"
                step="0.01"
                value={custom.price}
                onChange={(e) => setCustom({ ...custom, price: e.target.value })}
                placeholder="0.00"
              />
            </label>
            <button
              type="button"
              className="primary-button compact"
              disabled={!customValid}
              onClick={addCustom}
            >
              <Plus size={16} />
              เพิ่มลงใบเสนอราคา
            </button>
          </div>
        )}
        <div className="picker-results">
          <div className="result-count">
            พบ {filtered.length.toLocaleString("th-TH")} รายการ{" "}
            {filtered.length === 120 && "(แสดง 120 รายการแรก)"}
          </div>
          <div className="product-picker-grid">
            {filtered.map((product) => {
              const pipeProduct = isPipeProduct(product);
              const lengthSelection = productLengths[product.id] || {
                value: "",
                customMeters: "",
              };
              const customLength = lengthSelection.value.endsWith("-custom");
              const configuredProduct = configureCatalogProduct(product);
              const configurationSelected =
                selectedStandards.length > 0 || Boolean(lengthSelection.value);
              return (
                <article className="picker-product" key={product.id}>
                  <div className="picker-image">
                    <img src={product.image} />
                  </div>
                  <div className="picker-info">
                    <span>{product.family}</span>
                    <h3>
                      {product.size} มม. · {product.pn}
                    </h3>
                    <small>{product.sku}</small>
                    <div>
                      {product.price !== null && product.price !== undefined && (
                        <>
                          <strong>฿{money(product.price)}</strong>
                          <em>/ {product.unit}</em>
                        </>
                      )}
                    </div>
                    {pipeProduct && (
                      <div className="picker-length-control">
                        <label>
                          <span>ความยาว / บรรจุ</span>
                          <select
                            value={lengthSelection.value}
                            onChange={(event) =>
                              updateProductLength(product.id, event.target.value)
                            }
                          >
                            <option value="">ไม่ระบุความยาว</option>
                            <optgroup label="แบบท่อน">
                              {PIPE_LENGTH_OPTIONS.filter(
                                ({ type }) => type === "piece",
                              ).map((option) => (
                                <option key={option.value} value={option.value}>
                                  {option.label}
                                </option>
                              ))}
                            </optgroup>
                            <optgroup label="แบบม้วน">
                              {PIPE_LENGTH_OPTIONS.filter(
                                ({ type }) => type === "roll",
                              ).map((option) => (
                                <option key={option.value} value={option.value}>
                                  {option.label}
                                </option>
                              ))}
                            </optgroup>
                          </select>
                        </label>
                        {customLength && (
                          <label className="picker-custom-length">
                            <span>เมตร</span>
                            <input
                              type="number"
                              min="0.01"
                              step="0.01"
                              inputMode="decimal"
                              value={lengthSelection.customMeters}
                              placeholder="ระบุ"
                              onChange={(event) =>
                                updateCustomLength(product.id, event.target.value)
                              }
                            />
                          </label>
                        )}
                      </div>
                    )}
                    <div
                      className={`picker-selection-preview ${configurationSelected ? "selected" : ""}`}
                      aria-live="polite"
                    >
                      <span>รายละเอียดที่จะเพิ่ม</span>
                      <strong>{configuredProduct.name}</strong>
                      {customLength && !validProductLength(product) && (
                        <em>กรุณาระบุความยาวเป็นเมตร</em>
                      )}
                    </div>
                  </div>
                  <button
                    disabled={!validProductLength(product)}
                    onClick={() => addCatalogProduct(product)}
                  >
                    <Plus size={18} />
                    เพิ่ม
                  </button>
                </article>
              );
            })}
          </div>
        </div>
      </div>
    </div>
  );
}

function QuotePreview({
  company,
  customer,
  salesperson,
  quote,
  lines,
  shippingRate,
  totals,
  onClose,
  notify,
  onExport,
}) {
  const paperRef = useRef(null);
  const pdfCacheKey = useMemo(
    () =>
      JSON.stringify({
        company: [
          company.id,
          company.version,
          company.legalName,
          company.address,
          company.phone,
          company.taxId,
          company.quotationFooter,
        ],
        customer: [
          customer.id,
          customer.name,
          customer.address,
          customer.phone,
          customer.taxId,
        ],
        salesperson,
        quote,
        lines,
        shippingRate,
        totals,
      }),
    [company, customer, salesperson, quote, lines, shippingRate, totals],
  );
  const [pdfLoading, setPdfLoading] = useState(false);
  const [excelLoading, setExcelLoading] = useState(false);
  const [pdfAsset, setPdfAsset] = useState(() =>
    getCachedQuotationPdf(pdfCacheKey),
  );
  const [pdfActionsOpen, setPdfActionsOpen] = useState(false);
  const paperPages = useMemo(() => {
    const customerLines = Math.max(
      1,
      Math.ceil(String(customer.address || "").length / 72),
    );
    const remarksText = [
      quote.credit,
      quote.delivery,
      shippingRate?.name,
      shippingRate?.description,
      quote.note,
    ]
      .filter(Boolean)
      .join(" ");
    const remarkLines = Math.max(1, Math.ceil(remarksText.length / 70));
    const customerPenalty = Math.max(0, customerLines - 2) * 19;
    const remarksPenalty = Math.max(0, remarkLines - 4) * 18;
    return paginateQuotationLines(lines, {
      single: Math.max(210, 360 - customerPenalty - remarksPenalty),
      first: Math.max(400, 560 - customerPenalty),
      last: Math.max(230, 430 - remarksPenalty),
    });
  }, [
    customer.address,
    lines,
    quote.credit,
    quote.delivery,
    quote.note,
    shippingRate?.description,
    shippingRate?.name,
  ]);
  const canSharePdf = (() => {
    if (!pdfAsset?.file || typeof navigator.canShare !== "function")
      return false;
    try {
      return navigator.canShare({ files: [pdfAsset.file] });
    } catch {
      return false;
    }
  })();

  useEffect(() => {
    setPdfAsset(getCachedQuotationPdf(pdfCacheKey));
    setPdfActionsOpen(false);
  }, [pdfCacheKey]);

  // The hardware back button on mobile must close the preview instead of
  // leaving the app, so the open preview occupies one history entry.
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  useEffect(() => {
    if (pendingHistoryUnwind) {
      window.clearTimeout(pendingHistoryUnwind);
      pendingHistoryUnwind = null;
    } else {
      window.history.pushState(
        { ...window.history.state, finfastPreviewOpen: true },
        "",
      );
    }
    const closeOnBack = () => onCloseRef.current?.();
    window.addEventListener("popstate", closeOnBack);
    return () => {
      window.removeEventListener("popstate", closeOnBack);
      if (!window.history.state?.finfastPreviewOpen) return;
      pendingHistoryUnwind = window.setTimeout(() => {
        pendingHistoryUnwind = null;
        window.history.back();
      }, 0);
    };
  }, []);

  const exportExcel = async () => {
    if (excelLoading) return;
    setExcelLoading(true);
    try {
      await saveQuotationWorkbook({
        company,
        customer,
        salesperson,
        quote,
        quoteNumber: quoteNumberLabel(quote),
        lines,
        shippingRate,
        totals,
      });
      await onExport?.("download_excel");
      notify("สร้างไฟล์ Excel ใบเสนอราคาเรียบร้อยแล้ว");
    } catch (error) {
      notify(error.message || "ไม่สามารถดาวน์โหลด Excel ได้");
    } finally {
      setExcelLoading(false);
    }
  };
  const printDocument = async () => {
    await onExport?.("print_or_save_pdf");
    window.print();
  };
  // Mobile browsers only trust downloads started by a real tap; an automatic
  // click fired after async PDF work gets blocked or turned into navigation.
  // On touch devices the actions modal is the download UI instead.
  const autoDownloadSupported = !window.matchMedia?.("(pointer: coarse)")
    ?.matches;
  const downloadPdfToDevice = (asset) => {
    if (!asset?.downloadUrl || !autoDownloadSupported) return;
    triggerFileDownload(asset.downloadUrl, asset.downloadFilename);
  };
  // Download tokens live only in server memory, so a cached link goes stale
  // after a redeploy/restart. Mint a fresh one before it is ever clicked —
  // navigating an anchor to a dead link throws mobile browsers out of the app.
  const refreshDownloadUrl = async (asset) => {
    try {
      const check = await fetch(asset.downloadUrl, { method: "HEAD" });
      if (check.ok) return asset;
    } catch {
      /* unreachable server falls through to minting a new link */
    }
    const base64 = await pdfFileToBase64(asset.file);
    const download = await api.createPdfDownload({
      filename: asset.filename,
      base64,
    });
    const refreshed = cacheQuotationPdf(pdfCacheKey, {
      ...asset,
      downloadUrl: download.data.url,
      downloadFilename: download.data.filename,
    });
    setPdfAsset(refreshed);
    return refreshed;
  };
  const preparePdf = async () => {
    if (pdfLoading) return;
    if (pdfAsset?.cachedUntil > Date.now()) {
      setPdfLoading(true);
      try {
        const fresh = await refreshDownloadUrl(pdfAsset);
        setPdfActionsOpen(true);
        downloadPdfToDevice(fresh);
        // Log the re-download too: taking the document again is the same
        // auditable act, and only the first one used to be recorded.
        await onExport?.("print_or_save_pdf");
      } catch (error) {
        notify(error.message || "ไม่สามารถเตรียมลิงก์ดาวน์โหลดได้");
      } finally {
        setPdfLoading(false);
      }
      return;
    }
    if (!paperRef.current) return;
    setPdfLoading(true);
    try {
      const filename = quotationPdfFilename(quoteNumberLabel(quote));
      const file = await createQuotationPdf(paperRef.current, filename);
      const base64 = await pdfFileToBase64(file);
      const download = await api.createPdfDownload({ filename, base64 });
      const url = URL.createObjectURL(file);
      const asset = cacheQuotationPdf(pdfCacheKey, {
        file,
        filename,
        url,
        downloadUrl: download.data.url,
        downloadFilename: download.data.filename,
      });
      setPdfAsset(asset);
      setPdfActionsOpen(true);
      downloadPdfToDevice(asset);
      await onExport?.("print_or_save_pdf");
    } catch (error) {
      notify(error.message || "ไม่สามารถสร้างไฟล์ PDF ได้");
    } finally {
      setPdfLoading(false);
    }
  };
  const sharePdf = async () => {
    if (!canSharePdf) return;
    try {
      await navigator.share({ files: [pdfAsset.file] });
    } catch (error) {
      if (error.name !== "AbortError")
        notify("ไม่สามารถเปิดเมนูแชร์ได้ กรุณาใช้ดาวน์โหลดหรือเปิด PDF");
    }
  };
  const openPdf = () => {
    if (!pdfAsset) return;
    const opened = window.open(pdfAsset.url, "_blank", "noopener,noreferrer");
    if (!opened)
      notify("เบราว์เซอร์ปิดกั้นหน้าต่าง PDF กรุณาอนุญาต Pop-up แล้วลองใหม่");
  };
  return (
    <div className="modal-backdrop preview-backdrop">
      <div className="preview-modal">
        <div className="preview-toolbar">
          <div>
            <button className="icon-button" onClick={onClose}>
              <ArrowLeft />
            </button>
            <div>
              <h2>ตัวอย่างใบเสนอราคา</h2>
              <p>{quoteNumberLabel(quote)}</p>
            </div>
          </div>
          <div>
            <button
              className="secondary-button preview-excel-button"
              onClick={exportExcel}
              disabled={excelLoading}
              aria-busy={excelLoading}
              aria-label="ดาวน์โหลด Excel"
            >
              {excelLoading ? <RefreshCw className="spin-icon" size={17} /> : <FileSpreadsheet size={17} />}
              {excelLoading ? "กำลังสร้าง Excel..." : "ดาวน์โหลด Excel"}
            </button>
            <button className="secondary-button preview-print-button" onClick={printDocument}>
              <Printer size={17} />
              พิมพ์
            </button>
            <button
              className="primary-button"
              onClick={preparePdf}
              disabled={pdfLoading}
              aria-busy={pdfLoading}
            >
              {pdfLoading ? (
                <RefreshCw className="spin-icon" size={17} />
              ) : (
                <FileDown size={17} />
              )}
              {pdfLoading ? "กำลังสร้าง PDF..." : "ดาวน์โหลด / แชร์ PDF"}
            </button>
          </div>
        </div>
        <div className="paper-stage">
          <div
            className="quotation-document printable-area"
            data-pdf-document
            ref={paperRef}
            style={{ "--paper-page-count": paperPages.length }}
          >
            {paperPages.map((page) => (
              <section
                className={`quotation-paper quotation-page${page.isFirst ? " first-page" : " continuation-page"}`}
                data-pdf-page
                key={page.pageNumber}
              >
                <div className="paper-topline" />
                <header className="paper-header">
                  <div className="paper-brand">
                    <img
                      src={company.logoData || "/assets/finfast-logo.png"}
                      alt={company.legalName}
                    />
                    <div>
                      <strong>{company.legalName}</strong>
                      {company.branchName && <span>{company.branchName}</span>}
                      <span>{company.address}</span>
                      {company.taxId && (
                        <span>เลขประจำตัวผู้เสียภาษี {company.taxId}</span>
                      )}
                      <span>โทร. {company.phone}</span>
                    </div>
                  </div>
                  <div className="paper-title">
                    <h1>ใบเสนอราคา</h1>
                    <strong>QUOTATION</strong>
                    <span>เลขที่ {quoteNumberLabel(quote)}</span>
                    <span>วันที่ {thaiDate(quote.date)}</span>
                    {paperPages.length > 1 && (
                      <span>หน้า {page.pageNumber}/{paperPages.length}</span>
                    )}
                  </div>
                </header>
                {page.isFirst ? (
                  <>
                    <section className="paper-customer">
                      <div>
                        <span>นามผู้รับ / Customer</span>
                        <strong>{customer.name || "-"}</strong>
                        <p>{customer.address || "-"}</p>
                      </div>
                      <div>
                        <p>
                          <b>เลขประจำตัวผู้เสียภาษี</b> {customer.taxId || "-"}
                        </p>
                        <p>
                          <b>ผู้ติดต่อ</b> {customer.contact || "-"}
                        </p>
                        <p>
                          <b>โทร.</b> {customer.phone || "-"}
                        </p>
                      </div>
                    </section>
                    <p className="paper-intro">
                      บริษัทฯ มีความยินดีขอเรียนเสนอราคาสินค้ามาเพื่อพิจารณา
                      ดังรายละเอียดต่อไปนี้
                    </p>
                  </>
                ) : (
                  <p className="paper-continuation-title">
                    รายการสินค้าต่อจากหน้า {page.pageNumber - 1} · เลขที่ {quoteNumberLabel(quote)}
                  </p>
                )}
                <table className="paper-table">
                  <thead>
                    <tr>
                      <th>ลำดับ<br /><small>No.</small></th>
                      <th>รายการ<br /><small>Description</small></th>
                      <th>จำนวน<br /><small>QTY</small></th>
                      <th>หน่วย<br /><small>Unit</small></th>
                      <th>ราคา/หน่วย<br /><small>Unit Price</small></th>
                      <th>ส่วนลด<br /><small>Discount (%)</small></th>
                      <th>จำนวนเงิน<br /><small>Amount</small></th>
                    </tr>
                  </thead>
                  <tbody>
                    {page.lines.length ? (
                      page.lines.map(({ line, lineNumber }) => (
                        <tr key={`${page.pageNumber}-${line.id || lineNumber}`}>
                          <td>{lineNumber}</td>
                          <td>{line.name}</td>
                          <td>{line.qty.toLocaleString("th-TH")}</td>
                          <td>{line.unit}</td>
                          <td>{money(line.price)}</td>
                          <td>{formatDiscountSteps(line.discountSteps)}</td>
                          <td>{money(satang(satang(line.qty * line.price) - satang(satang(line.qty * line.price) * discountChainFraction(line.discountSteps))))}</td>
                        </tr>
                      ))
                    ) : (
                      <tr className="paper-empty">
                        <td colSpan="7">ยังไม่มีรายการสินค้า</td>
                      </tr>
                    )}
                    {paperPages.length === 1 &&
                      Array.from({ length: Math.max(0, 3 - lines.length) }).map((_, index) => (
                        <tr className="paper-spacer" key={`spacer-${index}`}>
                          <td /><td /><td /><td /><td /><td /><td />
                        </tr>
                      ))}
                  </tbody>
                </table>
                {page.isLast && (
                  <div className="paper-closing">
                    <div className="paper-bottom">
                      <section className="paper-notes">
                        <h3>หมายเหตุ / Remarks</h3>
                        {[
                          `กำหนดยืนราคา ${quote.validity} วัน นับตั้งแต่วันที่ในใบเสนอราคา`,
                          quote.credit && String(quote.credit).trim(),
                          quote.delivery && `ระยะเวลา ${String(quote.delivery).trim()}`,
                          shippingRate && `ค่าขนส่ง ${shippingRate.name}${shippingRate.description ? ` · ${shippingRate.description}` : ""}`,
                          quote.note && String(quote.note).trim(),
                        ]
                          .filter(Boolean)
                          .map((item, index) => (
                            <p key={index}>{index + 1}. {item}</p>
                          ))}
                      </section>
                      <section className="paper-totals">
                        <div><span>รวมเงิน</span><strong>{money(totals.subtotal)}</strong></div>
                        <div><span>ส่วนลด</span><strong>{money(totals.discount)}</strong></div>
                        <div><span>ค่าขนส่ง</span><strong>{money(totals.shipping || 0)}</strong></div>
                        <div><span>VAT {quote.vat}%{quote.taxInclusive ? " (รวมในราคา)" : ""}</span><strong>{money(totals.vat)}</strong></div>
                        <div className="paper-grand"><span>รวมเงินทั้งสิ้น</span><strong>{money(totals.total)}</strong></div>
                      </section>
                    </div>
                    <div className="paper-baht">({bahtText(totals.total)})</div>
                    <footer className="paper-signatures">
                      <div>
                        <span>ลงชื่อ .......................................................... ผู้เสนอราคา</span>
                        <strong>( {salesperson.name} )</strong>
                        <small>{salesperson.title}</small>
                      </div>
                      <div>
                        <span>ลงชื่อ .......................................................... ผู้สั่งซื้อ</span>
                        <strong>( ................................................ )</strong>
                        <small>วันที่ ........../........../..........</small>
                      </div>
                    </footer>
                  </div>
                )}
                <div className="paper-footer">
                  <span>{company.quotationFooter || company.legalName}</span>
                  <span>หน้า {page.pageNumber}/{paperPages.length}</span>
                </div>
              </section>
            ))}
          </div>
        </div>
      </div>
      {pdfActionsOpen && pdfAsset && (
        <div className="modal-backdrop pdf-actions-backdrop">
          <section className="pdf-actions-modal">
            <div className="modal-head">
              <div>
                <h2>PDF พร้อมใช้งาน</h2>
                <p>{pdfAsset.filename}</p>
              </div>
              <button
                type="button"
                className="icon-button"
                aria-label="ปิดตัวเลือก PDF"
                onClick={() => setPdfActionsOpen(false)}
              >
                <X />
              </button>
            </div>
            <div className="pdf-actions-body">
              <div className="pdf-ready-card">
                <FileCheck2 size={25} />
                <div>
                  <strong>สร้างไฟล์ใบเสนอราคาเรียบร้อยแล้ว</strong>
                  <span>
                    {(pdfAsset.file.size / 1024 / 1024).toLocaleString("th-TH", {
                      minimumFractionDigits: 2,
                      maximumFractionDigits: 2,
                    })}{" "}
                    MB
                  </span>
                </div>
              </div>
              <div className="pdf-action-grid">
                {canSharePdf && (
                  <button type="button" className="primary-button" onClick={sharePdf}>
                    <Share2 size={18} />
                    แชร์ PDF
                  </button>
                )}
                <a
                  className={canSharePdf ? "secondary-button" : "primary-button"}
                  href={pdfAsset.downloadUrl}
                  download={pdfAsset.downloadFilename}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  <Download size={18} />
                  บันทึก PDF ลงเครื่อง
                </a>
                <button type="button" className="secondary-button" onClick={openPdf}>
                  <ExternalLink size={18} />
                  ดู PDF ใน Browser
                </button>
                <button
                  type="button"
                  className="secondary-button"
                  onClick={exportExcel}
                  disabled={excelLoading}
                  aria-busy={excelLoading}
                >
                  {excelLoading ? <RefreshCw className="spin-icon" size={18} /> : <FileSpreadsheet size={18} />}
                  {excelLoading ? "กำลังสร้าง Excel..." : "ดาวน์โหลด Excel (.xlsx)"}
                </button>
              </div>
              <p className="pdf-mobile-help">
                {canSharePdf
                  ? "บน iPhone และ Android กด “แชร์ PDF” เพื่อส่งผ่าน LINE, Mail, AirDrop หรือบันทึกเข้า Files"
                  : "กด “บันทึก PDF ลงเครื่อง” เพื่อดาวน์โหลดตรงเข้าเครื่อง โดยไม่ต้องเปิดหน้า PDF ใน Browser"}
              </p>
            </div>
          </section>
        </div>
      )}
    </div>
  );
}

function CustomerDirectory({
  customers,
  currentUser,
  onSave,
  onStatusChange,
  onOpenQuote: _onOpenQuote,
  backendOnline,
  notify,
}) {
  const [search, setSearch] = useState("");
  const [status, setStatus] = useState("active");
  const [formOpen, setFormOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [statusTarget, setStatusTarget] = useState(null);
  const [statusReason, setStatusReason] = useState("");
  const [statusSaving, setStatusSaving] = useState(false);
  const [historyData, setHistoryData] = useState(null);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [previewDocument, setPreviewDocument] = useState(null);
  const [form, setForm] = useState({
    name: "",
    taxId: "",
    phone: "",
    email: "",
    contact: "",
    address: "",
    paymentTermsDays: 30,
  });
  const editing = Boolean(form.id);
  const canEdit = ["admin", "manager", "sales"].includes(currentUser?.role);
  const canManageStatus = ["admin", "manager"].includes(currentUser?.role);
  const activeCount = customers.filter(
    (customer) => customer.active !== false,
  ).length;
  const inactiveCount = customers.length - activeCount;
  const openCreate = () => {
    setForm({
      name: "",
      taxId: "",
      phone: "",
      email: "",
      contact: "",
      address: "",
      paymentTermsDays: 30,
    });
    setFormOpen(true);
  };
  const openEdit = (customer) => {
    setForm({
      ...customer,
      taxId: customer.taxId || "",
      phone: customer.phone || "",
      email: customer.email || "",
      contact: customer.contact || "",
      address: customer.address || "",
      paymentTermsDays: customer.paymentTermsDays || 0,
    });
    setFormOpen(true);
  };
  const filtered = customers.filter((customer) => {
    const matchesStatus =
      status === "all" ||
      (status === "active"
        ? customer.active !== false
        : customer.active === false);
    const haystack =
      `${customer.name} ${customer.code || ""} ${customer.sapCardCode || ""} ${customer.taxId || ""} ${customer.phone || ""} ${customer.email || ""} ${customer.contact || ""} ${customer.address || ""}`.toLowerCase();
    return matchesStatus && haystack.includes(search.trim().toLowerCase());
  });
  const submit = async (event) => {
    event.preventDefault();
    setSaving(true);
    try {
      await onSave(form);
      setForm({
        name: "",
        taxId: "",
        phone: "",
        email: "",
        contact: "",
        address: "",
        paymentTermsDays: 30,
      });
      setFormOpen(false);
    } catch (error) {
      notify(error.message || "ไม่สามารถบันทึกข้อมูลลูกค้าได้");
    } finally {
      setSaving(false);
    }
  };
  const openStatus = (customer) => {
    setStatusTarget(customer);
    setStatusReason("");
  };
  const confirmStatus = async (event) => {
    event.preventDefault();
    if (!statusTarget) return;
    setStatusSaving(true);
    try {
      await onStatusChange(
        statusTarget,
        statusTarget.active === false,
        statusReason,
      );
      setStatusTarget(null);
      setStatusReason("");
    } catch (error) {
      notify(error.message || "ไม่สามารถเปลี่ยนสถานะลูกค้าได้");
    } finally {
      setStatusSaving(false);
    }
  };
  const openHistory = async (customer) => {
    setHistoryData({ customer, timeline: [] });
    setHistoryLoading(true);
    try {
      const response = await api.customerHistory(customer.id);
      setHistoryData(response.data);
    } catch (error) {
      setHistoryData(null);
      notify(error.message || "ไม่สามารถโหลดประวัติลูกค้าได้");
    } finally {
      setHistoryLoading(false);
    }
  };
  // Open the actual quotation document in place (over the history modal) instead of
  // navigating away — keeps the customer in context and always shows the document.
  const openDocument = async (quote) => {
    if (!quote?.id) return notify("ไม่พบเอกสารนี้ในฐานข้อมูลกลาง");
    setHistoryLoading(true);
    try {
      const { data } = await api.quotation(quote.id);
      api.logQuotationEvent(quote.id, "view_document").catch(() => {});
      setPreviewDocument(quotationDetailToPreview(data, quote.id));
    } catch (error) {
      notify(error.message || "ไม่สามารถเปิดเอกสารได้");
    } finally {
      setHistoryLoading(false);
    }
  };
  const actionLabels = {
    create: "สร้างข้อมูลลูกค้า",
    update: "แก้ไขข้อมูล",
    archive: "พักการใช้งาน",
    restore: "เปิดใช้งานกลับ",
  };
  return (
    <div className="customers-page page-stack">
      <section className="customer-hero">
        <div className="customer-hero-copy">
          <span className="eyebrow dark">
            <Database size={15} />
            MASTER DATA GOVERNANCE
          </span>
          <h2>
            ศูนย์กลางข้อมูลลูกค้า
            <br />
            <span>ที่ทุกทีมเชื่อถือได้</span>
          </h2>
          <p>
            จัดการข้อมูลลูกค้าด้วยมาตรฐานเดียว เก็บ snapshot ของทุกเอกสาร
            และติดตามการใช้งานย้อนหลังได้ทุกฉบับ
          </p>
          <div
            className="customer-assurance"
            aria-label="มาตรฐานการจัดการข้อมูลลูกค้า"
          >
            <span>
              <ShieldCheck size={14} />
              รักษาประวัติเอกสาร
            </span>
            <span>
              <BadgeCheck size={14} />
              ข้อมูลมาตรฐานเดียว
            </span>
            {SAP_UI_ENABLED && (
              <span className="sap-ready">
                <span className="status-dot" />
                SAP READY
              </span>
            )}
          </div>
        </div>
        <div className="customer-master-summary">
          <div>
            <strong>{activeCount}</strong>
            <span>ใช้งานอยู่</span>
          </div>
          <div>
            <strong>{inactiveCount}</strong>
            <span>พักการใช้งาน</span>
          </div>
          <div>
            <strong>
              {customers.reduce(
                (sum, item) => sum + Number(item.quotationCount || 0),
                0,
              )}
            </strong>
            <span>ใบเสนอราคา</span>
          </div>
        </div>
      </section>
      <section className="panel customer-panel">
        <div className="customer-tools">
          <SearchInput
            value={search}
            onChange={setSearch}
            placeholder="ค้นหาชื่อ รหัส เลขภาษี เบอร์โทร อีเมล ผู้ติดต่อ หรือที่อยู่..."
          />
          <div className="customer-status-filter">
            {[
              ["active", "ใช้งานอยู่", activeCount],
              ["inactive", "พักใช้งาน", inactiveCount],
              ["all", "ทั้งหมด", customers.length],
            ].map(([value, label, count]) => (
              <button
                type="button"
                key={value}
                className={status === value ? "active" : ""}
                onClick={() => setStatus(value)}
              >
                {label}
                <span>{count}</span>
              </button>
            ))}
          </div>
          {canEdit && (
            <button
              className="primary-button"
              onClick={openCreate}
              disabled={!backendOnline}
            >
              <Plus size={18} />
              เพิ่มลูกค้า
            </button>
          )}
        </div>
        <div className="customer-table-wrap">
          <table className="customer-table customer-master-table">
            <thead>
              <tr>
                <th>สถานะ / รหัส</th>
                <th>ชื่อบริษัท / ลูกค้า</th>
                <th>เลขภาษี / ผู้ติดต่อ</th>
                <th>โทรศัพท์</th>
                <th>เครดิต</th>
                <th>ใบเสนอราคา</th>
                <th>ใช้ล่าสุด</th>
                {SAP_UI_ENABLED && <th>SAP B1</th>}
                <th>จัดการ</th>
              </tr>
            </thead>
            <tbody>
              {filtered.map((customer) => (
                <tr
                  className={customer.active === false ? "inactive" : ""}
                  key={customer.id || customer.name}
                >
                  <td>
                    <span
                      className={`customer-state ${customer.active === false ? "inactive" : "active"}`}
                    >
                      {customer.active === false ? "พักใช้งาน" : "ใช้งานอยู่"}
                    </span>
                    <strong className="customer-code">
                      {customer.code || "-"}
                    </strong>
                  </td>
                  <td>
                    <button
                      type="button"
                      className="customer-name customer-name-button"
                      onClick={() => openHistory(customer)}
                      title="ดูประวัติและใบเสนอราคาของลูกค้ารายนี้"
                    >
                      <span>{customer.name.slice(0, 1)}</span>
                      <div>
                        <strong>{customer.name}</strong>
                        <small>
                          {customer.address || "ยังไม่ได้ระบุที่อยู่"}
                        </small>
                      </div>
                    </button>
                  </td>
                  <td>
                    <strong>{customer.taxId || "-"}</strong>
                    <small className="table-subtext">
                      {customer.contact || "ไม่ระบุผู้ติดต่อ"}
                    </small>
                  </td>
                  <td>{customer.phone || "-"}</td>
                  <td>{customer.paymentTermsDays || 0} วัน</td>
                  <td>
                    <strong>
                      {Number(customer.quotationCount || 0).toLocaleString(
                        "th-TH",
                      )}
                    </strong>{" "}
                    ฉบับ
                  </td>
                  <td>
                    {customer.lastQuotationAt
                      ? thaiDate(customer.lastQuotationAt)
                      : "ยังไม่เคย"}
                  </td>
                  {SAP_UI_ENABLED && (
                    <td>
                      <span
                        className={`sync-pill ${customer.sapSyncStatus === "synced" ? "synced" : ""}`}
                      >
                        {customer.sapCardCode || "ยังไม่เชื่อม"}
                      </span>
                    </td>
                  )}
                  <td>
                    <div className="customer-row-actions">
                      {canEdit && customer.active !== false && (
                        <button
                          className="icon-button"
                          onClick={() => openEdit(customer)}
                          aria-label={`แก้ไข ${customer.name}`}
                          title="แก้ไข"
                        >
                          <Edit3 size={17} />
                        </button>
                      )}
                      <button
                        className="icon-button"
                        onClick={() => openHistory(customer)}
                        aria-label={`ประวัติ ${customer.name}`}
                        title="ดูประวัติ"
                      >
                        <History size={17} />
                      </button>
                      {canManageStatus && (
                        <button
                          className={`icon-button ${customer.active === false ? "" : "danger"}`}
                          onClick={() => openStatus(customer)}
                          aria-label={`${customer.active === false ? "เปิดใช้งาน" : "พักการใช้งาน"} ${customer.name}`}
                          title={
                            customer.active === false
                              ? "เปิดใช้งานกลับ"
                              : "พักการใช้งาน"
                          }
                        >
                          {customer.active === false ? (
                            <RefreshCw size={17} />
                          ) : (
                            <Trash2 size={17} />
                          )}
                        </button>
                      )}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {!filtered.length && (
          <div className="empty-state">
            <div className="empty-icon">
              <Users size={28} />
            </div>
            <h3>ไม่พบข้อมูลลูกค้า</h3>
            <p>ลองเปลี่ยนคำค้นหาหรือตัวกรองสถานะ</p>
          </div>
        )}
      </section>
      {formOpen && (
        <div className="modal-backdrop">
          <form className="customer-modal" onSubmit={submit}>
            <div className="modal-head">
              <div>
                <h2>{editing ? "แก้ไขข้อมูลลูกค้า" : "เพิ่มข้อมูลลูกค้า"}</h2>
                <p>
                  {editing
                    ? `กำลังแก้ไข ${form.code || form.name}`
                    : "ระบบจะสร้างรหัสลูกค้าให้อัตโนมัติและไม่ใช้รหัสซ้ำ"}
                </p>
              </div>
              <button
                type="button"
                className="icon-button"
                onClick={() => setFormOpen(false)}
              >
                <X />
              </button>
            </div>
            <div className="form-grid two">
              <label className="field span-2">
                <span>ชื่อบริษัท / ลูกค้า *</span>
                <input
                  required
                  value={form.name}
                  onChange={(e) => setForm({ ...form, name: e.target.value })}
                  placeholder="เช่น บริษัท ตัวอย่าง จำกัด"
                />
              </label>
              <label className="field">
                <span>เลขประจำตัวผู้เสียภาษี</span>
                <input
                  value={form.taxId}
                  onChange={(e) => setForm({ ...form, taxId: e.target.value })}
                />
              </label>
              <label className="field">
                <span>ชื่อผู้ติดต่อ</span>
                <input
                  value={form.contact}
                  onChange={(e) =>
                    setForm({ ...form, contact: e.target.value })
                  }
                />
              </label>
              <label className="field">
                <span>โทรศัพท์</span>
                <input
                  value={form.phone}
                  onChange={(e) => setForm({ ...form, phone: e.target.value })}
                />
              </label>
              <label className="field">
                <span>อีเมล</span>
                <input
                  type="email"
                  value={form.email}
                  onChange={(e) => setForm({ ...form, email: e.target.value })}
                />
              </label>
              <label className="field span-2">
                <span>ที่อยู่ออกเอกสาร</span>
                <textarea
                  rows="3"
                  value={form.address}
                  onChange={(e) =>
                    setForm({ ...form, address: e.target.value })
                  }
                />
              </label>
              <label className="field">
                <span>เครดิตการชำระเงิน (วัน)</span>
                <input
                  type="number"
                  min="0"
                  value={form.paymentTermsDays}
                  onChange={(e) =>
                    setForm({
                      ...form,
                      paymentTermsDays: Number(e.target.value),
                    })
                  }
                />
              </label>
            </div>
            <div className="modal-actions">
              <button
                type="button"
                className="secondary-button"
                onClick={() => setFormOpen(false)}
              >
                ยกเลิก
              </button>
              <button className="primary-button" disabled={saving}>
                {saving ? (
                  <RefreshCw className="spin-icon" size={17} />
                ) : (
                  <Save size={17} />
                )}
                {editing ? "บันทึกการแก้ไข" : "บันทึกลูกค้า"}
              </button>
            </div>
          </form>
        </div>
      )}
      {statusTarget && (
        <div className="modal-backdrop">
          <form className="customer-status-modal" onSubmit={confirmStatus}>
            <div className="modal-head">
              <div>
                <h2>
                  {statusTarget.active === false
                    ? "เปิดใช้งานลูกค้ากลับ"
                    : "พักการใช้งานลูกค้า"}
                </h2>
                <p>
                  {statusTarget.code} · {statusTarget.name}
                </p>
              </div>
              <button
                type="button"
                className="icon-button"
                onClick={() => setStatusTarget(null)}
              >
                <X />
              </button>
            </div>
            <div className="customer-status-body">
              {statusTarget.active === false ? (
                <div className="safe-note">
                  <CheckCircle2 size={18} />
                  ลูกค้าจะกลับมาให้เลือกในใบเสนอราคาใหม่ได้อีกครั้ง
                </div>
              ) : (
                <>
                  <div className="archive-warning">
                    <Info size={19} />
                    <div>
                      <strong>ข้อมูลจะไม่ถูกลบ</strong>
                      <p>
                        ใบเสนอราคาเดิมและประวัติทั้งหมดจะยังคงอยู่
                        แต่ลูกค้าจะไม่ปรากฏให้เลือกในเอกสารใหม่
                      </p>
                    </div>
                  </div>
                  <label className="field">
                    <span>เหตุผลที่พักการใช้งาน *</span>
                    <textarea
                      required
                      rows="3"
                      maxLength="500"
                      value={statusReason}
                      onChange={(event) => setStatusReason(event.target.value)}
                      placeholder="เช่น ลูกค้าหยุดกิจการ หรือสร้างข้อมูลซ้ำ"
                    />
                  </label>
                </>
              )}
            </div>
            <div className="modal-actions">
              <button
                type="button"
                className="secondary-button"
                onClick={() => setStatusTarget(null)}
              >
                ยกเลิก
              </button>
              <button
                className={
                  statusTarget.active === false
                    ? "primary-button"
                    : "danger-button"
                }
                disabled={statusSaving}
              >
                {statusSaving ? (
                  <RefreshCw className="spin-icon" size={17} />
                ) : statusTarget.active === false ? (
                  <RefreshCw size={17} />
                ) : (
                  <Trash2 size={17} />
                )}
                {statusTarget.active === false
                  ? "เปิดใช้งานกลับ"
                  : "ยืนยันพักการใช้งาน"}
              </button>
            </div>
          </form>
        </div>
      )}
      {historyData && (
        <div className="modal-backdrop">
          <div className="timeline-modal">
            <div className="modal-head">
              <div>
                <h2>ประวัติข้อมูลลูกค้า</h2>
                <p>
                  {historyData.customer.code} · {historyData.customer.name}
                </p>
              </div>
              <button
                type="button"
                className="icon-button"
                onClick={() => setHistoryData(null)}
              >
                <X />
              </button>
            </div>
            <div className="timeline-body">
              <div className="customer-history-summary">
                <div>
                  <span>สถานะ</span>
                  <strong>
                    {historyData.customer.active === false
                      ? "พักการใช้งาน"
                      : "ใช้งานอยู่"}
                  </strong>
                </div>
                <div>
                  <span>ใบเสนอราคา</span>
                  <strong>
                    {Number(historyData.customer.quotationCount || 0)} ฉบับ
                  </strong>
                </div>
                <div>
                  <span>ใช้ล่าสุด</span>
                  <strong>
                    {historyData.customer.lastQuotationAt
                      ? thaiDate(historyData.customer.lastQuotationAt)
                      : "ยังไม่เคย"}
                  </strong>
                </div>
              </div>
              {historyLoading ? (
                <div className="history-loading">
                  <RefreshCw className="spin-icon" />
                  กำลังโหลดประวัติ...
                </div>
              ) : (
                <>
                  <div className="customer-quotation-list">
                    <div className="timeline-section-label">
                      ใบเสนอราคาที่เคยออก
                      {historyData.quotations?.length
                        ? ` (${historyData.quotations.length})`
                        : ""}
                    </div>
                    {historyData.quotations?.length ? (
                      historyData.quotations.map((q) => (
                        <button
                          type="button"
                          className="customer-quote-row"
                          key={q.id}
                          onClick={() => openDocument(q)}
                          title="เปิดดูเอกสารใบเสนอราคานี้"
                        >
                          <div className="cq-left">
                            <div className="cq-main">
                              <strong>{quoteNumberLabel(q)}</strong>
                              <span className={`status status-${q.status}`}>
                                {statusThai[q.status] || q.status}
                              </span>
                            </div>
                            <div className="cq-sub">
                              <span>ออก {thaiDate(q.date)}</span>
                              {q.validUntil && (
                                <span>· หมดอายุ {thaiDate(q.validUntil)}</span>
                              )}
                              {q.createdBy && <span>· โดย {q.createdBy}</span>}
                            </div>
                          </div>
                          <div className="cq-meta">
                            <strong>฿{money(q.total)}</strong>
                            <ArrowRight size={15} />
                          </div>
                        </button>
                      ))
                    ) : (
                      <div className="empty-state compact">
                        <p>ยังไม่เคยออกใบเสนอราคาให้ลูกค้ารายนี้</p>
                      </div>
                    )}
                  </div>
                  <div className="timeline-section-label">
                    การเปลี่ยนแปลงข้อมูลลูกค้า
                  </div>
                  <div className="timeline-list">
                    {historyData.timeline.map((event, index) => (
                      <div className="timeline-event" key={event.id}>
                        <span className={index === 0 ? "current" : ""}>
                          <History size={15} />
                        </span>
                        <div>
                          <strong>
                            {actionLabels[event.action] || event.action}
                          </strong>
                          <p>ดำเนินการโดย {event.changedBy}</p>
                          <small>
                            {thaiDate(event.changedAt)} ·{" "}
                            {new Date(event.changedAt).toLocaleTimeString(
                              "th-TH",
                              { hour: "2-digit", minute: "2-digit" },
                            )}{" "}
                            น.
                          </small>
                          {event.action === "archive" &&
                            event.after?.archive_reason && (
                              <p className="archive-reason">
                                เหตุผล: {event.after.archive_reason}
                              </p>
                            )}
                        </div>
                      </div>
                    ))}
                    {!historyData.timeline.length && (
                      <div className="empty-state compact">
                        <p>ยังไม่มีประวัติการเปลี่ยนแปลง</p>
                      </div>
                    )}
                  </div>
                </>
              )}
            </div>
          </div>
        </div>
      )}
      {previewDocument && (
        <QuotePreview
          {...previewDocument}
          onClose={() => setPreviewDocument(null)}
          notify={notify}
          // Exports started from the customer history are just as auditable as
          // the ones from the quotation history, which already log them.
          onExport={(event) =>
            api
              .logQuotationEvent(previewDocument.quoteId, event)
              .catch((error) => notify(error.message))
          }
        />
      )}
    </div>
  );
}

function CompanySettings({
  company,
  issuerCompanies,
  section,
  backendOnline,
  fontScale,
  onFontScale,
  onSaved,
  onIssuersSaved,
  notify,
}) {
  const [form, setForm] = useState({ ...company });
  const [saving, setSaving] = useState(false);
  const update = (field, value) =>
    setForm((current) => ({ ...current, [field]: value }));

  if (section === "company")
    return (
      <IssuerCompanyRegistry
        companies={issuerCompanies}
        backendOnline={backendOnline}
        onSaved={onIssuersSaved}
        notify={notify}
      />
    );

  const reload = async () => {
    try {
      const response = await api.company();
      setForm(response.data);
      onSaved(response.data);
      notify("โหลดข้อมูลบริษัทล่าสุดแล้ว");
    } catch (error) {
      notify(error.message || "ไม่สามารถโหลดข้อมูลบริษัทได้");
    }
  };

  const save = async (event) => {
    event.preventDefault();
    if (!backendOnline)
      return notify("ฐานข้อมูลกลางไม่พร้อม ไม่สามารถบันทึกการตั้งค่าได้");
    setSaving(true);
    try {
      const response = await api.updateCompany({
        ...form,
        defaultTaxRate: Number(form.defaultTaxRate),
        taxId: form.taxId || null,
        address: form.address || null,
        phone: form.phone || null,
        email: form.email || "",
        website: form.website || "",
        quotationFooter: form.quotationFooter || null,
      });
      setForm(response.data);
      onSaved(response.data);
      notify("บันทึกการตั้งค่าบริษัทเรียบร้อยแล้ว");
    } catch (error) {
      notify(error.message || "ไม่สามารถบันทึกข้อมูลบริษัทได้");
    } finally {
      setSaving(false);
    }
  };

  const companyFields = (
    <div className="form-grid two company-form-grid">
      <label className="field">
        <span>รหัสบริษัท</span>
        <input value={form.code || ""} readOnly className="read-only-input" />
        <small>รหัสอ้างอิงระบบ ไม่สามารถแก้ไขจากหน้านี้</small>
      </label>
      <label className="field">
        <span>เลขประจำตัวผู้เสียภาษี</span>
        <input
          value={form.taxId || ""}
          onChange={(event) => update("taxId", event.target.value)}
          maxLength="20"
        />
      </label>
      <label className="field span-2">
        <span>ชื่อบริษัทตามกฎหมาย *</span>
        <input
          required
          value={form.legalName || ""}
          onChange={(event) => update("legalName", event.target.value)}
        />
      </label>
      <label className="field span-2">
        <span>ที่อยู่สำนักงานใหญ่</span>
        <textarea
          rows="4"
          value={form.address || ""}
          onChange={(event) => update("address", event.target.value)}
        />
      </label>
      <label className="field">
        <span>โทรศัพท์</span>
        <input
          value={form.phone || ""}
          onChange={(event) => update("phone", event.target.value)}
        />
      </label>
      <label className="field">
        <span>อีเมลบริษัท</span>
        <input
          type="email"
          value={form.email || ""}
          onChange={(event) => update("email", event.target.value)}
          placeholder="contact@company.com"
        />
      </label>
      <label className="field span-2">
        <span>เว็บไซต์</span>
        <input
          type="url"
          value={form.website || ""}
          onChange={(event) => update("website", event.target.value)}
          placeholder="https://www.company.com"
        />
      </label>
    </div>
  );

  const documentFields = (
    <div className="form-grid two company-form-grid">
      <label className="field">
        <span>Prefix เลขใบเสนอราคา *</span>
        <input
          required
          value={form.quotePrefix || ""}
          onChange={(event) =>
            update("quotePrefix", event.target.value.toUpperCase())
          }
          maxLength="10"
        />
        <small>ใช้ A–Z, 0–9 และเครื่องหมายขีด เช่น QT</small>
      </label>
      <label className="field">
        <span>สกุลเงิน</span>
        <select
          value={form.currencyCode || "THB"}
          onChange={(event) => update("currencyCode", event.target.value)}
        >
          <option value="THB">THB — บาทไทย</option>
        </select>
        <small>ระบบรุ่นปัจจุบันรองรับการออกเอกสารเป็นเงินบาท</small>
      </label>
      <label className="field">
        <span>VAT เริ่มต้น (%)</span>
        <input
          type="number"
          min="0"
          max="100"
          step="0.01"
          value={form.defaultTaxRate ?? 7}
          onChange={(event) => update("defaultTaxRate", event.target.value)}
        />
      </label>
      <div className="field setting-preview">
        <span>ตัวอย่างเลขเอกสาร</span>
        <strong>{form.quotePrefix || "QT"}-6907-0001</strong>
        <small>ลำดับจริงออกจากฐานข้อมูลกลางเมื่อบันทึกเอกสาร</small>
      </div>
      <label className="field span-2">
        <span>ข้อความท้ายใบเสนอราคา</span>
        <textarea
          rows="3"
          value={form.quotationFooter || ""}
          onChange={(event) => update("quotationFooter", event.target.value)}
        />
      </label>
    </div>
  );

  return (
    <form className="company-settings page-stack" onSubmit={save}>
      <section className="company-settings-hero">
        <div className="company-logo-card">
          <img src="/assets/finfast-logo.png" alt="โลโก้บริษัท" />
        </div>
        <div>
          <span className={`connection-pill ${backendOnline ? "online" : ""}`}>
            <Database size={14} />
            {backendOnline ? "เชื่อมต่อฐานข้อมูลแล้ว" : "ฐานข้อมูลไม่พร้อม"}
          </span>
          <h2>{form.legalName || "ข้อมูลบริษัท"}</h2>
          <p>
            {section === "company"
              ? "ข้อมูลชุดนี้จะแสดงบนตัวอย่างและใบเสนอราคา PDF ทุกฉบับ"
              : "ค่ามาตรฐานสำหรับเอกสารใหม่และการแสดงผลของระบบ"}
          </p>
        </div>
        <div className="company-settings-actions">
          <button
            type="button"
            className="secondary-button"
            onClick={reload}
            disabled={!backendOnline}
          >
            โหลดใหม่
          </button>
          <button
            type="submit"
            className="primary-button"
            disabled={saving || !backendOnline}
          >
            <Save size={17} />
            {saving ? "กำลังบันทึก..." : "บันทึกการเปลี่ยนแปลง"}
          </button>
        </div>
      </section>

      <div className="company-settings-grid">
        <section className="form-card">
          <div className="card-title">
            <div>
              <span className="title-icon">
                <Building2 size={19} />
              </span>
              <div>
                <h3>
                  {section === "company"
                    ? "ข้อมูลนิติบุคคลและการติดต่อ"
                    : "ค่าเริ่มต้นของเอกสาร"}
                </h3>
                <p>
                  {section === "company"
                    ? "ตรวจสอบให้ตรงกับเอกสารจดทะเบียนและข้อมูลภาษี"
                    : "ใช้กับใบเสนอราคาที่สร้างใหม่หลังจากบันทึก"}
                </p>
              </div>
            </div>
          </div>
          {section === "company" ? companyFields : documentFields}
        </section>

        <aside className="company-side-stack">
          {section === "company" ? (
            <section className="form-card company-preview-card">
              <div className="card-title">
                <div>
                  <span className="title-icon blue">
                    <FileText size={19} />
                  </span>
                  <div>
                    <h3>ตัวอย่างหัวเอกสาร</h3>
                    <p>แสดงผลจากข้อมูลปัจจุบันในฟอร์ม</p>
                  </div>
                </div>
              </div>
              <div className="company-document-preview">
                <img src="/assets/finfast-logo.png" alt="" />
                <strong>{form.legalName || "-"}</strong>
                <span>{form.address || "-"}</span>
                <span>เลขประจำตัวผู้เสียภาษี {form.taxId || "-"}</span>
                <span>โทร. {form.phone || "-"}</span>
              </div>
            </section>
          ) : (
            <>
              <section className="form-card">
                <div className="card-title">
                  <div>
                    <span className="title-icon blue">
                      <Settings2 size={19} />
                    </span>
                    <div>
                      <h3>ขนาดตัวอักษร</h3>
                      <p>บันทึกเฉพาะอุปกรณ์ของผู้ใช้</p>
                    </div>
                  </div>
                </div>
                <div className="font-setting-options">
                  {[
                    ["standard", "มาตรฐาน"],
                    ["comfortable", "สบายตา"],
                    ["large", "ขนาดใหญ่"],
                  ].map(([value, label]) => (
                    <button
                      key={value}
                      type="button"
                      className={fontScale === value ? "active" : ""}
                      onClick={() => onFontScale(value)}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </section>
              <section className="form-card system-readiness">
                <div className="card-title">
                  <div>
                    <span className="title-icon">
                      <Globe2 size={19} />
                    </span>
                    <div>
                      <h3>สถานะระบบ</h3>
                      <p>บริการที่เกี่ยวข้องกับการออกเอกสาร</p>
                    </div>
                  </div>
                </div>
                <div>
                  <span>
                    <CheckCircle2 size={17} />
                    PostgreSQL พร้อมใช้งาน
                  </span>
                  <span>
                    <LockKeyhole size={17} />
                    เลขเอกสารออกจากฐานข้อมูลกลาง
                  </span>
                  {SAP_UI_ENABLED && (
                    <span className="muted">
                      <Info size={17} />
                      SAP B1 เตรียมไว้และยังปิดอยู่
                    </span>
                  )}
                </div>
              </section>
            </>
          )}
        </aside>
      </div>
    </form>
  );
}

const emptyIssuerCompany = {
  companyCode: "",
  legalName: "",
  branchName: "",
  taxId: "",
  address: "",
  phone: "",
  email: "",
  website: "",
  logoData: null,
  quotationFooter: "",
  currencyCode: "THB",
  defaultTaxRate: 7,
  isDefault: false,
  active: true,
};

function IssuerCompanyRegistry({ companies, backendOnline, onSaved, notify }) {
  const [selectedId, setSelectedId] = useState(
    companies.find((item) => item.isDefault)?.id || companies[0]?.id || "new",
  );
  const selected = companies.find((item) => item.id === selectedId);
  const [form, setForm] = useState(
    selected ? { ...selected } : { ...emptyIssuerCompany },
  );
  const [saving, setSaving] = useState(false);

  // Rebuild the form only when the selected company actually changes. Rebuilding
  // it whenever the `companies` array got a new identity (a bootstrap refresh, a
  // reload after saving) silently discarded whatever the user was typing.
  const loadedId = useRef(selectedId);
  useEffect(() => {
    const current = companies.find((item) => item.id === selectedId);
    if (!current && selectedId !== "new" && companies.length) {
      setSelectedId(companies[0].id);
      return;
    }
    if (loadedId.current === selectedId) return;
    loadedId.current = selectedId;
    if (current) setForm({ ...current });
  }, [companies, selectedId]);

  const choose = (company) => {
    setSelectedId(company.id);
    setForm({ ...company });
  };
  const createNew = () => {
    setSelectedId("new");
    setForm({ ...emptyIssuerCompany });
  };
  const update = (field, value) =>
    setForm((current) => ({ ...current, [field]: value }));
  const reload = async (preferredId) => {
    const response = await api.issuerCompanies();
    onSaved(response.data);
    const nextId =
      preferredId ||
      response.data.find((item) => item.isDefault)?.id ||
      response.data[0]?.id;
    if (nextId) setSelectedId(nextId);
    return response.data;
  };
  const chooseLogo = (event) => {
    const file = event.target.files?.[0];
    if (!file) return;
    if (!["image/png", "image/jpeg", "image/webp"].includes(file.type))
      return notify("รองรับโลโก้ PNG, JPEG หรือ WebP เท่านั้น");
    if (file.size > 2 * 1024 * 1024)
      return notify("ไฟล์โลโก้ต้องมีขนาดไม่เกิน 2 MB");
    const reader = new FileReader();
    reader.onload = () => update("logoData", String(reader.result));
    reader.onerror = () => notify("ไม่สามารถอ่านไฟล์โลโก้ได้");
    reader.readAsDataURL(file);
  };
  const save = async (event) => {
    event.preventDefault();
    if (!backendOnline)
      return notify("ฐานข้อมูลกลางไม่พร้อม ไม่สามารถบันทึกข้อมูลบริษัทได้");
    setSaving(true);
    try {
      const payload = {
        ...form,
        companyCode: form.companyCode.toUpperCase(),
        branchName: form.branchName || null,
        taxId: form.taxId || null,
        address: form.address || null,
        phone: form.phone || null,
        email: form.email || "",
        website: form.website || "",
        logoData: form.logoData || null,
        quotationFooter: form.quotationFooter || null,
        defaultTaxRate: Number(form.defaultTaxRate),
      };
      const response =
        selectedId === "new"
          ? await api.createIssuerCompany(payload)
          : await api.updateIssuerCompany(selectedId, {
              ...payload,
              version: form.version,
            });
      await reload(response.data.id);
      notify(
        selectedId === "new"
          ? "เพิ่มบริษัทผู้ออกเอกสารเรียบร้อยแล้ว"
          : "บันทึกข้อมูลบริษัทเรียบร้อยแล้ว",
      );
    } catch (error) {
      notify(error.message || "ไม่สามารถบันทึกข้อมูลบริษัทได้");
    } finally {
      setSaving(false);
    }
  };

  const logo = form.logoData || "/assets/finfast-logo.png";
  return (
    <div className="issuer-registry page-stack">
      <section className="company-settings-hero">
        <div className="company-logo-card">
          <img src={logo} alt="โลโก้บริษัท" />
        </div>
        <div>
          <span className={`connection-pill ${backendOnline ? "online" : ""}`}>
            <Database size={14} />
            {backendOnline ? "บันทึกใน PostgreSQL" : "ฐานข้อมูลไม่พร้อม"}
          </span>
          <h2>ทะเบียนบริษัทผู้ออกเอกสาร</h2>
          <p>
            เพิ่มหลายบริษัทพร้อมโลโก้ แล้วเลือกใช้ก่อนออกใบเสนอราคาแต่ละฉบับ
          </p>
        </div>
        <div className="company-settings-actions">
          <button
            type="button"
            className="secondary-button"
            onClick={() => reload()}
            disabled={!backendOnline}
          >
            โหลดใหม่
          </button>
          <button type="button" className="primary-button" onClick={createNew}>
            <Plus size={17} />
            เพิ่มบริษัท
          </button>
        </div>
      </section>

      <div className="issuer-registry-layout">
        <aside className="issuer-company-list">
          <div className="issuer-list-head">
            <strong>บริษัททั้งหมด</strong>
            <span>{companies.length} รายการ</span>
          </div>
          {companies.map((item) => (
            <button
              type="button"
              key={item.id}
              className={selectedId === item.id ? "active" : ""}
              onClick={() => choose(item)}
            >
              <img src={item.logoData || "/assets/finfast-logo.png"} alt="" />
              <div>
                <strong>{item.legalName}</strong>
                <span>
                  {item.companyCode} · {item.taxId || "ยังไม่มีเลขภาษี"}
                </span>
              </div>
              {item.isDefault && <em>ค่าเริ่มต้น</em>}
            </button>
          ))}
          {!companies.length && (
            <div className="issuer-list-empty">ยังไม่มีข้อมูลบริษัท</div>
          )}
        </aside>

        <form className="form-card issuer-company-form" onSubmit={save}>
          <div className="card-title">
            <div>
              <span className="title-icon">
                <Building2 size={19} />
              </span>
              <div>
                <h3>
                  {selectedId === "new"
                    ? "เพิ่มบริษัทใหม่"
                    : "แก้ไขข้อมูลบริษัท"}
                </h3>
                <p>ข้อมูลและโลโก้ชุดนี้จะแสดงบนหัวใบเสนอราคา</p>
              </div>
            </div>
          </div>
          <div className="issuer-logo-editor">
            <div className="issuer-logo-preview">
              <img src={logo} alt="ตัวอย่างโลโก้" />
            </div>
            <div>
              <strong>โลโก้บริษัท</strong>
              <span>PNG, JPEG หรือ WebP ขนาดไม่เกิน 2 MB</span>
              <div>
                <label className="secondary-button compact">
                  <UploadCloud size={16} />
                  เลือกไฟล์
                  <input
                    type="file"
                    accept="image/png,image/jpeg,image/webp"
                    onChange={chooseLogo}
                    hidden
                  />
                </label>
                {form.logoData && (
                  <button
                    type="button"
                    className="text-button danger-text"
                    onClick={() => update("logoData", null)}
                  >
                    นำโลโก้ออก
                  </button>
                )}
              </div>
            </div>
          </div>
          <div className="form-grid two company-form-grid">
            <label className="field">
              <span>รหัสบริษัท *</span>
              <input
                required
                value={form.companyCode || ""}
                onChange={(event) =>
                  update("companyCode", event.target.value.toUpperCase())
                }
                maxLength="30"
                placeholder="เช่น FINFAST-01"
              />
            </label>
            <label className="field">
              <span>เลขประจำตัวผู้เสียภาษี</span>
              <input
                value={form.taxId || ""}
                onChange={(event) => update("taxId", event.target.value)}
                maxLength="20"
              />
            </label>
            <label className="field span-2">
              <span>ชื่อบริษัทตามกฎหมาย *</span>
              <input
                required
                value={form.legalName || ""}
                onChange={(event) => update("legalName", event.target.value)}
              />
            </label>
            <label className="field span-2">
              <span>ชื่อสาขา</span>
              <input
                value={form.branchName || ""}
                onChange={(event) => update("branchName", event.target.value)}
                placeholder="เช่น สำนักงานใหญ่ หรือ สาขาชลบุรี"
              />
            </label>
            <label className="field span-2">
              <span>ที่อยู่สำหรับออกเอกสาร</span>
              <textarea
                rows="4"
                value={form.address || ""}
                onChange={(event) => update("address", event.target.value)}
              />
            </label>
            <label className="field">
              <span>โทรศัพท์</span>
              <input
                value={form.phone || ""}
                onChange={(event) => update("phone", event.target.value)}
              />
            </label>
            <label className="field">
              <span>อีเมลบริษัท</span>
              <input
                type="email"
                value={form.email || ""}
                onChange={(event) => update("email", event.target.value)}
              />
            </label>
            <label className="field span-2">
              <span>เว็บไซต์</span>
              <input
                type="url"
                value={form.website || ""}
                onChange={(event) => update("website", event.target.value)}
                placeholder="https://www.company.com"
              />
            </label>
            <label className="field">
              <span>VAT เริ่มต้น (%)</span>
              <input
                type="number"
                min="0"
                max="100"
                step="0.01"
                value={form.defaultTaxRate ?? 7}
                onChange={(event) =>
                  update("defaultTaxRate", event.target.value)
                }
              />
            </label>
            <label className="field checkbox-field">
              <span>การใช้งาน</span>
              <span className="checkbox-row">
                <input
                  type="checkbox"
                  checked={Boolean(form.isDefault)}
                  disabled={Boolean(form.id && form.isDefault)}
                  onChange={(event) =>
                    update("isDefault", event.target.checked)
                  }
                />
                ใช้เป็นบริษัทเริ่มต้น
              </span>
              <small>
                {form.id && form.isDefault
                  ? "หากต้องการเปลี่ยน ให้เปิดบริษัทอื่นและตั้งเป็นค่าเริ่มต้น"
                  : "ระบบจะเลือกบริษัทนี้อัตโนมัติเมื่อสร้างเอกสารใหม่"}
              </small>
            </label>
            <label className="field span-2">
              <span>ข้อความท้ายใบเสนอราคา</span>
              <textarea
                rows="3"
                value={form.quotationFooter || ""}
                onChange={(event) =>
                  update("quotationFooter", event.target.value)
                }
              />
            </label>
          </div>
          <div className="issuer-form-actions">
            <button
              type="button"
              className="secondary-button"
              onClick={() => (selected ? choose(selected) : createNew())}
            >
              ยกเลิก
            </button>
            <button
              className="primary-button"
              disabled={saving || !backendOnline}
            >
              <Save size={17} />
              {saving ? "กำลังบันทึก..." : "บันทึกบริษัท"}
            </button>
          </div>
        </form>

        <aside className="form-card company-preview-card issuer-live-preview">
          <div className="card-title">
            <div>
              <span className="title-icon blue">
                <FileText size={19} />
              </span>
              <div>
                <h3>ตัวอย่างหัวเอกสาร</h3>
                <p>ปรับตามข้อมูลในฟอร์มทันที</p>
              </div>
            </div>
          </div>
          <div className="company-document-preview">
            <img src={logo} alt="" />
            <strong>{form.legalName || "-"}</strong>
            {form.branchName && <span>{form.branchName}</span>}
            <span>{form.address || "-"}</span>
            <span>เลขประจำตัวผู้เสียภาษี {form.taxId || "-"}</span>
            <span>โทร. {form.phone || "-"}</span>
          </div>
        </aside>
      </div>
    </div>
  );
}

// One source of truth for the shape: resetting to a literal that omitted
// `username` left the field undefined, which crashed validation on save.
const emptyUserForm = {
  displayName: "",
  username: "",
  role: "sales",
  jobTitle: "",
  phone: "",
  sapEmployeeId: "",
  canApproveQuotations: false,
  approvalLimit: "",
  canManageProducts: false,
  canBypassQuotationApproval: false,
  allowedPages: [...rolePages.sales],
  password: "",
  confirmPassword: "",
};

function UserManagement({
  backendOnline,
  currentUser,
  allowedPages,
  onCurrentUserUpdated,
  onChangeOwnPassword,
  notify,
}) {
  const [users, setUsers] = useState([]);
  const [loading, setLoading] = useState(false);
  const [formOpen, setFormOpen] = useState(false);
  const [editingUser, setEditingUser] = useState(null);
  const [loginHistory, setLoginHistory] = useState(null);
  const [search, setSearch] = useState("");
  const [form, setForm] = useState({ ...emptyUserForm });
  const roleOptions =
    currentUser.role === "admin"
      ? Object.entries(roleLabels)
      : Object.entries(roleLabels).filter(([value]) =>
          ["sales", "viewer"].includes(value),
        );
  const canManageUser = (user) =>
    currentUser.role === "admin" ||
    (currentUser.role === "manager" && ["sales", "viewer"].includes(user.role));

  // Tag each request and drop superseded answers: typing fired one request per
  // keystroke with no ordering guarantee, so the list could settle on the results
  // for a prefix of what the user actually typed.
  const requestSeq = useRef(0);
  const load = async () => {
    if (!backendOnline) return;
    const seq = ++requestSeq.current;
    setLoading(true);
    try {
      const response = await api.users(search);
      if (seq !== requestSeq.current) return;
      setUsers(response.data);
    } catch (error) {
      if (seq === requestSeq.current) notify(error.message);
    } finally {
      if (seq === requestSeq.current) setLoading(false);
    }
  };
  useEffect(() => {
    if (!backendOnline) return;
    // Debounce the search itself, then refresh presence on a slow interval. The
    // interval used to be torn down and rebuilt on every keystroke.
    const debounce = window.setTimeout(load, 250);
    const timer = window.setInterval(load, 30000);
    return () => {
      window.clearTimeout(debounce);
      window.clearInterval(timer);
    };
  }, [backendOnline, search]);

  const openLoginHistory = async (user) => {
    setLoginHistory({ user, events: null });
    try {
      const response = await api.loginActivity({ userId: user.id, limit: 200 });
      setLoginHistory({ user, events: response.data });
    } catch (error) {
      setLoginHistory(null);
      notify(error.message || "ไม่สามารถโหลดประวัติเข้าใช้งานได้");
    }
  };

  const openCreateUser = () => {
    setEditingUser(null);
    setForm({ ...emptyUserForm });
    setFormOpen(true);
  };
  const openEditUser = (user) => {
    setEditingUser(user);
    setForm({
      displayName: user.displayName,
      username: user.username,
      role: user.role,
      jobTitle: user.jobTitle || "",
      phone: user.phone || "",
      sapEmployeeId: user.sapEmployeeId || "",
      canApproveQuotations: Boolean(user.canApproveQuotations),
      approvalLimit: user.approvalLimit ?? "",
      canManageProducts: Boolean(user.canManageProducts),
      canBypassQuotationApproval: Boolean(user.canBypassQuotationApproval),
      allowedPages: Array.isArray(user.allowedPages)
        ? [...user.allowedPages]
        : [...(rolePages[user.role] || ["dashboard"])],
      password: "",
      confirmPassword: "",
    });
    setFormOpen(true);
  };
  const submitUser = async (event) => {
    event.preventDefault();
    setLoading(true);
    try {
      const isOwnAccount = editingUser?.id === currentUser.id;
      if (!form.displayName.trim()) throw new Error("กรุณากรอกชื่อที่แสดง");
      if (!/^[a-zA-Z0-9._-]{3,50}$/.test(form.username.trim()))
        throw new Error("ชื่อผู้ใช้ต้องยาว 3-50 ตัว ใช้ได้เฉพาะ a-z 0-9 . _ -");
      if (!isOwnAccount && form.password !== form.confirmPassword)
        throw new Error("รหัสผ่านและการยืนยันไม่ตรงกัน");
      if (!editingUser && !form.password)
        throw new Error("กรุณากำหนดรหัสผ่านเริ่มต้น");
      if (!isOwnAccount && form.password && form.password.length < 6)
        throw new Error("รหัสผ่านต้องมีอย่างน้อย 6 ตัวอักษร");
      if (
        currentUser.role === "admin" &&
        form.canApproveQuotations &&
        form.role === "manager" &&
        !(Number(form.approvalLimit) > 0)
      )
        throw new Error("กรุณากำหนดวงเงินอนุมัติสำหรับผู้จัดการ");
      const { password: enteredPassword, confirmPassword: _confirmPassword, ...profile } = form;
      const password = isOwnAccount ? "" : enteredPassword;
      if (currentUser.role !== "admin") {
        delete profile.canApproveQuotations;
        delete profile.approvalLimit;
        delete profile.canManageProducts;
        delete profile.canBypassQuotationApproval;
        delete profile.allowedPages;
      }
      const payload = {
        ...profile,
        jobTitle: form.jobTitle || null,
        phone: form.phone || null,
        sapEmployeeId: form.sapEmployeeId ? Number(form.sapEmployeeId) : null,
      };
      if (currentUser.role === "admin") {
        payload.canApproveQuotations = Boolean(form.canApproveQuotations);
        payload.approvalLimit =
          form.canApproveQuotations && form.role === "manager"
            ? Number(form.approvalLimit)
            : null;
        payload.canManageProducts =
          form.role === "sales" ? Boolean(form.canManageProducts) : false;
        payload.canBypassQuotationApproval =
          form.role !== "viewer"
            ? Boolean(form.canBypassQuotationApproval)
            : false;
        payload.allowedPages =
          form.role === "admin"
            ? [...rolePages.admin]
            : [...form.allowedPages];
      }
      if (editingUser) {
        const response = await api.updateUser(editingUser.id, {
          ...payload,
          version: editingUser.version,
        });
        setUsers((current) =>
          current
            .map((item) => (item.id === editingUser.id ? response.data : item))
            .sort((a, b) => a.displayName.localeCompare(b.displayName, "th")),
        );
        if (editingUser.id === currentUser.id)
          onCurrentUserUpdated(response.data);
        if (password) {
          await api.resetUserPassword(editingUser.id, password);
          await load();
        }
        notify("แก้ไขข้อมูลผู้ใช้งานเรียบร้อย");
      } else {
        const response = await api.createUser({
          ...payload,
          initialPassword: password,
        });
        setUsers((current) =>
          [...current, response.data].sort((a, b) =>
            a.displayName.localeCompare(b.displayName, "th"),
          ),
        );
        notify("เพิ่มผู้ใช้งานเรียบร้อย");
      }
      setFormOpen(false);
      setEditingUser(null);
      setForm({ ...emptyUserForm });
    } catch (error) {
      notify(error.message);
    } finally {
      setLoading(false);
    }
  };
  const update = async (user, changes) => {
    try {
      const response = await api.updateUser(user.id, {
        ...changes,
        version: user.version,
      });
      setUsers((current) =>
        current.map((item) => (item.id === user.id ? response.data : item)),
      );
      notify("อัปเดตสิทธิ์ผู้ใช้แล้ว");
    } catch (error) {
      notify(error.message);
      load();
    }
  };
  const remove = async (user) => {
    if (
      !window.confirm(
        `ลบผู้ใช้ ${user.displayName} ใช่หรือไม่?\n\nผู้ใช้นี้จะเข้าสู่ระบบไม่ได้ แต่ประวัติใบเสนอราคาเดิมจะยังอยู่`,
      )
    )
      return;
    setLoading(true);
    try {
      await api.deleteUser(user.id);
      setUsers((current) => current.filter((item) => item.id !== user.id));
      if (editingUser?.id === user.id) {
        setEditingUser(null);
        setFormOpen(false);
      }
      notify("ลบผู้ใช้งานเรียบร้อยแล้ว");
    } catch (error) {
      notify(error.message);
    } finally {
      setLoading(false);
    }
  };
  const filtered = users.filter((user) =>
    `${user.displayName} ${user.username} ${user.jobTitle || ""}`
      .toLowerCase()
      .includes(search.toLowerCase()),
  );

  return (
    <div className="users-page page-stack">
      <section className="access-hero">
        <div>
          <span className="eyebrow dark">
            <ShieldCheck size={15} />
            ACCESS CONTROL
          </span>
          <h2>กำหนดสิทธิ์ให้เหมาะกับหน้าที่</h2>
          <p>ควบคุมผู้ที่สร้าง อนุมัติ แก้ไข ดูข้อมูล และเข้าถึงแต่ละเมนูขององค์กร</p>
        </div>
        <div className="role-summary">
          <div>
            <strong>{users.filter((user) => user.active).length}</strong>
            <span>ผู้ใช้ที่เปิดใช้งาน</span>
          </div>
          <div>
            <strong>
              {users.filter((user) => user.role === "admin").length}
            </strong>
            <span>ผู้ดูแลระบบ</span>
          </div>
        </div>
      </section>
      <section className="panel permission-matrix">
        <div className="panel-head">
          <div>
            <h3>ขอบเขตสิทธิ์ตามบทบาท</h3>
            <p>
              วงเงินอนุมัติเป็นสิทธิ์เสริมรายบุคคล
              ไม่ได้มาจากบทบาทเพียงอย่างเดียว
            </p>
          </div>
        </div>
        <div className="permission-table-wrap">
          <table>
            <thead>
              <tr>
                <th>บทบาท</th>
                <th>สร้างและส่งอนุมัติ</th>
                <th>ตัดสินใจอนุมัติ</th>
                <th>กำหนดวงเงิน</th>
                <th>ดูข้อมูล</th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <td>
                  <strong>ผู้ดูแลระบบ</strong>
                </td>
                <td>
                  <CheckCircle2 />
                  ได้
                </td>
                <td>
                  <CheckCircle2 />
                  เมื่อเปิดสิทธิ์
                </td>
                <td>
                  <CheckCircle2 />
                  ได้
                </td>
                <td>
                  <CheckCircle2 />
                  ทั้งหมด
                </td>
              </tr>
              <tr>
                <td>
                  <strong>ผู้จัดการ</strong>
                </td>
                <td>
                  <CheckCircle2 />
                  ได้
                </td>
                <td>
                  <CheckCircle2 />
                  ไม่เกินวงเงิน
                </td>
                <td>
                  <X />
                  ไม่ได้
                </td>
                <td>
                  <CheckCircle2 />
                  ทั้งหมด
                </td>
              </tr>
              <tr>
                <td>
                  <strong>ฝ่ายขาย</strong>
                </td>
                <td>
                  <CheckCircle2 />
                  เอกสารของตนเอง
                </td>
                <td>
                  <X />
                  ไม่ได้
                </td>
                <td>
                  <X />
                  ไม่ได้
                </td>
                <td>
                  <CheckCircle2 />
                  งานขาย
                </td>
              </tr>
              <tr>
                <td>
                  <strong>ดูข้อมูลเท่านั้น</strong>
                </td>
                <td>
                  <X />
                  ไม่ได้
                </td>
                <td>
                  <X />
                  ไม่ได้
                </td>
                <td>
                  <X />
                  ไม่ได้
                </td>
                <td>
                  <CheckCircle2 />
                  อ่านอย่างเดียว
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>
      <section className="panel user-panel">
        <div className="customer-tools">
          <SearchInput
            value={search}
            onChange={setSearch}
            placeholder="ค้นหาชื่อ ชื่อผู้ใช้ หรือตำแหน่ง..."
          />
          <button className="secondary-button" onClick={load}>
            <RefreshCw size={17} />
            รีเฟรช
          </button>
          {["admin", "manager"].includes(currentUser.role) && <button className="primary-button" onClick={openCreateUser} disabled={!backendOnline}><UserPlus size={18} />เพิ่มผู้ใช้</button>}
        </div>
        {!backendOnline ? (
          <div className="empty-state">
            <div className="empty-icon">
              <LockKeyhole size={28} />
            </div>
            <h3>ต้องเชื่อมต่อฐานข้อมูลก่อน</h3>
            <p>เปิด PostgreSQL และ Web API เพื่อจัดการผู้ใช้ส่วนกลาง</p>
          </div>
        ) : (
          <div className="user-grid">
            {filtered.map((user) => (
              <article
                className={`user-card-panel ${!user.active ? "inactive" : ""}`}
                key={user.id}
              >
                <div className="user-card-top">
                  <div className="user-avatar-large">
                    {user.displayName.slice(0, 1)}
                    {user.online && <i />}
                  </div>
                  <span
                    className={`account-state ${!user.active ? "inactive" : user.online ? "online" : "offline"}`}
                  >
                    {!user.active
                      ? "ปิดบัญชี"
                      : !user.hasPassword
                        ? "ต้องตั้งรหัสผ่าน"
                        : user.online
                          ? "ออนไลน์"
                          : "ออฟไลน์"}
                  </span>
                  {canManageUser(user) && (
                    <div className="user-card-actions">
                      <button
                        className="icon-button"
                        onClick={() => openEditUser(user)}
                        aria-label={`แก้ไข ${user.displayName}`}
                      >
                        <Edit3 size={17} />
                      </button>
                      {user.id !== currentUser.id && (
                        <button
                          className="icon-button danger"
                          onClick={() => remove(user)}
                          aria-label={`ลบ ${user.displayName}`}
                        >
                          <Trash2 size={17} />
                        </button>
                      )}
                    </div>
                  )}
                </div>
                <h3>{user.displayName}</h3>
                <p>{user.jobTitle || "ยังไม่ได้ระบุตำแหน่ง"}</p>
                <span className="user-username">@{user.username}</span>
                <div className="user-meta">
                  <span>
                    <ShieldCheck size={14} />
                    บทบาท
                  </span>
                  <select
                    value={user.role}
                    disabled={!canManageUser(user)}
                    onChange={(event) =>
                      update(user, { role: event.target.value })
                    }
                  >
                    {roleOptions.map(([value, label]) => (
                      <option key={value} value={value}>
                        {label}
                      </option>
                    ))}
                    {!roleOptions.some(([value]) => value === user.role) && (
                      <option value={user.role}>{roleLabels[user.role]}</option>
                    )}
                  </select>
                </div>
                <div className="user-meta">
                  <span>
                    <Wifi size={14} />
                    พบล่าสุด
                  </span>
                  <strong>
                    {user.online
                      ? "ขณะนี้"
                      : user.lastSeenAt
                        ? thaiDate(user.lastSeenAt)
                        : "ยังไม่เคยเข้าสู่ระบบ"}
                  </strong>
                </div>
                <div className="user-meta">
                  <span>
                    <LogIn size={14} />
                    เข้าสู่ระบบล่าสุด
                  </span>
                  <strong>
                    {user.lastLoginAt
                      ? new Date(user.lastLoginAt).toLocaleString("th-TH", {
                          dateStyle: "short",
                          timeStyle: "short",
                        })
                      : "ยังไม่เคย"}
                  </strong>
                </div>
                <div className="user-meta">
                  <span>
                    <CircleDollarSign size={14} />
                    วงเงินอนุมัติ
                  </span>
                  <strong>
                    {user.canApproveQuotations
                      ? user.approvalLimit == null
                        ? "ไม่จำกัด"
                        : `฿${money(user.approvalLimit)}`
                      : "ไม่มีสิทธิ์"}
                  </strong>
                </div>
                <div className="user-meta">
                  <span>
                    <ShieldCheck size={14} />
                    ข้ามอนุมัติรายใบ
                  </span>
                  <strong>
                    {user.canBypassQuotationApproval
                      ? "ได้รับสิทธิ์"
                      : "ไม่ได้รับสิทธิ์"}
                  </strong>
                </div>
                <div className="user-meta">
                  <span>
                    <Layers3 size={14} />
                    เมนูที่เปิด
                  </span>
                  <strong>
                    {(user.allowedPages || rolePages[user.role] || []).length}/
                    {(rolePages[user.role] || []).length} เมนู
                  </strong>
                </div>
                <div className="user-meta">
                  <span>SAP Employee ID</span>
                  <strong>{user.sapEmployeeId || "ยังไม่เชื่อม"}</strong>
                </div>
                {allowedPages.includes("login-activity") && (
                  <button
                    className="secondary-button full user-login-history-button"
                    onClick={() => openLoginHistory(user)}
                  >
                    <History size={15} />
                    ประวัติเข้าใช้งาน
                  </button>
                )}
                {canManageUser(user) && (
                  <button
                    className={`account-toggle ${user.active ? "deactivate" : "activate"}`}
                    onClick={() => update(user, { active: !user.active })}
                  >
                    {user.active ? "ปิดการใช้งาน" : "เปิดการใช้งาน"}
                  </button>
                )}
              </article>
            ))}
          </div>
        )}
        {loading && (
          <div className="panel-loading">
            <div className="spinner" />
            กำลังโหลดข้อมูลผู้ใช้...
          </div>
        )}
      </section>
      {formOpen && (
        <div className="modal-backdrop">
          <form className="customer-modal" noValidate onSubmit={submitUser}>
            <div className="modal-head">
              <div>
                <h2>
                  {editingUser ? "แก้ไขผู้ใช้งานและสิทธิ์" : "เพิ่มผู้ใช้งาน"}
                </h2>
                <p>
                  {editingUser
                    ? `กำลังแก้ไข ${editingUser.displayName}`
                    : "กำหนดข้อมูลและสิทธิ์เริ่มต้นสำหรับสมาชิกใหม่"}
                </p>
              </div>
              <button
                type="button"
                className="icon-button"
                onClick={() => setFormOpen(false)}
              >
                <X />
              </button>
            </div>
            <div className="form-grid two">
              <label className="field">
                <span>ชื่อที่แสดง *</span>
                <input
                  value={form.displayName}
                  onChange={(e) =>
                    setForm({ ...form, displayName: e.target.value })
                  }
                />
              </label>
              <label className="field">
                <span>ชื่อผู้ใช้ (สำหรับเข้าสู่ระบบ) *</span>
                <input
                  value={form.username}
                  onChange={(e) =>
                    setForm({ ...form, username: e.target.value })
                  }
                  placeholder="เช่น somchai"
                  autoComplete="off"
                />
              </label>
              <label className="field">
                <span>บทบาท</span>
                <select
                  value={form.role}
                  onChange={(e) =>
                    setForm({
                      ...form,
                      role: e.target.value,
                      allowedPages: [...(rolePages[e.target.value] || ["dashboard"])],
                      canApproveQuotations: ["admin", "manager"].includes(
                        e.target.value,
                      )
                        ? form.canApproveQuotations
                        : false,
                      canBypassQuotationApproval:
                        e.target.value !== "viewer"
                          ? form.canBypassQuotationApproval
                          : false,
                    })
                  }
                >
                  {roleOptions.map(([value, label]) => (
                    <option key={value} value={value}>
                      {label}
                    </option>
                  ))}
                </select>
              </label>
              <label className="field">
                <span>ตำแหน่งงาน</span>
                <input
                  value={form.jobTitle}
                  onChange={(e) =>
                    setForm({ ...form, jobTitle: e.target.value })
                  }
                />
              </label>
              <label className="field">
                <span>โทรศัพท์</span>
                <input
                  value={form.phone}
                  onChange={(e) => setForm({ ...form, phone: e.target.value })}
                />
              </label>
              <label className="field">
                <span>SAP Employee ID</span>
                <input
                  type="number"
                  min="1"
                  value={form.sapEmployeeId}
                  onChange={(e) =>
                    setForm({ ...form, sapEmployeeId: e.target.value })
                  }
                />
              </label>
              {currentUser.role === "admin" &&
                ["admin", "manager"].includes(form.role) && (
                  <>
                    <label className="field checkbox-field">
                      <span>สิทธิ์อนุมัติใบเสนอราคา</span>
                      <span className="checkbox-row">
                        <input
                          type="checkbox"
                          checked={form.canApproveQuotations}
                          onChange={(e) =>
                            setForm({
                              ...form,
                              canApproveQuotations: e.target.checked,
                            })
                          }
                        />
                        เปิดสิทธิ์ตัดสินใจอนุมัติ
                      </span>
                    </label>
                    <label className="field">
                      <span>วงเงินอนุมัติสูงสุด</span>
                      <input
                        type="number"
                        min="0"
                        step="0.01"
                        disabled={
                          !form.canApproveQuotations || form.role === "admin"
                        }
                        required={
                          form.canApproveQuotations && form.role === "manager"
                        }
                        value={form.role === "admin" ? "" : form.approvalLimit}
                        onChange={(e) =>
                          setForm({ ...form, approvalLimit: e.target.value })
                        }
                        placeholder={
                          form.role === "admin" ? "ไม่จำกัด" : "เช่น 500000"
                        }
                      />
                    </label>
                  </>
                )}
              {currentUser.role === "admin" && form.role === "sales" && (
                <label className="field checkbox-field span-2">
                  <span>สิทธิ์จัดการคลังสินค้า</span>
                  <span className="checkbox-row">
                    <input
                      type="checkbox"
                      checked={form.canManageProducts}
                      onChange={(e) =>
                        setForm({
                          ...form,
                          canManageProducts: e.target.checked,
                        })
                      }
                    />
                    อนุญาตให้เพิ่มสินค้าเข้าคลัง (ปกติเฉพาะผู้ดูแล/ผู้จัดการ)
                  </span>
                </label>
              )}
              {currentUser.role === "admin" && form.role !== "viewer" && (
                <label className="field checkbox-field span-2">
                  <span>สิทธิ์ข้ามการอนุมัติรายใบ</span>
                  <span className="checkbox-row">
                    <input
                      type="checkbox"
                      checked={form.canBypassQuotationApproval}
                      onChange={(event) =>
                        setForm({
                          ...form,
                          canBypassQuotationApproval: event.target.checked,
                        })
                      }
                    />
                    อนุญาตให้ผู้ใช้นี้เลือก “ผู้จัดทำตัดสินใจเอง” ในใบเสนอราคา
                  </span>
                  <small>เฉพาะ Admin เท่านั้นที่เปิดหรือปิดสิทธิ์นี้ได้</small>
                </label>
              )}
              {currentUser.role === "admin" && (
                <div className="menu-permission-panel span-2">
                  <div className="menu-permission-head">
                    <div>
                      <strong>สิทธิ์เมนูด้านข้าง</strong>
                      <span>
                        เลือกฟังก์ชันที่ผู้ใช้นี้มองเห็นและเรียกใช้งานได้
                      </span>
                    </div>
                    <small>
                      {form.role === "admin"
                        ? "Admin ใช้ได้ทุกเมนูเสมอ"
                        : `${form.allowedPages.length}/${rolePages[form.role].length} เมนู`}
                    </small>
                  </div>
                  {form.role === "admin" ? (
                    <div className="menu-permission-admin-note">
                      <ShieldCheck size={17} />
                      บัญชี Admin มีสิทธิ์ครบทุกเมนูเพื่อป้องกันระบบไม่มีผู้ดูแล
                    </div>
                  ) : (
                    <div className="menu-permission-grid">
                      {allNavItems
                        .filter((item) => rolePages[form.role].includes(item.id))
                        .map(({ id, label, icon: Icon }) => (
                          <label key={id} className="menu-permission-item">
                            <input
                              type="checkbox"
                              checked={form.allowedPages.includes(id)}
                              disabled={id === "dashboard"}
                              onChange={(event) => {
                                const selected = new Set(form.allowedPages);
                                if (event.target.checked) selected.add(id);
                                else selected.delete(id);
                                setForm({
                                  ...form,
                                  allowedPages: rolePages[form.role].filter((pageId) =>
                                    selected.has(pageId),
                                  ),
                                });
                              }}
                            />
                            <Icon size={17} />
                            <span>{label}</span>
                            {id === "dashboard" && <small>จำเป็น</small>}
                          </label>
                        ))}
                    </div>
                  )}
                  <p>
                    เมนูขั้นสูงที่ไม่อยู่ในบทบาทนี้ต้องเปลี่ยนบทบาทก่อน
                    การปิดเมนูมีผลทั้งหน้าจอและ API
                  </p>
                </div>
              )}
              {editingUser?.id === currentUser.id ? (
                <div className="password-inline-note own-password-note span-2">
                  <KeyRound size={16} />
                  <div>
                    <strong>รหัสผ่านของบัญชีปัจจุบัน</strong>
                    <span>
                      แยกจากการแก้ไขข้อมูล เพื่อป้องกัน browser
                      เติมรหัสผ่านอัตโนมัติ
                    </span>
                  </div>
                  <button
                    type="button"
                    className="secondary-button compact"
                    onClick={() => {
                      setFormOpen(false);
                      onChangeOwnPassword();
                    }}
                  >
                    เปลี่ยนรหัสผ่านของฉัน
                  </button>
                </div>
              ) : (
                <>
                  <label className="field">
                    <span>
                      {editingUser
                        ? "รีเซ็ตรหัสผ่าน (เว้นว่างหากไม่เปลี่ยน)"
                        : "รหัสผ่านเริ่มต้น *"}
                    </span>
                    <PasswordInput
                      value={form.password}
                      onChange={(value) =>
                        setForm({ ...form, password: value })
                      }
                      autoComplete="new-password"
                    />
                  </label>
                  <label className="field">
                    <span>ยืนยันรหัสผ่าน</span>
                    <PasswordInput
                      value={form.confirmPassword}
                      onChange={(value) =>
                        setForm({ ...form, confirmPassword: value })
                      }
                      autoComplete="new-password"
                    />
                  </label>
                  <div className="password-inline-note span-2">
                    <KeyRound size={16} />
                    อย่างน้อย 6 ตัวอักษร ไม่บังคับรูปแบบ
                    รหัสที่ตั้งจะใช้เข้าสู่ระบบได้ทันที
                  </div>
                </>
              )}
            </div>
            <div className="modal-actions">
              <button
                type="button"
                className="secondary-button"
                onClick={() => setFormOpen(false)}
              >
                ยกเลิก
              </button>
              <button className="primary-button" disabled={loading}>
                {loading ? (
                  <RefreshCw className="spin-icon" size={17} />
                ) : (
                  <Save size={17} />
                )}
                {editingUser ? "บันทึกการแก้ไข" : "บันทึกผู้ใช้"}
              </button>
            </div>
          </form>
        </div>
      )}
      {loginHistory && (
        <div className="modal-backdrop">
          <div className="timeline-modal">
            <div className="modal-head">
              <div>
                <h2>ประวัติเข้าใช้งาน</h2>
                <p>
                  {loginHistory.user.displayName} · @{loginHistory.user.username}
                </p>
              </div>
              <button
                type="button"
                className="icon-button"
                onClick={() => setLoginHistory(null)}
              >
                <X />
              </button>
            </div>
            <div className="timeline-body">
              {!loginHistory.events ? (
                <div className="history-loading">
                  <RefreshCw className="spin-icon" />
                  กำลังโหลด...
                </div>
              ) : !loginHistory.events.length ? (
                <div className="empty-state compact">
                  <p>ยังไม่มีประวัติการเข้าใช้งาน</p>
                </div>
              ) : (
                <div className="login-history-list">
                  {loginHistory.events.map((event) => (
                    <div className="login-history-row" key={event.id}>
                      <span
                        className={`login-event ${event.action === "login_success" ? "success" : event.action === "login_failed" ? "danger" : "neutral"}`}
                      >
                        {auditActionLabels[event.action] || event.action}
                      </span>
                      <div className="lh-meta">
                        <strong>
                          {new Date(event.createdAt).toLocaleString("th-TH", {
                            dateStyle: "short",
                            timeStyle: "medium",
                          })}
                        </strong>
                        <small>
                          {event.ipAddress || "-"} · {shortAgent(event.userAgent)}
                        </small>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

function ApprovalCenter({
  currentUser,
  backendOnline,
  onQuotesChanged,
  notify,
}) {
  const [items, setItems] = useState([]);
  const [settings, setSettings] = useState(null);
  const [loading, setLoading] = useState(false);
  const [decisionTarget, setDecisionTarget] = useState(null);
  const [decision, setDecision] = useState("approved");
  const [note, setNote] = useState("");
  const [previewDocument, setPreviewDocument] = useState(null);
  const load = async () => {
    if (!backendOnline) return;
    setLoading(true);
    try {
      const [inbox, policy] = await Promise.all([
        api.approvals(),
        api.approvalSettings(),
      ]);
      setItems(inbox.data);
      setSettings(policy.data);
    } catch (error) {
      notify(error.message);
    } finally {
      setLoading(false);
    }
  };
  useEffect(() => {
    load();
  }, [backendOnline]);
  const openDecision = (item, value) => {
    setDecisionTarget(item);
    setDecision(value);
    setNote("");
  };
  const openPreview = async (item) => {
    setLoading(true);
    try {
      const { data } = await api.quotation(item.id);
      setPreviewDocument(quotationDetailToPreview(data, item.id));
      api.logQuotationEvent(item.id, "view_document").catch(() => {});
    } catch (error) {
      notify(error.message || "ไม่สามารถเปิดเอกสารได้");
    } finally {
      setLoading(false);
    }
  };
  const submitDecision = async (event) => {
    event.preventDefault();
    if (!decisionTarget) return;
    setLoading(true);
    try {
      await api.decideQuotation(decisionTarget.id, decision, note);
      notify(
        decision === "approved"
          ? "อนุมัติเอกสารเรียบร้อยแล้ว"
          : "ส่งเอกสารกลับพร้อมเหตุผลแล้ว",
      );
      setDecisionTarget(null);
      await load();
      onQuotesChanged();
    } catch (error) {
      notify(error.message);
    } finally {
      setLoading(false);
    }
  };
  const saveSettings = async () => {
    setLoading(true);
    try {
      const response = await api.updateApprovalSettings(settings);
      setSettings(response.data);
      notify("บันทึกนโยบายอนุมัติแล้ว");
    } catch (error) {
      notify(error.message);
      await load();
    } finally {
      setLoading(false);
    }
  };
  const actionable = items.filter((item) => item.canAct).length;
  return (
    <div className="approval-page page-stack">
      <section className="approval-hero">
        <div>
          <span className="eyebrow">
            <ShieldCheck size={15} />
            DOCUMENT APPROVAL CONTROL
          </span>
          <h2>
            อนุมัติอย่างมีขอบเขต
            <br />
            <span>ตรวจสอบได้ทุกการตัดสินใจ</span>
          </h2>
          <p>
            ระบบตรวจผู้สร้างเอกสาร สิทธิ์ผู้อนุมัติ
            และวงเงินจากยอดสุทธิก่อนยอมรับการตัดสินใจทุกครั้ง
          </p>
        </div>
        <div className="approval-authority">
          <span>สิทธิ์ของคุณ</span>
          <strong>
            {currentUser.canApproveQuotations
              ? currentUser.approvalLimit == null
                ? "ไม่จำกัดวงเงิน"
                : `฿${money(currentUser.approvalLimit)}`
              : "ไม่มีสิทธิ์อนุมัติ"}
          </strong>
          <small>
            {settings?.allowSelfApproval
              ? "อนุมัติเอกสารตนเองได้"
              : "แยกผู้จัดทำและผู้อนุมัติ"}
          </small>
        </div>
      </section>
      <section className="approval-kpis">
        <div>
          <Clock3 />
          <span>
            <strong>{items.length}</strong>เอกสารรออนุมัติ
          </span>
        </div>
        <div>
          <FileCheck2 />
          <span>
            <strong>{actionable}</strong>รายการที่คุณดำเนินการได้
          </span>
        </div>
        <div>
          <CircleDollarSign />
          <span>
            <strong>
              {settings?.enabled
                ? `฿${money(settings.approvalRequiredFrom || 0)}+`
                : "OFF"}
            </strong>
            วงเงินเริ่มขออนุมัติ
          </span>
        </div>
      </section>
      {currentUser.role === "admin" && settings && (
        <section className="panel approval-policy">
          <div className="panel-head">
            <div>
              <h3>นโยบายการอนุมัติ</h3>
              <p>
                กำหนดยอดเริ่มต้นที่ต้องขออนุมัติ
                และวงเงินสูงสุดรายบุคคลจากเมนูผู้ใช้งาน
              </p>
            </div>
            <button
              className="primary-button compact"
              onClick={saveSettings}
              disabled={loading}
            >
              <Save size={16} />
              บันทึกนโยบาย
            </button>
          </div>
          <div className="approval-threshold">
            <div className="approval-threshold-icon">
              <CircleDollarSign size={22} />
            </div>
            <label className="field">
              <span>ยอดสุทธิตั้งแต่เท่าใดจึงต้องขออนุมัติ</span>
              <div className="money-input">
                <span>฿</span>
                <input
                  type="number"
                  min="0"
                  step="0.01"
                  disabled={!settings.enabled}
                  value={settings.approvalRequiredFrom}
                  onChange={(e) =>
                    setSettings({
                      ...settings,
                      approvalRequiredFrom: Number(e.target.value),
                    })
                  }
                />
              </div>
              <small>
                ยอดต่ำกว่านี้จะได้รับอนุมัติอัตโนมัติเมื่อส่งเอกสาร · ใส่ 0
                หากต้องการให้ทุกยอดขออนุมัติ
              </small>
            </label>
          </div>
          <div className="approval-policy-options">
            <label>
              <input
                type="checkbox"
                checked={settings.enabled}
                onChange={(e) =>
                  setSettings({ ...settings, enabled: e.target.checked })
                }
              />
              <span>
                <strong>เปิดใช้ระบบอนุมัติ</strong>
                <small>เอกสารถึงวงเงินที่กำหนดต้องผ่านผู้อนุมัติ</small>
              </span>
            </label>
            <label>
              <input
                type="checkbox"
                checked={settings.allowSelfApproval}
                onChange={(e) =>
                  setSettings({
                    ...settings,
                    allowSelfApproval: e.target.checked,
                  })
                }
              />
              <span>
                <strong>อนุญาตให้อนุมัติเอกสารตนเอง</strong>
                <small>ควรปิดเพื่อใช้หลัก maker-checker</small>
              </span>
            </label>
            <label>
              <input
                type="checkbox"
                checked={settings.requireRejectionNote}
                onChange={(e) =>
                  setSettings({
                    ...settings,
                    requireRejectionNote: e.target.checked,
                  })
                }
              />
              <span>
                <strong>บังคับเหตุผลเมื่อไม่อนุมัติ</strong>
                <small>เก็บเหตุผลในประวัติเอกสาร</small>
              </span>
            </label>
          </div>
        </section>
      )}
      <section className="panel approval-inbox">
        <div className="panel-head">
          <div>
            <h3>กล่องงานรออนุมัติ</h3>
            <p>เรียงตามเวลาที่ส่งเข้ากระบวนการก่อน–หลัง</p>
          </div>
          <button
            className="secondary-button compact"
            onClick={load}
            disabled={loading}
          >
            <RefreshCw className={loading ? "spin-icon" : ""} size={16} />
            รีเฟรช
          </button>
        </div>
        <div className="approval-list">
          {items.map((item) => (
            <article key={item.id} className={!item.canAct ? "blocked" : ""}>
              <div className="approval-doc-icon">
                <FileText size={21} />
              </div>
              <div className="approval-doc">
                <strong>{item.number}</strong>
                <span>{item.customer}</span>
                <small>
                  {item.salesPersonName} · ส่งเมื่อ {thaiDate(item.submittedAt)}
                </small>
              </div>
              <div className="approval-amount">
                <span>ยอดสุทธิ</span>
                <strong>฿{money(item.total)}</strong>
              </div>
              <div className="approval-actions">
                <button
                  className="secondary-button compact"
                  onClick={() => openPreview(item)}
                  disabled={loading}
                >
                  <Eye size={16} />
                  ตรวจเอกสาร
                </button>
                {item.canAct ? (
                  <>
                    <button
                      className="secondary-button compact reject"
                      onClick={() => openDecision(item, "rejected")}
                    >
                      ไม่อนุมัติ
                    </button>
                    <button
                      className="primary-button compact"
                      onClick={() => openDecision(item, "approved")}
                    >
                      <Check size={16} />
                      อนุมัติ
                    </button>
                  </>
                ) : (
                  <span className="approval-blocked">
                    <LockKeyhole size={14} />
                    {item.blockedReason}
                  </span>
                )}
              </div>
            </article>
          ))}
        </div>
        {!items.length && (
          <div className="empty-state">
            <div className="empty-icon">
              <CheckCircle2 size={28} />
            </div>
            <h3>ไม่มีเอกสารค้างอนุมัติ</h3>
            <p>รายการใหม่จะแสดงเมื่อผู้จัดทำส่งเอกสารเข้ากระบวนการ</p>
          </div>
        )}
      </section>
      {decisionTarget && (
        <div className="modal-backdrop">
          <form className="customer-status-modal" onSubmit={submitDecision}>
            <div className="modal-head">
              <div>
                <h2>
                  {decision === "approved"
                    ? "ยืนยันการอนุมัติ"
                    : "ไม่อนุมัติเอกสาร"}
                </h2>
                <p>
                  {decisionTarget.number} · ฿{money(decisionTarget.total)}
                </p>
              </div>
              <button
                type="button"
                className="icon-button"
                onClick={() => setDecisionTarget(null)}
              >
                <X />
              </button>
            </div>
            <div className="customer-status-body">
              <div
                className={
                  decision === "approved" ? "safe-note" : "archive-warning"
                }
              >
                <ShieldCheck size={18} />
                <div>
                  <strong>
                    {decision === "approved"
                      ? "ตรวจวงเงินผ่านแล้ว"
                      : "เอกสารจะถูกส่งกลับ"}
                  </strong>
                  <p>
                    {decision === "approved"
                      ? "การอนุมัตินี้จะถูกบันทึกพร้อมวงเงินของคุณ ณ เวลาตัดสินใจ"
                      : "ผู้จัดทำจะเห็นเหตุผลใน Timeline ก่อนส่งเข้ากระบวนการอีกครั้ง"}
                  </p>
                </div>
              </div>
              <label className="field">
                <span>
                  {decision === "rejected" && settings?.requireRejectionNote
                    ? "เหตุผล *"
                    : "หมายเหตุ"}
                </span>
                <textarea
                  rows="4"
                  required={
                    decision === "rejected" && settings?.requireRejectionNote
                  }
                  maxLength="2000"
                  value={note}
                  onChange={(e) => setNote(e.target.value)}
                />
              </label>
            </div>
            <div className="modal-actions">
              <button
                type="button"
                className="secondary-button"
                onClick={() => setDecisionTarget(null)}
              >
                ยกเลิก
              </button>
              <button
                className={
                  decision === "approved" ? "primary-button" : "danger-button"
                }
                disabled={loading}
              >
                {decision === "approved" ? (
                  <Check size={17} />
                ) : (
                  <X size={17} />
                )}
                {decision === "approved" ? "ยืนยันอนุมัติ" : "ยืนยันไม่อนุมัติ"}
              </button>
            </div>
          </form>
        </div>
      )}
      {previewDocument && (
        <QuotePreview
          {...previewDocument}
          onClose={() => setPreviewDocument(null)}
          notify={notify}
          onExport={(event) =>
            api
              .logQuotationEvent(previewDocument.quoteId, event)
              .catch((error) => notify(error.message))
          }
        />
      )}
    </div>
  );
}

function QuotationHistory({
  quotes: _quotes,
  focusedQuoteId,
  onFocusedQuoteHandled,
  currentUser,
  canManageQuotes = true,
  backendOnline,
  onEditDraft,
  onCreateRevision,
  onCreateInvoice,
  canCreateInvoice = false,
  onQuoteUpdated,
  notify,
}) {
  const PAGE_SIZE = 25;
  const [search, setSearch] = useState("");
  const [status, setStatus] = useState("all");
  const [dateFrom, setDateFrom] = useState("");
  const [dateTo, setDateTo] = useState("");
  const [rows, setRows] = useState([]);
  const [total, setTotal] = useState(0);
  const [detail, setDetail] = useState(null);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [previewDocument, setPreviewDocument] = useState(null);
  const buildParams = (offset) => {
    const params = { limit: PAGE_SIZE, offset };
    if (search.trim()) params.search = search.trim();
    if (status !== "all") params.status = status;
    if (dateFrom) params.dateFrom = dateFrom;
    if (dateTo) params.dateTo = dateTo;
    return params;
  };
  // Debouncing only cancels the timer, not a request already in flight, so tag every
  // request and ignore any answer a newer one has already superseded. Without this a
  // slow reply for an old search term (or a "load more" page from the previous
  // filter) lands on top of the current results.
  const requestSeq = useRef(0);
  const load = async () => {
    if (!backendOnline) return;
    const seq = ++requestSeq.current;
    setLoading(true);
    try {
      const response = await api.quotations(buildParams(0));
      if (seq !== requestSeq.current) return;
      setRows(response.data);
      setTotal(response.total ?? response.data.length);
    } catch (error) {
      if (seq === requestSeq.current)
        notify(error.message || "ไม่สามารถโหลดใบเสนอราคาได้");
    } finally {
      if (seq === requestSeq.current) setLoading(false);
    }
  };
  const loadMore = async () => {
    const seq = ++requestSeq.current;
    setLoadingMore(true);
    try {
      const response = await api.quotations(buildParams(rows.length));
      if (seq !== requestSeq.current) return;
      setRows((current) => [...current, ...response.data]);
      setTotal(response.total ?? rows.length + response.data.length);
    } catch (error) {
      if (seq === requestSeq.current) notify(error.message);
    } finally {
      if (seq === requestSeq.current) setLoadingMore(false);
    }
  };
  useEffect(() => {
    const timer = window.setTimeout(load, 250);
    return () => window.clearTimeout(timer);
  }, [search, status, dateFrom, dateTo, backendOnline]);
  const applyLocalUpdate = (updated) => {
    setRows((current) =>
      current.map((row) => (row.id === updated.id ? { ...row, ...updated } : row)),
    );
    onQuoteUpdated(updated);
  };
  const openHistory = async (quote) => {
    if (!backendOnline || !quote.id)
      return notify("ประวัติแบบ timeline ต้องเปิดใช้งานฐานข้อมูลกลาง");
    setLoading(true);
    try {
      const response = await api.quotationHistory(quote.id);
      setDetail(response.data);
    } catch (error) {
      notify(error.message);
    } finally {
      setLoading(false);
    }
  };
  useEffect(() => {
    if (!focusedQuoteId) return;
    onFocusedQuoteHandled?.();
    // Fetch by id directly so quotes older than the recent list (e.g. opened from a
    // customer's history) still open instead of reporting "not found".
    openHistory({ id: focusedQuoteId });
  }, [focusedQuoteId]);
  const submitApproval = async (quote) => {
    if (!canManageQuotes) return notify("บัญชีนี้ไม่มีสิทธิ์จัดการใบเสนอราคา");
    setLoading(true);
    try {
      const response = await api.submitQuotation(quote.id, {
        skipApproval: Boolean(
          currentUser.canBypassQuotationApproval && quote.skipApproval,
        ),
      });
      applyLocalUpdate(response.data);
      notify(
        response.data.status === "approved"
          ? "อนุมัติอัตโนมัติแล้ว"
          : "ส่งเอกสารเพื่ออนุมัติแล้ว",
      );
    } catch (error) {
      notify(error.message);
    } finally {
      setLoading(false);
    }
  };
  const reviseQuote = async (quote) => {
    if (!canManageQuotes) return notify("บัญชีนี้ไม่มีสิทธิ์จัดการใบเสนอราคา");
    setLoading(true);
    try {
      await onCreateRevision(quote);
    } catch (error) {
      notify(error.message || "ไม่สามารถสร้าง Revision ได้");
    } finally {
      setLoading(false);
    }
  };
  const editQuote = async (quote) => {
    if (!canManageQuotes) return notify("บัญชีนี้ไม่มีสิทธิ์จัดการใบเสนอราคา");
    setLoading(true);
    try {
      await onEditDraft(quote);
    } finally {
      setLoading(false);
    }
  };
  const transitionQuote = async (quote, nextStatus) => {
    if (!canManageQuotes) return notify("บัญชีนี้ไม่มีสิทธิ์จัดการใบเสนอราคา");
    setLoading(true);
    try {
      const note =
        nextStatus === "sent"
          ? "ยืนยันว่าส่งใบเสนอราคาให้ลูกค้าแล้ว"
          : "นำเอกสารกลับมาแก้ไขตามผลการพิจารณา";
      const response = await api.updateQuotationStatus(
        quote.id,
        nextStatus,
        note,
      );
      applyLocalUpdate(response.data);
      notify(
        nextStatus === "sent"
          ? "บันทึกว่าส่งใบเสนอราคาให้ลูกค้าแล้ว"
          : "นำใบเสนอราคากลับเป็นฉบับร่างแล้ว",
      );
    } catch (error) {
      notify(error.message);
    } finally {
      setLoading(false);
    }
  };
  const openApprovedDocument = async (quote) => {
    setLoading(true);
    try {
      const { data } = await api.quotation(quote.id);
      await api.logQuotationEvent(quote.id, "view_document");
      setPreviewDocument(quotationDetailToPreview(data, quote.id));
    } catch (error) {
      notify(error.message || "ไม่สามารถเปิดเอกสารที่อนุมัติแล้วได้");
    } finally {
      setLoading(false);
    }
  };
  return (
    <div className="history-page page-stack">
      <section className="history-summary">
        <div>
          <span className="eyebrow dark">
            <History size={15} />
            AUDITABLE HISTORY
          </span>
          <h2>ติดตามใบเสนอราคาทุกฉบับ</h2>
          <p>ดูสถานะ ผู้ดำเนินการ และประวัติการอนุมัติจากข้อมูลกลาง</p>
        </div>
        <div className="history-kpis">
          <div>
            <strong>{total.toLocaleString("th-TH")}</strong>
            <span>ตรงกับตัวกรอง</span>
          </div>
          <div>
            <strong>{rows.length.toLocaleString("th-TH")}</strong>
            <span>แสดงอยู่</span>
          </div>
        </div>
      </section>
      <section className="panel history-panel">
        <div className="history-filters">
          <SearchInput
            value={search}
            onChange={setSearch}
            placeholder="ค้นหาเลขที่เอกสารหรือลูกค้า..."
          />
          <label className="select-wrap">
            <Filter size={17} />
            <select value={status} onChange={(e) => setStatus(e.target.value)}>
              {[["all", "ทั้งหมด"], ...Object.entries(statusThai)].map(
                ([value, label]) => (
                  <option key={value} value={value}>
                    {label}
                  </option>
                ),
              )}
            </select>
            <ChevronDown size={15} />
          </label>
          <input
            type="date"
            title="ตั้งแต่วันที่"
            value={dateFrom}
            onChange={(e) => setDateFrom(e.target.value)}
          />
          <input
            type="date"
            title="ถึงวันที่"
            value={dateTo}
            onChange={(e) => setDateTo(e.target.value)}
          />
          {(search || status !== "all" || dateFrom || dateTo) && (
            <button
              type="button"
              className="text-button"
              onClick={() => {
                setSearch("");
                setStatus("all");
                setDateFrom("");
                setDateTo("");
              }}
            >
              ล้างตัวกรอง
            </button>
          )}
        </div>
        <div className="history-table-wrap">
          <table className="history-table">
            <thead>
              <tr>
                <th>เลขที่เอกสาร</th>
                <th>บริษัทผู้ออก</th>
                <th>ลูกค้า</th>
                <th>วันที่</th>
                <th>มูลค่าสุทธิ</th>
                <th>สถานะ / ผลอนุมัติ</th>
                {SAP_UI_ENABLED && <th>SAP B1</th>}
                <th>แก้ไขล่าสุด</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {rows.map((quote) => (
                <tr key={quote.id || quote.number}>
                  <td>
                    <strong>{quoteNumberLabel(quote)}</strong>
                  </td>
                  <td>{quote.issuerCompanyName || "-"}</td>
                  <td>{quote.customer}</td>
                  <td>{thaiDate(quote.date)}</td>
                  <td>
                    <strong>฿{money(quote.total)}</strong>
                  </td>
                  <td>
                    <div className="document-status-detail">
                      <span className={`status status-${quote.status}`}>
                        {statusThai[quote.status] || quote.status}
                      </span>
                      {quote.latestApprovalDecision && (
                        <div
                          className={`approval-decision-summary ${quote.latestApprovalDecision}`}
                        >
                          <strong>
                            {quote.latestApprovalDecision === "approved"
                              ? "อนุมัติโดย"
                              : "ไม่อนุมัติโดย"}{" "}
                            {quote.latestApprovalBy}
                          </strong>
                          <span>
                            {new Date(quote.latestApprovalAt).toLocaleString(
                              "th-TH",
                              { dateStyle: "short", timeStyle: "short" },
                            )}
                          </span>
                          <small>
                            เหตุผล:{" "}
                            {quote.latestApprovalNote ||
                              (quote.latestApprovalDecision === "approved"
                                ? "อนุมัติเอกสาร"
                                : "ไม่ได้ระบุ")}
                          </small>
                        </div>
                      )}
                      {quote.skipApproval && (
                        <small className="approval-bypass-badge">
                          ผู้จัดทำตัดสินใจเอง
                        </small>
                      )}
                    </div>
                  </td>
                  {SAP_UI_ENABLED && (
                    <td>
                      <span
                        className={`sync-pill ${quote.sapSyncStatus === "synced" ? "synced" : ""}`}
                      >
                        {quote.sapSyncStatus === "synced"
                          ? `Doc ${quote.sapDocNum}`
                          : quote.sapSyncStatus === "failed"
                            ? "ผิดพลาด"
                            : "ยังไม่ส่ง"}
                      </span>
                    </td>
                  )}
                  <td>{quote.updatedAt ? thaiDate(quote.updatedAt) : "-"}</td>
                  <td>
                    <div className="history-actions">
                      {canManageQuotes &&
                        quote.status === "draft" &&
                        quote.id &&
                        (currentUser.role !== "sales" ||
                          quote.createdBy === currentUser.id) && (
                          <button
                            className="icon-text primary-action"
                            onClick={() => editQuote(quote)}
                            disabled={loading}
                          >
                            <Edit3 size={16} />
                            เปิดแก้ไข
                          </button>
                        )}
                      {canManageQuotes && quote.status === "draft" && quote.id && (
                        <button
                          className="icon-text"
                          onClick={() => submitApproval(quote)}
                          disabled={loading}
                        >
                          <Send size={16} />
                          {currentUser.canBypassQuotationApproval && quote.skipApproval
                            ? "ยืนยันโดยผู้จัดทำ"
                            : "ส่งอนุมัติ"}
                        </button>
                      )}
                      {canManageQuotes && quote.status === "rejected" && quote.id && (
                        <button
                          className="icon-text"
                          onClick={() => reviseQuote(quote)}
                          disabled={loading}
                        >
                          <Edit3 size={16} />
                          สร้าง Revision เพื่อแก้ไข
                        </button>
                      )}
                      {["approved", "sent"].includes(quote.status) &&
                        quote.id && (
                          <button
                            className="icon-text primary-action"
                            onClick={() => openApprovedDocument(quote)}
                            disabled={loading}
                          >
                            <FileDown size={16} />
                            ดาวน์โหลด / แชร์ PDF
                          </button>
                        )}
                      {canManageQuotes && quote.status === "approved" && quote.id && (
                        <button
                          className="icon-text"
                          onClick={() => transitionQuote(quote, "sent")}
                          disabled={loading}
                        >
                          <CheckCircle2 size={16} />
                          ยืนยันว่าส่งแล้ว
                        </button>
                      )}
                      {canCreateInvoice &&
                        ["approved", "sent"].includes(quote.status) &&
                        quote.id && (
                          <button
                            className="icon-text"
                            onClick={() => onCreateInvoice(quote)}
                            disabled={loading}
                          >
                            <ReceiptText size={16} />
                            สร้างใบแจ้งหนี้
                          </button>
                        )}
                      {["approved", "sent"].includes(quote.status) && quote.id && (
                        <button
                          className="icon-text"
                          onClick={async () => {
                            try {
                              const { data } = await api.shareQuotation(quote.id);
                              await navigator.clipboard?.writeText(data.url).catch(() => {});
                              notify(`คัดลอกลิงก์ให้ลูกค้าแล้ว: ${data.url}`);
                            } catch (error) {
                              notify(error.message);
                            }
                          }}
                          disabled={loading}
                        >
                          <Share2 size={16} />
                          แชร์ลิงก์ให้ลูกค้า
                        </button>
                      )}
                      <button
                        className="icon-text"
                        onClick={() => openHistory(quote)}
                        disabled={loading}
                      >
                        <History size={16} />
                        Timeline
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {!loading && !rows.length && (
          <div className="empty-state">
            <div className="empty-icon">
              <History size={28} />
            </div>
            <h3>ไม่พบประวัติใบเสนอราคา</h3>
            <p>ลองเปลี่ยนคำค้นหา สถานะ หรือช่วงวันที่</p>
          </div>
        )}
        {rows.length > 0 && (
          <div className="history-pager">
            <span>
              แสดง {rows.length.toLocaleString("th-TH")} จาก{" "}
              {total.toLocaleString("th-TH")} ฉบับ
            </span>
            {rows.length < total && (
              <button
                type="button"
                className="secondary-button"
                onClick={loadMore}
                disabled={loadingMore}
              >
                {loadingMore ? (
                  <RefreshCw className="spin-icon" size={16} />
                ) : (
                  <ChevronDown size={16} />
                )}
                โหลดเพิ่ม (เหลืออีก{" "}
                {(total - rows.length).toLocaleString("th-TH")})
              </button>
            )}
          </div>
        )}
      </section>
      {loading && (
        <div className="toast">
          <RefreshCw className="spin-icon" size={18} />
          กำลังโหลดประวัติ...
        </div>
      )}
      {detail && (
        <div className="modal-backdrop">
          <div className="timeline-modal">
            <div className="modal-head">
              <div>
                <h2>{detail.quotation.number}</h2>
                <p>
                  {detail.quotation.customer} · ฿{money(detail.quotation.total)}
                </p>
              </div>
              <button className="icon-button" onClick={() => setDetail(null)}>
                <X />
              </button>
            </div>
            <div className="timeline-body">
              <div className="timeline-head">
                <div>
                  <span>บริษัทผู้ออกเอกสาร</span>
                  <strong>{detail.quotation.issuerCompanyName || "-"}</strong>
                </div>
                <div>
                  <span>สถานะปัจจุบัน</span>
                  <strong>
                    {statusThai[detail.quotation.status] ||
                      detail.quotation.status}
                  </strong>
                </div>
                <div>
                  <span>วิธีอนุมัติ</span>
                  <strong>
                    {detail.quotation.skipApproval
                      ? "ผู้จัดทำตัดสินใจเอง"
                      : "ตามนโยบายบริษัท"}
                  </strong>
                </div>
                {SAP_UI_ENABLED && (
                  <div>
                    <span>SAP Business One</span>
                    <strong>
                      {detail.quotation.sapDocNum
                        ? `Doc ${detail.quotation.sapDocNum}`
                        : "ยังไม่เชื่อม"}
                    </strong>
                  </div>
                )}
              </div>
              <h3 className="audit-section-title">ประวัติสถานะ</h3>
              <div className="timeline-list">
                {detail.timeline.map((event, index) => (
                  <div className="timeline-event" key={event.id}>
                    <span className={index === 0 ? "current" : ""}>
                      <Check size={15} />
                    </span>
                    <div>
                      <strong>
                        {statusThai[event.toStatus] || event.toStatus}
                      </strong>
                      <p>{event.note || "เปลี่ยนสถานะเอกสาร"}</p>
                      <small>
                        {event.changedBy} · {thaiDate(event.changedAt)}
                      </small>
                    </div>
                  </div>
                ))}
              </div>
              <h3 className="audit-section-title">Audit log ทุกการดำเนินการ</h3>
              <div className="audit-event-list">
                {detail.audit.map((event, index) => (
                  <div
                    className="audit-event"
                    key={`${event.action}-${event.created_at}-${index}`}
                  >
                    <History size={15} />
                    <div>
                      <strong>
                        {{
                          create: "สร้างเอกสาร",
                          create_revision: "สร้าง Revision",
                          update_revision: "แก้ไข Revision",
                          submit_for_approval: "ส่งขออนุมัติ",
                          self_approve_quotation: "ผู้จัดทำยืนยันเอกสารเอง",
                          approve: "อนุมัติเอกสาร",
                          reject: "ไม่อนุมัติเอกสาร",
                          change_status: "เปลี่ยนสถานะ",
                          view_document: "เปิดดูเอกสาร",
                          download_excel: "ดาวน์โหลด Excel",
                          print_or_save_pdf: "ดาวน์โหลด / แชร์ PDF",
                        }[event.action] || event.action}
                      </strong>
                      <span>
                        {event.changed_by || "ระบบ"} ·{" "}
                        {new Date(event.created_at).toLocaleString("th-TH", {
                          dateStyle: "short",
                          timeStyle: "short",
                        })}
                      </span>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          </div>
        </div>
      )}
      {previewDocument && (
        <QuotePreview
          {...previewDocument}
          onClose={() => setPreviewDocument(null)}
          notify={notify}
          onExport={(event) =>
            api
              .logQuotationEvent(previewDocument.quoteId, event)
              .catch((error) => notify(error.message))
          }
        />
      )}
    </div>
  );
}

const auditActionLabels = {
  create: "สร้างข้อมูล", update: "แก้ไขข้อมูล", delete: "ลบผู้ใช้", archive: "พักการใช้งาน", restore: "เปิดใช้งานกลับ",
  reset_password: "รีเซ็ตรหัสผ่าน", submit_for_approval: "ส่งขออนุมัติ", self_approve_quotation: "ผู้จัดทำยืนยันเอกสารเอง", approve: "อนุมัติเอกสาร", reject: "ไม่อนุมัติเอกสาร",
  change_status: "เปลี่ยนสถานะ", create_revision: "สร้าง Revision", update_revision: "แก้ไข Revision", view_document: "เปิดดูเอกสาร",
  download_excel: "ดาวน์โหลด Excel", print_or_save_pdf: "ดาวน์โหลด / แชร์ PDF", export_audit_logs: "Export Audit Log",
  login_success: "เข้าสู่ระบบสำเร็จ", login_failed: "เข้าสู่ระบบไม่สำเร็จ", logout: "ออกจากระบบ", change_password: "เปลี่ยนรหัสผ่าน",
};
const auditEntityLabels = { authentication: "การเข้าสู่ระบบ", quotation: "ใบเสนอราคา", customer: "ลูกค้า", product: "สินค้า", shipping_rate: "ค่าขนส่ง", user: "ผู้ใช้", company: "บริษัท", issuer_company: "บริษัทผู้ออก", approval_settings: "ตั้งค่าอนุมัติ", audit_log: "Audit Log" };

function AuditLogCenter({ notify }) {
  const [filters, setFilters] = useState({ search: "", action: "", entityType: "", dateFrom: "", dateTo: "" });
  const [result, setResult] = useState({ data: [], total: 0, facets: { actions: [], entityTypes: [] } });
  const [loading, setLoading] = useState(true);
  const [selected, setSelected] = useState(null);

  // Debouncing cancels the timer but not a request already in flight, so tag each
  // one and ignore a reply the current filters have already moved past.
  const requestSeq = useRef(0);
  const load = async (limit = 200) => {
    const seq = ++requestSeq.current;
    setLoading(true);
    try { const response = await api.auditLogs({ ...filters, limit, offset: 0 }); if (seq === requestSeq.current) setResult(response); return response; }
    catch (error) { if (seq === requestSeq.current) notify(error.message || "ไม่สามารถโหลด Audit Log ได้"); }
    finally { if (seq === requestSeq.current) setLoading(false); }
  };
  useEffect(() => { const timer = window.setTimeout(() => load(), 250); return () => window.clearTimeout(timer); }, [filters.search, filters.action, filters.entityType, filters.dateFrom, filters.dateTo]);

  const exportLogs = async () => {
    try {
      const exported = await api.auditLogs({ ...filters, limit: 1000, offset: 0 });
      await saveWorkbook(`audit-log-${dateInput()}.xlsx`, "Audit Log", [
        { header: "วันเวลา", key: "createdAt", width: 24 }, { header: "ผู้ดำเนินการ", key: "user", width: 26 },
        { header: "เหตุการณ์", key: "action", width: 25 }, { header: "ประเภทข้อมูล", key: "entityType", width: 20 },
        { header: "Entity ID", key: "entityId", width: 38 }, { header: "IP Address", key: "ipAddress", width: 18 },
        { header: "ข้อมูลก่อนเปลี่ยน", key: "before", width: 60 }, { header: "ข้อมูลหลังเปลี่ยน", key: "after", width: 60 },
      ], exported.data.map(log => ({ createdAt: new Date(log.createdAt).toLocaleString("th-TH"), user: `${log.userName}${log.userUsername ? ` (${log.userUsername})` : ""}`, action: auditActionLabels[log.action] || log.action, entityType: auditEntityLabels[log.entityType] || log.entityType, entityId: log.entityId || "-", ipAddress: log.ipAddress || "-", before: log.before ? JSON.stringify(log.before) : "", after: log.after ? JSON.stringify(log.after) : "" })));
      await api.logAuditExport(exported.data.length);
      notify(`Export Audit Log ${exported.data.length.toLocaleString("th-TH")} รายการแล้ว`);
      load();
    } catch (error) { notify(error.message || "Export Audit Log ไม่สำเร็จ"); }
  };

  return <div className="history-page page-stack audit-center">
    <section className="history-summary"><div><span className="eyebrow dark"><ShieldCheck size={15} />ADMIN AUDIT CENTER</span><h2>ตรวจสอบได้ทุกขั้นตอน</h2><p>ดูผู้ดำเนินการ เวลา และข้อมูลก่อน-หลังการเปลี่ยนแปลง</p></div><div className="history-kpis"><div><strong>{result.total.toLocaleString("th-TH")}</strong><span>รายการที่พบ</span></div><button className="primary-button" onClick={exportLogs} disabled={loading}><FileSpreadsheet size={18} />Export Excel</button></div></section>
    <section className="panel history-panel"><div className="audit-filters"><SearchInput value={filters.search} onChange={search => setFilters(current => ({ ...current, search }))} placeholder="ค้นหาผู้ใช้ เหตุการณ์ หรือ Entity ID..." /><select value={filters.action} onChange={event => setFilters({ ...filters, action: event.target.value })}><option value="">ทุกเหตุการณ์</option>{result.facets.actions.map(action => <option key={action} value={action}>{auditActionLabels[action] || action}</option>)}</select><select value={filters.entityType} onChange={event => setFilters({ ...filters, entityType: event.target.value })}><option value="">ทุกประเภท</option>{result.facets.entityTypes.map(type => <option key={type} value={type}>{auditEntityLabels[type] || type}</option>)}</select><input type="date" title="ตั้งแต่วันที่" value={filters.dateFrom} onChange={event => setFilters({ ...filters, dateFrom: event.target.value })} /><input type="date" title="ถึงวันที่" value={filters.dateTo} onChange={event => setFilters({ ...filters, dateTo: event.target.value })} /></div>
      <div className="history-table-wrap"><table className="history-table audit-table"><thead><tr><th>วันเวลา</th><th>ผู้ดำเนินการ</th><th>เหตุการณ์</th><th>ประเภท</th><th>Entity ID</th><th>IP</th><th /></tr></thead><tbody>{result.data.map(log => <tr key={log.id}><td>{new Date(log.createdAt).toLocaleString("th-TH", { dateStyle: "short", timeStyle: "medium" })}</td><td><strong>{log.userName}</strong><small>{log.userUsername ? `@${log.userUsername}` : "โดยระบบ"}</small></td><td><span className="audit-action-pill">{auditActionLabels[log.action] || log.action}</span></td><td>{auditEntityLabels[log.entityType] || log.entityType}</td><td><code>{log.entityId || "-"}</code></td><td>{log.ipAddress || "-"}</td><td><button className="icon-text" onClick={() => setSelected(log)}><Eye size={16} />รายละเอียด</button></td></tr>)}</tbody></table></div>
      {loading && <div className="history-loading"><RefreshCw className="spin-icon" />กำลังโหลด Audit Log...</div>}{!loading && !result.data.length && <div className="empty-state"><h3>ไม่พบ Audit Log</h3><p>ลองเปลี่ยนตัวกรองหรือช่วงวันที่</p></div>}<div className="audit-result-note">แสดง {result.data.length.toLocaleString("th-TH")} จาก {result.total.toLocaleString("th-TH")} รายการ · Export สูงสุด 1,000 รายการต่อครั้ง</div>
    </section>
    {selected && <div className="modal-backdrop"><div className="timeline-modal audit-detail-modal"><div className="modal-head"><div><h2>{auditActionLabels[selected.action] || selected.action}</h2><p>{selected.userName} · {new Date(selected.createdAt).toLocaleString("th-TH")}</p></div><button className="icon-button" onClick={() => setSelected(null)}><X /></button></div><div className="timeline-body"><div className="audit-metadata"><div><span>ประเภท</span><strong>{auditEntityLabels[selected.entityType] || selected.entityType}</strong></div><div><span>Entity ID</span><strong>{selected.entityId || "-"}</strong></div><div><span>IP Address</span><strong>{selected.ipAddress || "ไม่มีข้อมูล"}</strong></div></div><h3 className="audit-section-title">ข้อมูลก่อนเปลี่ยน</h3><pre className="audit-json">{selected.before ? JSON.stringify(selected.before, null, 2) : "— ไม่มีข้อมูล —"}</pre><h3 className="audit-section-title">ข้อมูลหลังเปลี่ยน</h3><pre className="audit-json">{selected.after ? JSON.stringify(selected.after, null, 2) : "— ไม่มีข้อมูล —"}</pre>{selected.userAgent && <details className="audit-agent"><summary>User agent</summary><p>{selected.userAgent}</p></details>}</div></div></div>}
  </div>;
}

const shortAgent = (ua) => {
  if (!ua) return "-";
  const browser = (ua.match(/(Edg|OPR|Brave|Chrome|Firefox|Safari)/) || [])[1];
  const names = { Edg: "Edge", OPR: "Opera" };
  const os = /Windows/.test(ua)
    ? "Windows"
    : /Android/.test(ua)
      ? "Android"
      : /iPhone|iPad|iOS/.test(ua)
        ? "iOS"
        : /Mac/.test(ua)
          ? "macOS"
          : /Linux/.test(ua)
            ? "Linux"
            : "";
  const label = browser ? names[browser] || browser : "เบราว์เซอร์";
  return `${label}${os ? ` · ${os}` : ""}`;
};

function LoginActivity({ backendOnline, notify }) {
  const [filters, setFilters] = useState({
    search: "",
    action: "",
    dateFrom: "",
    dateTo: "",
  });
  const [result, setResult] = useState({ data: [], total: 0 });
  const [loading, setLoading] = useState(true);
  const load = async () => {
    if (!backendOnline) {
      setLoading(false);
      return;
    }
    setLoading(true);
    try {
      const response = await api.loginActivity({
        dateFrom: filters.dateFrom,
        dateTo: filters.dateTo,
        limit: 500,
      });
      setResult(response);
    } catch (error) {
      notify(error.message || "ไม่สามารถโหลดประวัติเข้าใช้งานได้");
    } finally {
      setLoading(false);
    }
  };
  useEffect(() => {
    const timer = window.setTimeout(load, 250);
    return () => window.clearTimeout(timer);
  }, [filters.dateFrom, filters.dateTo, backendOnline]);
  const rows = result.data.filter(
    (event) =>
      (!filters.action || event.action === filters.action) &&
      (!filters.search ||
        `${event.userName} ${event.username || ""}`
          .toLowerCase()
          .includes(filters.search.toLowerCase())),
  );
  const eventTone = (action) =>
    action === "login_success"
      ? "success"
      : action === "login_failed"
        ? "danger"
        : "neutral";
  return (
    <div className="history-page page-stack">
      <section className="history-summary">
        <div>
          <span className="eyebrow dark">
            <LogIn size={15} />
            LOGIN ACTIVITY
          </span>
          <h2>ประวัติเข้าใช้งาน</h2>
          <p>ติดตามการเข้าสู่ระบบ ออกจากระบบ และการเข้าไม่สำเร็จของผู้ใช้ทุกคน</p>
        </div>
        <div className="history-kpis">
          <div>
            <strong>{result.total.toLocaleString("th-TH")}</strong>
            <span>เหตุการณ์</span>
          </div>
        </div>
      </section>
      <section className="panel history-panel">
        <div className="audit-filters">
          <SearchInput
            value={filters.search}
            onChange={(search) => setFilters((c) => ({ ...c, search }))}
            placeholder="ค้นหาชื่อหรือชื่อผู้ใช้..."
          />
          <select
            value={filters.action}
            onChange={(e) => setFilters({ ...filters, action: e.target.value })}
          >
            <option value="">ทุกเหตุการณ์</option>
            <option value="login_success">เข้าสู่ระบบสำเร็จ</option>
            <option value="logout">ออกจากระบบ</option>
            <option value="login_failed">เข้าสู่ระบบไม่สำเร็จ</option>
          </select>
          <input
            type="date"
            title="ตั้งแต่วันที่"
            value={filters.dateFrom}
            onChange={(e) => setFilters({ ...filters, dateFrom: e.target.value })}
          />
          <input
            type="date"
            title="ถึงวันที่"
            value={filters.dateTo}
            onChange={(e) => setFilters({ ...filters, dateTo: e.target.value })}
          />
        </div>
        <div className="history-table-wrap">
          <table className="history-table audit-table">
            <thead>
              <tr>
                <th>วันเวลา</th>
                <th>ผู้ใช้</th>
                <th>เหตุการณ์</th>
                <th>IP</th>
                <th>อุปกรณ์</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((event) => (
                <tr key={event.id}>
                  <td>
                    {new Date(event.createdAt).toLocaleString("th-TH", {
                      dateStyle: "short",
                      timeStyle: "medium",
                    })}
                  </td>
                  <td>
                    <strong>{event.userName}</strong>
                    <small>
                      {event.username ? `@${event.username}` : ""}
                      {event.role
                        ? ` · ${roleLabels[event.role] || event.role}`
                        : ""}
                    </small>
                  </td>
                  <td>
                    <span className={`login-event ${eventTone(event.action)}`}>
                      {auditActionLabels[event.action] || event.action}
                    </span>
                  </td>
                  <td>{event.ipAddress || "-"}</td>
                  <td className="login-agent" title={event.userAgent || ""}>
                    {shortAgent(event.userAgent)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {loading && (
          <div className="history-loading">
            <RefreshCw className="spin-icon" />
            กำลังโหลด...
          </div>
        )}
        {!loading && !rows.length && (
          <div className="empty-state">
            <h3>ไม่พบประวัติเข้าใช้งาน</h3>
            <p>ลองเปลี่ยนตัวกรองหรือช่วงวันที่</p>
          </div>
        )}
        <div className="audit-result-note">
          แสดง {rows.length.toLocaleString("th-TH")} จาก{" "}
          {result.total.toLocaleString("th-TH")} เหตุการณ์ (สูงสุด 500 รายการล่าสุด)
        </div>
      </section>
    </div>
  );
}

const emptyManualProduct = {
  sku: "",
  sapItemCode: "",
  name: "",
  family: "",
  category: "",
  size: "",
  pn: "",
  thickness: "",
  unit: "ชิ้น",
  price: "",
  cost: "",
  trackStock: false,
  reorderPoint: "",
  initialStock: "",
};

const emptyShippingRate = {
  code: "",
  name: "",
  description: "",
  amount: "",
  active: true,
};

function ShippingRateManagement({
  backendOnline,
  canManage,
  onActiveRatesChanged,
  notify,
}) {
  const [rates, setRates] = useState([]);
  const [search, setSearch] = useState("");
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [editing, setEditing] = useState(null);
  const [formOpen, setFormOpen] = useState(false);
  const [form, setForm] = useState(emptyShippingRate);

  const loadRates = async () => {
    setLoading(true);
    try {
      const response = await api.shippingRates("all");
      setRates(response.data);
      onActiveRatesChanged(response.data.filter((rate) => rate.active));
    } catch (error) {
      notify(error.message || "ไม่สามารถโหลดตารางค่าขนส่งได้");
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (backendOnline) loadRates();
  }, [backendOnline]);

  const openCreate = () => {
    setEditing(null);
    setForm(emptyShippingRate);
    setFormOpen(true);
  };
  const openEdit = (rate) => {
    setEditing(rate);
    setForm({
      code: rate.code,
      name: rate.name,
      description: rate.description || "",
      amount: rate.amount,
      active: rate.active,
    });
    setFormOpen(true);
  };
  const payloadFor = (value, version) => ({
    code: value.code,
    name: value.name,
    description: value.description || null,
    amount: Number(value.amount),
    active: Boolean(value.active),
    ...(version ? { version } : {}),
  });
  const save = async (event) => {
    event.preventDefault();
    if (!form.code.trim() || !form.name.trim() || form.amount === "")
      return notify("กรุณากรอกรหัส ชื่อ และราคาค่าขนส่ง");
    setSaving(true);
    try {
      if (editing)
        await api.updateShippingRate(
          editing.id,
          payloadFor(form, editing.version),
        );
      else await api.createShippingRate(payloadFor(form));
      setFormOpen(false);
      notify(editing ? "แก้ไขค่าขนส่งเรียบร้อยแล้ว" : "เพิ่มค่าขนส่งเรียบร้อยแล้ว");
      await loadRates();
    } catch (error) {
      notify(error.message || "ไม่สามารถบันทึกค่าขนส่งได้");
    } finally {
      setSaving(false);
    }
  };
  const toggleActive = async (rate) => {
    try {
      await api.updateShippingRate(
        rate.id,
        payloadFor({ ...rate, active: !rate.active }, rate.version),
      );
      notify(rate.active ? "ปิดใช้งานค่าขนส่งแล้ว" : "เปิดใช้งานค่าขนส่งแล้ว");
      await loadRates();
    } catch (error) {
      notify(error.message || "ไม่สามารถเปลี่ยนสถานะค่าขนส่งได้");
      await loadRates();
    }
  };
  const terms = search.trim().toLocaleLowerCase("th").split(/\s+/).filter(Boolean);
  const filtered = rates.filter((rate) => {
    const text = [rate.code, rate.name, rate.description, rate.amount]
      .filter((value) => value !== null && value !== undefined)
      .join(" ")
      .toLocaleLowerCase("th");
    return terms.every((term) => text.includes(term));
  });
  const activeCount = rates.filter((rate) => rate.active).length;

  return (
    <div className="shipping-page page-stack">
      <section className="shipping-banner">
        <div className="shipping-banner-icon">
          <Truck size={31} />
        </div>
        <div>
          <span className="eyebrow dark">SHIPPING RATE MASTER</span>
          <h2>ตารางค่าขนส่ง</h2>
          <p>
            {canManage
              ? "กำหนดชื่อบริการและราคา เพื่อให้ฝ่ายขายเลือกใช้ตอนออกใบเสนอราคา"
              : "ดูรายการค่าขนส่งที่พร้อมเลือกใช้ตอนออกใบเสนอราคา"}
          </p>
        </div>
        <div className="shipping-banner-stat">
          <strong>{activeCount.toLocaleString("th-TH")}</strong>
          <span>รายการพร้อมใช้</span>
        </div>
      </section>

      <section className="panel shipping-panel">
        <div className="shipping-tools">
          <SearchInput
            value={search}
            onChange={setSearch}
            placeholder="ค้นหารหัส ชื่อ รายละเอียด หรือราคา..."
          />
          {canManage && (
            <button
              type="button"
              className="primary-button"
              onClick={openCreate}
              disabled={!backendOnline}
            >
              <Plus size={17} />
              เพิ่มค่าขนส่ง
            </button>
          )}
        </div>
        <div className="shipping-table-wrap">
          <table className="shipping-table">
            <thead>
              <tr>
                <th>รหัส</th>
                <th>ชื่อบริการ / พื้นที่</th>
                <th>รายละเอียด</th>
                <th className="number-cell">ราคา</th>
                <th>สถานะ</th>
                {canManage && <th aria-label="จัดการ" />}
              </tr>
            </thead>
            <tbody>
              {filtered.map((rate) => (
                <tr key={rate.id} className={!rate.active ? "inactive" : ""}>
                  <td><strong>{rate.code}</strong></td>
                  <td>{rate.name}</td>
                  <td>{rate.description || "-"}</td>
                  <td className="number-cell"><strong>฿{money(rate.amount)}</strong></td>
                  <td>
                    <span className={`shipping-status ${rate.active ? "active" : ""}`}>
                      {rate.active ? "พร้อมใช้" : "ปิดใช้งาน"}
                    </span>
                  </td>
                  {canManage && (
                    <td>
                      <div className="row-actions">
                        <button
                          type="button"
                          className="icon-button"
                          title="แก้ไข"
                          onClick={() => openEdit(rate)}
                        >
                          <Edit3 size={16} />
                        </button>
                        <button
                          type="button"
                          className={rate.active ? "secondary-button compact" : "primary-button compact"}
                          onClick={() => toggleActive(rate)}
                        >
                          {rate.active ? "ปิดใช้" : "เปิดใช้"}
                        </button>
                      </div>
                    </td>
                  )}
                </tr>
              ))}
              {!filtered.length && !loading && (
                <tr>
                  <td colSpan={canManage ? 6 : 5} className="table-empty">
                    {rates.length
                      ? "ไม่พบรายการที่ตรงกับคำค้นหา"
                      : canManage
                        ? "ยังไม่มีค่าขนส่ง กด “เพิ่มค่าขนส่ง” เพื่อเริ่มใช้งาน"
                        : "ยังไม่มีรายการในตาราง สามารถเลือกกำหนดค่าขนส่งเองในหน้าออกใบเสนอราคา"}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
          {loading && (
            <div className="panel-loading"><div className="spinner" />กำลังโหลดค่าขนส่ง...</div>
          )}
        </div>
      </section>

      {canManage && formOpen && (
        <div className="modal-backdrop">
          <form className="shipping-modal" onSubmit={save}>
            <div className="modal-head">
              <div>
                <h2>{editing ? "แก้ไขค่าขนส่ง" : "เพิ่มค่าขนส่ง"}</h2>
                <p>ราคานี้จะถูกรวมในฐานคำนวณ VAT ของใบเสนอราคา</p>
              </div>
              <button type="button" className="icon-button" onClick={() => setFormOpen(false)}>
                <X />
              </button>
            </div>
            <div className="form-grid two">
              <label className="field">
                <span>รหัส *</span>
                <input
                  value={form.code}
                  maxLength="40"
                  placeholder="เช่น BKK-01"
                  onChange={(e) => setForm({ ...form, code: e.target.value.toUpperCase() })}
                />
              </label>
              <label className="field">
                <span>ราคา (บาท) *</span>
                <input
                  type="number"
                  min="0"
                  step="0.01"
                  value={form.amount}
                  placeholder="0.00"
                  onChange={(e) => setForm({ ...form, amount: e.target.value })}
                />
              </label>
              <label className="field span-2">
                <span>ชื่อบริการ / พื้นที่ *</span>
                <input
                  value={form.name}
                  maxLength="255"
                  placeholder="เช่น จัดส่งกรุงเทพฯ และปริมณฑล"
                  onChange={(e) => setForm({ ...form, name: e.target.value })}
                />
              </label>
              <label className="field span-2">
                <span>รายละเอียด</span>
                <textarea
                  rows="3"
                  value={form.description}
                  placeholder="เช่น รถ 6 ล้อ ไม่เกิน 5 ตัน"
                  onChange={(e) => setForm({ ...form, description: e.target.value })}
                />
              </label>
              <label className="shipping-active-field span-2">
                <input
                  type="checkbox"
                  checked={form.active}
                  onChange={(e) => setForm({ ...form, active: e.target.checked })}
                />
                <span>เปิดให้เลือกใช้ในใบเสนอราคา</span>
              </label>
            </div>
            <div className="modal-actions">
              <button type="button" className="secondary-button" onClick={() => setFormOpen(false)}>
                ยกเลิก
              </button>
              <button className="primary-button" disabled={saving || !backendOnline}>
                {saving ? <RefreshCw className="spin-icon" size={17} /> : <Save size={17} />}
                {saving ? "กำลังบันทึก..." : "บันทึกค่าขนส่ง"}
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}

function Catalog({ catalog, backendOnline, canCreate, onCreate, notify }) {
  const [search, setSearch] = useState("");
  const [category, setCategory] = useState("ทั้งหมด");
  const [family, setFamily] = useState("ทั้งหมด");
  const [unit, setUnit] = useState("ทั้งหมด");
  const [minPrice, setMinPrice] = useState("");
  const [maxPrice, setMaxPrice] = useState("");
  const [view, setView] = useState("grid");
  const [formOpen, setFormOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [form, setForm] = useState({ ...emptyManualProduct });
  const categoryOptions = useMemo(
    () =>
      [
        "ทั้งหมด",
        ...new Set(catalog.map((product) => product.category).filter(Boolean)),
      ].sort((a, b) => (a === "ทั้งหมด" ? -1 : a.localeCompare(b, "th"))),
    [catalog],
  );
  const familyOptions = useMemo(
    () =>
      [
        "ทั้งหมด",
        ...new Set(catalog.map((product) => product.family).filter(Boolean)),
      ].sort((a, b) => (a === "ทั้งหมด" ? -1 : a.localeCompare(b, "th"))),
    [catalog],
  );
  const unitOptions = useMemo(
    () =>
      [
        "ทั้งหมด",
        ...new Set(catalog.map((product) => product.unit).filter(Boolean)),
      ].sort((a, b) => (a === "ทั้งหมด" ? -1 : a.localeCompare(b, "th"))),
    [catalog],
  );
  const filtered = useMemo(() => {
    const terms = search
      .trim()
      .toLocaleLowerCase("th")
      .split(/\s+/)
      .filter(Boolean);
    return catalog.filter((product) => {
      const searchable = [
        product.sku,
        product.sapItemCode,
        product.name,
        product.family,
        product.category,
        product.size,
        product.pn,
        product.thickness,
        product.unit,
        product.price,
        product.sourceDocument,
        product.sourcePage,
        product.sourcePage ? `หน้า ${product.sourcePage}` : "",
        product.sourceDocument === "manual" ? "เพิ่มเอง manual" : "",
      ]
        .filter((value) => value !== null && value !== undefined)
        .join(" ")
        .toLocaleLowerCase("th");
      return (
        (category === "ทั้งหมด" || product.category === category) &&
        (family === "ทั้งหมด" || product.family === family) &&
        (unit === "ทั้งหมด" || product.unit === unit) &&
        ((minPrice === "" && maxPrice === "") ||
          ((product.price !== null && product.price !== undefined) &&
            (minPrice === "" || Number(product.price) >= Number(minPrice)) &&
            (maxPrice === "" || Number(product.price) <= Number(maxPrice)))) &&
        terms.every((term) => searchable.includes(term))
      );
    });
  }, [catalog, search, category, family, unit, minPrice, maxPrice]);
  const clearFilters = () => {
    setSearch("");
    setCategory("ทั้งหมด");
    setFamily("ทั้งหมด");
    setUnit("ทั้งหมด");
    setMinPrice("");
    setMaxPrice("");
  };
  const submit = async (event) => {
    event.preventDefault();
    setSaving(true);
    try {
      await onCreate({
        ...form,
        sku: form.sku.toUpperCase(),
        sapItemCode: form.sapItemCode || null,
        size: form.size || null,
        pn: form.pn || null,
        thickness: form.thickness || null,
        price: Number(form.price),
        cost: form.cost === "" || form.cost === null ? null : Number(form.cost),
        trackStock: Boolean(form.trackStock),
        reorderPoint: form.reorderPoint === "" ? 0 : Number(form.reorderPoint),
        initialStock: form.initialStock === "" ? 0 : Number(form.initialStock),
      });
      setForm({ ...emptyManualProduct });
      setFormOpen(false);
    } catch (error) {
      notify(error.message || "ไม่สามารถเพิ่มสินค้าได้");
    } finally {
      setSaving(false);
    }
  };
  const sourceLabel = (product) =>
    product.sourceDocument === "manual"
      ? "เพิ่มเอง"
      : product.sourceDocument?.startsWith("PIPE/")
        ? `PIPE รูป ${product.sourcePage}`
      : product.sourcePage
        ? `PDF หน้า ${product.sourcePage}`
        : product.sourceDocument || "นำเข้า";
  return (
    <div className="catalog-page page-stack">
      <section className="catalog-banner">
        <div>
          <span className="eyebrow dark">
            <PackageCheck size={15} />
            PRODUCT CATALOG
          </span>
          <h2>สินค้าจาก Price list</h2>
          <p>
            ข้อมูลสินค้า {catalog.length.toLocaleString("th-TH")} SKU จาก
            newPrice.pdf และภาพโปรโมชันใน PIPE โดยรายการที่ต้นฉบับไม่ระบุราคา
            จะเว้นราคาไว้
          </p>
        </div>
        <div className="catalog-banner-stat">
          <strong>{new Set(catalog.map((p) => p.family)).size}</strong>
          <span>กลุ่มสินค้า</span>
        </div>
        <div className="catalog-banner-stat">
          <strong>{new Set(catalog.map((p) => p.size)).size}</strong>
          <span>ขนาดสินค้า</span>
        </div>
      </section>
      <section className="panel catalog-panel">
        <div className="catalog-tools">
          <SearchInput
            value={search}
            onChange={setSearch}
            placeholder="ค้นหาทุกรายละเอียด: SKU, SAP, ชื่อ, กลุ่ม, ขนาด, PN, ความหนา, หน่วย, ราคา..."
          />
          <div className="catalog-tool-actions">
            <div className="view-toggle">
              <button
                type="button"
                aria-label="มุมมองการ์ด"
                className={view === "grid" ? "active" : ""}
                onClick={() => setView("grid")}
              >
                <Box size={17} />
              </button>
              <button
                type="button"
                aria-label="มุมมองตาราง"
                className={view === "table" ? "active" : ""}
                onClick={() => setView("table")}
              >
                <FileText size={17} />
              </button>
            </div>
            {canCreate && (
              <button
                className="primary-button"
                onClick={() => setFormOpen(true)}
                disabled={!backendOnline}
              >
                <Plus size={18} />
                เพิ่มสินค้าเอง
              </button>
            )}
          </div>
        </div>
        <div className="catalog-search-scope">
          <Search size={14} />
          <span>ค้นหาได้จาก</span>
          {[
            "SKU",
            "SAP Item Code",
            "ชื่อสินค้า",
            "กลุ่ม/หมวด",
            "ขนาด",
            "PN",
            "ความหนา",
            "หน่วย",
            "ราคา",
            "หน้าต้นทาง",
          ].map((item) => (
            <em key={item}>{item}</em>
          ))}
        </div>
        <div className="catalog-filter-bar">
          <label>
            <Filter size={15} />
            <span>หมวดหมู่</span>
            <select
              value={category}
              onChange={(event) => setCategory(event.target.value)}
            >
              {categoryOptions.map((item) => (
                <option key={item}>{item}</option>
              ))}
            </select>
          </label>
          <label>
            <Layers3 size={15} />
            <span>กลุ่มสินค้า</span>
            <select
              value={family}
              onChange={(event) => setFamily(event.target.value)}
            >
              {familyOptions.map((item) => (
                <option key={item}>{item}</option>
              ))}
            </select>
          </label>
          <label>
            <Box size={15} />
            <span>หน่วย</span>
            <select
              value={unit}
              onChange={(event) => setUnit(event.target.value)}
            >
              {unitOptions.map((item) => (
                <option key={item}>{item}</option>
              ))}
            </select>
          </label>
          <label className="price-filter">
            <span>ราคาตั้งแต่</span>
            <input
              type="number"
              min="0"
              value={minPrice}
              onChange={(event) => setMinPrice(event.target.value)}
              placeholder="0.00"
            />
          </label>
          <label className="price-filter">
            <span>ถึงราคา</span>
            <input
              type="number"
              min="0"
              value={maxPrice}
              onChange={(event) => setMaxPrice(event.target.value)}
              placeholder="ไม่จำกัด"
            />
          </label>
          <button type="button" className="text-button" onClick={clearFilters}>
            <RefreshCw size={15} />
            ล้างตัวกรอง
          </button>
        </div>
        <div className="catalog-count">
          <span>
            พบ <strong>{filtered.length.toLocaleString("th-TH")}</strong> จาก{" "}
            {catalog.length.toLocaleString("th-TH")} รายการ
          </span>
          <small>รวมสินค้าจาก PDF, การนำเข้า และการเพิ่มเอง</small>
        </div>
        {!filtered.length ? (
          <div className="empty-state">
            <div className="empty-icon">
              <Search size={28} />
            </div>
            <h3>ไม่พบสินค้าที่ตรงกับการค้นหา</h3>
            <p>ลองล้างตัวกรองหรือค้นหาด้วยรายละเอียดอื่น</p>
            <button className="secondary-button" onClick={clearFilters}>
              ล้างการค้นหา
            </button>
          </div>
        ) : view === "grid" ? (
          <div className="catalog-grid">
            {filtered.slice(0, 60).map((product) => (
              <article className="product-card" key={product.id}>
                <div className="product-image">
                  <img src={product.image || "/assets/products/pe100.png"} />
                  <span>{sourceLabel(product)}</span>
                </div>
                <div className="product-body">
                  <small>
                    {product.sku} · {product.family || "-"}
                  </small>
                  <h3>{product.name}</h3>
                  <p>
                    {[
                      product.size && `ขนาด ${product.size}`,
                      product.pn && `PN ${product.pn}`,
                      product.thickness && `หนา ${product.thickness}`,
                      product.category,
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                  </p>
                  <div>
                    {product.price !== null && product.price !== undefined && (
                      <>
                        <strong>฿{money(product.price)}</strong>
                        <span>/ {product.unit}</span>
                      </>
                    )}
                  </div>
                </div>
              </article>
            ))}
          </div>
        ) : (
          <div className="catalog-table-wrap">
            <table className="catalog-table detailed">
              <thead>
                <tr>
                  <th>SKU / SAP</th>
                  <th>ชื่อสินค้า</th>
                  <th>กลุ่ม / หมวด</th>
                  <th>ขนาด</th>
                  <th>PN</th>
                  <th>ความหนา</th>
                  <th>หน่วย</th>
                  <th>ราคา</th>
                  <th>แหล่งข้อมูล</th>
                </tr>
              </thead>
              <tbody>
                {filtered.slice(0, 150).map((product) => (
                  <tr key={product.id}>
                    <td>
                      <strong>{product.sku}</strong>
                      <small>{product.sapItemCode || "-"}</small>
                    </td>
                    <td>{product.name}</td>
                    <td>
                      <strong>{product.family || "-"}</strong>
                      <small>{product.category || "-"}</small>
                    </td>
                    <td>{product.size || "-"}</td>
                    <td>{product.pn || "-"}</td>
                    <td>{product.thickness || "-"}</td>
                    <td>{product.unit}</td>
                    <td>
                      <strong>
                        {product.price === null || product.price === undefined
                          ? ""
                          : `฿${money(product.price)}`}
                      </strong>
                    </td>
                    <td>{sourceLabel(product)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {filtered.length > (view === "grid" ? 60 : 150) && (
          <div className="result-note">
            <Info size={16} />
            แสดง {view === "grid" ? 60 : 150} รายการแรก
            โปรดใช้ตัวกรองเพื่อค้นหาให้เฉพาะเจาะจง
          </div>
        )}
      </section>
      {formOpen && (
        <div className="modal-backdrop">
          <form className="customer-modal product-modal" onSubmit={submit}>
            <div className="modal-head">
              <div>
                <h2>เพิ่มสินค้าเข้าคลัง</h2>
                <p>บันทึกสินค้าใหม่ลง PostgreSQL และใช้ในใบเสนอราคาได้ทันที</p>
              </div>
              <button
                type="button"
                className="icon-button"
                onClick={() => setFormOpen(false)}
              >
                <X />
              </button>
            </div>
            <div className="form-grid two">
              <label className="field">
                <span>SKU / รหัสสินค้า *</span>
                <input
                  required
                  value={form.sku}
                  onChange={(event) =>
                    setForm({ ...form, sku: event.target.value.toUpperCase() })
                  }
                  placeholder="เช่น MAN-0001"
                />
              </label>
              <label className="field">
                <span>SAP Item Code</span>
                <input
                  value={form.sapItemCode}
                  onChange={(event) =>
                    setForm({ ...form, sapItemCode: event.target.value })
                  }
                  placeholder="เว้นว่างได้"
                />
              </label>
              <label className="field span-2">
                <span>ชื่อสินค้า *</span>
                <input
                  required
                  value={form.name}
                  onChange={(event) =>
                    setForm({ ...form, name: event.target.value })
                  }
                />
              </label>
              <label className="field">
                <span>กลุ่มสินค้า *</span>
                <input
                  required
                  list="manual-product-families"
                  value={form.family}
                  onChange={(event) =>
                    setForm({ ...form, family: event.target.value })
                  }
                />
                <datalist id="manual-product-families">
                  {familyOptions
                    .filter((item) => item !== "ทั้งหมด")
                    .map((item) => (
                      <option key={item} value={item} />
                    ))}
                </datalist>
              </label>
              <label className="field">
                <span>หมวดหมู่ *</span>
                <input
                  required
                  list="manual-product-categories"
                  value={form.category}
                  onChange={(event) =>
                    setForm({ ...form, category: event.target.value })
                  }
                />
                <datalist id="manual-product-categories">
                  {categoryOptions
                    .filter((item) => item !== "ทั้งหมด")
                    .map((item) => (
                      <option key={item} value={item} />
                    ))}
                </datalist>
              </label>
              <label className="field">
                <span>ขนาด</span>
                <input
                  value={form.size}
                  onChange={(event) =>
                    setForm({ ...form, size: event.target.value })
                  }
                  placeholder="เช่น 32 มม."
                />
              </label>
              <label className="field">
                <span>แรงดัน / PN</span>
                <input
                  value={form.pn}
                  onChange={(event) =>
                    setForm({ ...form, pn: event.target.value })
                  }
                  placeholder="เช่น PN10"
                />
              </label>
              <label className="field">
                <span>ความหนา</span>
                <input
                  value={form.thickness}
                  onChange={(event) =>
                    setForm({ ...form, thickness: event.target.value })
                  }
                  placeholder="เช่น 3.0 มม."
                />
              </label>
              <label className="field">
                <span>หน่วย *</span>
                <input
                  required
                  list="manual-product-units"
                  value={form.unit}
                  onChange={(event) =>
                    setForm({ ...form, unit: event.target.value })
                  }
                />
                <datalist id="manual-product-units">
                  {unitOptions
                    .filter((item) => item !== "ทั้งหมด")
                    .map((item) => (
                      <option key={item} value={item} />
                    ))}
                </datalist>
              </label>
              <label className="field">
                <span>ราคาต่อหน่วย (บาท) *</span>
                <input
                  required
                  type="number"
                  min="0"
                  step="0.01"
                  value={form.price}
                  onChange={(event) =>
                    setForm({ ...form, price: event.target.value })
                  }
                />
              </label>
              <label className="field">
                <span>ต้นทุนต่อหน่วย (บาท)</span>
                <input
                  type="number"
                  min="0"
                  step="0.01"
                  value={form.cost}
                  placeholder="สำหรับคำนวณกำไร"
                  onChange={(event) =>
                    setForm({ ...form, cost: event.target.value })
                  }
                />
              </label>
              <label className="field checkbox-field" style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <input
                  type="checkbox"
                  checked={form.trackStock}
                  onChange={(event) =>
                    setForm({ ...form, trackStock: event.target.checked })
                  }
                />
                <span>ติดตามสต๊อกสินค้า</span>
              </label>
              {form.trackStock && (
                <>
                  <label className="field">
                    <span>สต๊อกเริ่มต้น</span>
                    <input
                      type="number"
                      min="0"
                      step="0.0001"
                      value={form.initialStock}
                      onChange={(event) =>
                        setForm({ ...form, initialStock: event.target.value })
                      }
                    />
                  </label>
                  <label className="field">
                    <span>จุดสั่งซื้อ (reorder)</span>
                    <input
                      type="number"
                      min="0"
                      step="0.0001"
                      value={form.reorderPoint}
                      onChange={(event) =>
                        setForm({ ...form, reorderPoint: event.target.value })
                      }
                    />
                  </label>
                </>
              )}
            </div>
            <div className="modal-actions">
              <button
                type="button"
                className="secondary-button"
                onClick={() => setFormOpen(false)}
              >
                ยกเลิก
              </button>
              <button
                className="primary-button"
                disabled={saving || !backendOnline}
              >
                {saving ? (
                  <RefreshCw className="spin-icon" size={17} />
                ) : (
                  <Save size={17} />
                )}
                {saving ? "กำลังบันทึก..." : "บันทึกสินค้า"}
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}


export default App;
