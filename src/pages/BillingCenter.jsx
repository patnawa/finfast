import { useEffect, useMemo, useRef, useState } from "react";
import {
  Plus, Search, Trash2, X, FileDown, Printer, ReceiptText,
  CheckCircle2, Ban, HandCoins, RefreshCw, FileMinus, FilePlus, AlertTriangle,
  Truck, Repeat, PlayCircle,
} from "lucide-react";
import { api } from "../api";
import { money, satang, thaiDate, dateInput, bahtText } from "../utils";
import { discountChainFraction, formatDiscountSteps } from "../discount-chain";
import { createQuotationPdf, pdfFileToBase64, quotationPdfFilename } from "../pdf";

const todayIso = () => dateInput(new Date());
const num = (value) => (value === null || value === undefined || value === "" ? 0 : Number(value));

const lineDiscountSteps = (line) => {
  const pct = num(line.discount);
  if (Array.isArray(line.discountSteps) && line.discountSteps.length) return line.discountSteps.map(Number).filter((step) => step > 0);
  return pct > 0 ? [pct] : [];
};
const lineAmounts = (line) => {
  const gross = satang(num(line.qty) * num(line.price));
  const discount = satang(gross * discountChainFraction(lineDiscountSteps(line)));
  return { gross, discount, net: satang(gross - discount) };
};
const computeTotals = (lines, vat, taxInclusive, shipping = 0) => {
  let subtotal = 0;
  let discount = 0;
  for (const line of lines) {
    const amounts = lineAmounts(line);
    subtotal = satang(subtotal + amounts.gross);
    discount = satang(discount + amounts.discount);
  }
  const amount = satang(subtotal - discount + num(shipping));
  let beforeVat;
  let vatAmount;
  let total;
  if (taxInclusive) {
    beforeVat = satang(amount / (1 + num(vat) / 100));
    vatAmount = satang(amount - beforeVat);
    total = amount;
  } else {
    beforeVat = amount;
    vatAmount = satang(beforeVat * (num(vat) / 100));
    total = satang(beforeVat + vatAmount);
  }
  return { subtotal, discount, shipping: num(shipping), beforeVat, vat: vatAmount, total };
};

// Simple fixed-row pagination so long documents split across A4 pages.
const paginateRows = (rows, firstPageRows = 11, otherRows = 18) => {
  const pages = [];
  let index = 0;
  while (index < rows.length) {
    const take = pages.length === 0 ? firstPageRows : otherRows;
    pages.push(rows.slice(index, index + take));
    index += take;
  }
  if (!pages.length) pages.push([]);
  return pages;
};

const invoiceStatusMeta = {
  draft: { label: "ร่าง", color: "#64748b" },
  issued: { label: "ออกเอกสารแล้ว", color: "#2563eb" },
  partially_paid: { label: "ชำระบางส่วน", color: "#d97706" },
  paid: { label: "ชำระครบแล้ว", color: "#16a34a" },
  void: { label: "ยกเลิก", color: "#dc2626" },
};
const receiptStatusMeta = { issued: { label: "ออกแล้ว", color: "#16a34a" }, void: { label: "ยกเลิก", color: "#dc2626" } };
const noteStatusMeta = { issued: { label: "ออกแล้ว", color: "#2563eb" }, void: { label: "ยกเลิก", color: "#dc2626" } };
const paymentMethodThai = { cash: "เงินสด", transfer: "โอนเงิน", cheque: "เช็ค", credit_card: "บัตรเครดิต", other: "อื่น ๆ" };

const StatusBadge = ({ meta }) => (
  <span style={{ display: "inline-block", padding: "2px 10px", borderRadius: 999, fontSize: 12, fontWeight: 600, color: "#fff", background: meta?.color || "#64748b" }}>{meta?.label || "-"}</span>
);

const overlayStyle = { position: "fixed", inset: 0, background: "rgba(15,23,42,0.55)", display: "flex", alignItems: "flex-start", justifyContent: "center", padding: "24px 12px", overflowY: "auto", zIndex: 60 };
const cardStyle = { background: "var(--surface, #fff)", color: "var(--text, #0f172a)", borderRadius: 16, width: "min(920px, 100%)", boxShadow: "0 24px 60px rgba(15,23,42,0.35)", padding: 20 };

export default function BillingCenter({ mode, currentUser, notify, backendOnline, prefillQuotationId, onConsumePrefill }) {
  const isInvoices = mode === "invoices";
  const [view, setView] = useState("invoices"); // invoices | notes (only in invoices mode)
  const [invoices, setInvoices] = useState([]);
  const [receipts, setReceipts] = useState([]);
  const [notes, setNotes] = useState([]);
  const [deliveries, setDeliveries] = useState([]);
  const [recurring, setRecurring] = useState([]);
  const [deliveryInvoice, setDeliveryInvoice] = useState(null);
  const [recurringOpen, setRecurringOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [search, setSearch] = useState("");
  const [statusFilter, setStatusFilter] = useState("all");
  const [formOpen, setFormOpen] = useState(false);
  const [formSeed, setFormSeed] = useState(null);
  const [paymentInvoice, setPaymentInvoice] = useState(null);
  const [noteInvoice, setNoteInvoice] = useState(null);
  const [preview, setPreview] = useState(null);
  const [voidTarget, setVoidTarget] = useState(null);
  const [busy, setBusy] = useState(false);

  const activeView = isInvoices ? view : "receipts";

  const refresh = async () => {
    if (!backendOnline) return;
    setLoading(true);
    try {
      const params = {};
      if (search.trim()) params.search = search.trim();
      if (statusFilter !== "all") params.status = statusFilter;
      if (activeView === "invoices") setInvoices((await api.invoices(params)).data);
      else if (activeView === "notes") setNotes((await api.notes(params)).data);
      else if (activeView === "deliveries") setDeliveries((await api.deliveryNotes(params)).data);
      else if (activeView === "recurring") setRecurring((await api.recurringInvoices()).data);
      else setReceipts((await api.receipts(params)).data);
    } catch (error) {
      notify(error.message);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    refresh();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode, activeView, statusFilter]);

  useEffect(() => {
    if (!isInvoices || !prefillQuotationId) return;
    let cancelled = false;
    (async () => {
      try {
        const { data } = await api.quotation(prefillQuotationId);
        if (cancelled) return;
        const customer = data.customer_snapshot || data.customer || {};
        setFormSeed({
          sourceQuotationId: prefillQuotationId,
          sourceLabel: data.quote_number || data.base_quote_number || "",
          customerId: data.customer_id,
          name: customer.name || "", taxId: customer.taxId || customer.tax_id || "",
          address: customer.address || "", phone: customer.phone || "", contact: customer.contact || customer.contact_name || "",
          vat: num(data.tax_rate) || 7, taxInclusive: Boolean(data.tax_inclusive),
          creditTerms: data.credit_terms || "", deliveryTerms: data.delivery_terms || "", notes: data.notes || "",
          lines: (data.lines || []).map((li, index) => ({
            id: `seed-${index}`, description: li.description, unit: li.unit, qty: num(li.quantity), price: num(li.unit_price),
            discountSteps: (li.discount_steps || []).map(Number), discount: (li.discount_steps || []).length ? "" : 0,
          })),
        });
        setView("invoices");
        setFormOpen(true);
      } catch (error) {
        notify(error.message);
      } finally {
        onConsumePrefill?.();
      }
    })();
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [prefillQuotationId, isInvoices]);

  const openPreview = async (type, id) => {
    try {
      setBusy(true);
      const fetcher = { invoice: api.invoice, receipt: api.receipt, note: api.note, delivery: api.deliveryNote }[type];
      const logger = { invoice: api.logInvoiceEvent, receipt: api.logReceiptEvent, note: api.logNoteEvent, delivery: api.logDeliveryEvent }[type];
      const { data } = await fetcher(id);
      setPreview({ type, data });
      logger(id, "view_document").catch(() => {});
    } catch (error) {
      notify(error.message);
    } finally {
      setBusy(false);
    }
  };

  const runAction = async (fn, successMessage) => {
    setBusy(true);
    try {
      await fn();
      if (successMessage) notify(successMessage);
      await refresh();
      return true;
    } catch (error) {
      notify(error.message);
      return false;
    } finally {
      setBusy(false);
    }
  };

  const issueInvoice = (invoice) => runAction(async () => {
    const { data } = await api.issueInvoice(invoice.id);
    notify(`ออกใบกำกับภาษีเลขที่ ${data.number}`);
  });

  const canManage = ["admin", "manager"].includes(currentUser?.role);
  const statusOptions = activeView === "invoices"
    ? [["all", "ทั้งหมด"], ...Object.entries(invoiceStatusMeta).map(([k, m]) => [k, m.label])]
    : activeView === "notes"
      ? [["all", "ทั้งหมด"], ...Object.entries(noteStatusMeta).map(([k, m]) => [k, m.label])]
      : [["all", "ทั้งหมด"], ...Object.entries(receiptStatusMeta).map(([k, m]) => [k, m.label])];

  return (
    <div className="panel">
      {isInvoices && (
        <div style={{ display: "flex", gap: 8, marginBottom: 12, flexWrap: "wrap" }}>
          <button className={view === "invoices" ? "primary-button compact" : "icon-text"} onClick={() => setView("invoices")}><ReceiptText size={16} /> ใบแจ้งหนี้</button>
          <button className={view === "notes" ? "primary-button compact" : "icon-text"} onClick={() => setView("notes")}><FileMinus size={16} /> ใบลดหนี้ / เพิ่มหนี้</button>
          <button className={view === "deliveries" ? "primary-button compact" : "icon-text"} onClick={() => setView("deliveries")}><Truck size={16} /> ใบส่งของ</button>
          <button className={view === "recurring" ? "primary-button compact" : "icon-text"} onClick={() => setView("recurring")}><Repeat size={16} /> รายการตั้งเวลา</button>
        </div>
      )}

      <div style={{ display: "flex", flexWrap: "wrap", gap: 12, alignItems: "center", justifyContent: "space-between", marginBottom: 16 }}>
        <div style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap" }}>
          <label className="search-input" style={{ minWidth: 220 }}>
            <Search size={18} />
            <input value={search} onChange={(e) => setSearch(e.target.value)} onKeyDown={(e) => e.key === "Enter" && refresh()} placeholder="ค้นหาเลขที่ / ลูกค้า" />
          </label>
          <select value={statusFilter} onChange={(e) => setStatusFilter(e.target.value)} style={{ padding: "8px 10px", borderRadius: 10 }}>
            {statusOptions.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select>
          <button className="icon-text" onClick={refresh} disabled={loading || busy}><RefreshCw size={16} /> รีเฟรช</button>
        </div>
        {activeView === "invoices" && canManage && (
          <button className="primary-button compact" onClick={() => { setFormSeed(null); setFormOpen(true); }}><Plus size={18} /> สร้างใบแจ้งหนี้</button>
        )}
        {activeView === "deliveries" && canManage && (
          <button className="primary-button compact" onClick={() => setDeliveryInvoice({})}><Plus size={18} /> สร้างใบส่งของ</button>
        )}
        {activeView === "recurring" && canManage && (
          <div style={{ display: "flex", gap: 8 }}>
            <button className="icon-text" onClick={() => runAction(async () => { const r = await api.runDueRecurring(); notify(`สร้างใบแจ้งหนี้จากรายการที่ถึงกำหนด ${r.data.generated} ใบ`); })} disabled={busy}><PlayCircle size={16} /> รันที่ถึงกำหนด</button>
            <button className="primary-button compact" onClick={() => setRecurringOpen(true)}><Plus size={18} /> สร้างรายการตั้งเวลา</button>
          </div>
        )}
      </div>

      {!backendOnline && <p className="hint">ต้องเชื่อมต่อฐานข้อมูลกลางก่อนใช้งานเอกสาร</p>}

      {activeView === "invoices" && (
        <div style={{ overflowX: "auto" }}>
          <table className="data-table" style={{ width: "100%", minWidth: 760 }}>
            <thead><tr><th>เลขที่</th><th>ลูกค้า</th><th>วันที่</th><th>ครบกำหนด</th><th style={{ textAlign: "right" }}>ยอดรวม</th><th style={{ textAlign: "right" }}>คงค้าง</th><th>สถานะ</th><th style={{ textAlign: "right" }}>จัดการ</th></tr></thead>
            <tbody>
              {invoices.map((invoice) => (
                <tr key={invoice.id}>
                  <td style={{ fontWeight: 600 }}>{invoice.number || <em style={{ color: "#94a3b8" }}>ร่าง</em>}</td>
                  <td>{invoice.customer}</td>
                  <td>{thaiDate(invoice.invoiceDate)}</td>
                  <td>{thaiDate(invoice.dueDate)}{invoice.overdue && <AlertTriangle size={14} style={{ color: "#dc2626", marginInlineStart: 4, verticalAlign: "middle" }} />}</td>
                  <td style={{ textAlign: "right" }}>{money(invoice.grandTotal)}</td>
                  <td style={{ textAlign: "right", color: invoice.outstanding > 0 ? "#d97706" : "#16a34a" }}>{money(invoice.outstanding)}</td>
                  <td>
                    <StatusBadge meta={invoiceStatusMeta[invoice.status]} />
                    {invoice.overdue && <span style={{ marginInlineStart: 6, fontSize: 11, color: "#dc2626", fontWeight: 600 }}>เกินกำหนด</span>}
                  </td>
                  <td>
                    <div style={{ display: "flex", gap: 6, justifyContent: "flex-end", flexWrap: "wrap" }}>
                      {invoice.status === "draft" && canManage && <button className="icon-text" onClick={() => issueInvoice(invoice)} disabled={busy}><CheckCircle2 size={15} /> ออกเอกสาร</button>}
                      {["issued", "partially_paid"].includes(invoice.status) && canManage && <button className="icon-text primary-action" onClick={() => setPaymentInvoice(invoice)} disabled={busy}><HandCoins size={15} /> รับชำระ</button>}
                      {["issued", "partially_paid", "paid"].includes(invoice.status) && canManage && <button className="icon-text" onClick={() => setNoteInvoice(invoice)} disabled={busy}><FilePlus size={15} /> ลด/เพิ่มหนี้</button>}
                      {["issued", "partially_paid", "paid"].includes(invoice.status) && canManage && <button className="icon-text" onClick={() => setDeliveryInvoice(invoice)} disabled={busy}><Truck size={15} /> ส่งของ</button>}
                      {invoice.number && <button className="icon-text" onClick={() => openPreview("invoice", invoice.id)} disabled={busy}><Printer size={15} /> พิมพ์</button>}
                      {invoice.number && canManage && <button className="icon-text" onClick={() => runAction(async () => { const m = await api.sendDocument("invoice", invoice.id, "line"); notify(m.data.stub ? "ส่งแล้ว (ตัวอย่าง — ยังไม่ได้ตั้งค่า LINE token)" : "ส่งทาง LINE แล้ว"); })} disabled={busy}><FileDown size={15} /> ส่ง LINE</button>}
                      {invoice.number && <button className="icon-text" onClick={() => window.open(`/api/invoices/${invoice.id}/etax-xml`, "_blank")} disabled={busy}>e-Tax XML</button>}
                      {["draft", "issued"].includes(invoice.status) && invoice.paidAmount === 0 && canManage && <button className="icon-text" onClick={() => setVoidTarget({ kind: "invoice", id: invoice.id, label: invoice.number || "ฉบับร่าง" })} disabled={busy}><Ban size={15} /> ยกเลิก</button>}
                    </div>
                  </td>
                </tr>
              ))}
              {!invoices.length && <tr><td colSpan={8} style={{ textAlign: "center", padding: 32, color: "#94a3b8" }}>{loading ? "กำลังโหลด..." : "ยังไม่มีใบแจ้งหนี้"}</td></tr>}
            </tbody>
          </table>
        </div>
      )}

      {activeView === "notes" && (
        <div style={{ overflowX: "auto" }}>
          <table className="data-table" style={{ width: "100%", minWidth: 720 }}>
            <thead><tr><th>เลขที่</th><th>ประเภท</th><th>ลูกค้า</th><th>อ้างอิงใบกำกับภาษี</th><th>วันที่</th><th style={{ textAlign: "right" }}>มูลค่า</th><th>สถานะ</th><th style={{ textAlign: "right" }}>จัดการ</th></tr></thead>
            <tbody>
              {notes.map((note) => (
                <tr key={note.id}>
                  <td style={{ fontWeight: 600 }}>{note.number}</td>
                  <td>{note.noteType === "credit" ? "ใบลดหนี้" : "ใบเพิ่มหนี้"}</td>
                  <td>{note.customer}</td>
                  <td>{note.invoiceNumber || "-"}</td>
                  <td>{thaiDate(note.noteDate)}</td>
                  <td style={{ textAlign: "right", color: note.noteType === "credit" ? "#dc2626" : "#16a34a" }}>{note.noteType === "credit" ? "-" : "+"}{money(note.grandTotal)}</td>
                  <td><StatusBadge meta={noteStatusMeta[note.status]} /></td>
                  <td>
                    <div style={{ display: "flex", gap: 6, justifyContent: "flex-end", flexWrap: "wrap" }}>
                      <button className="icon-text" onClick={() => openPreview("note", note.id)} disabled={busy}><Printer size={15} /> พิมพ์</button>
                      {note.status === "issued" && canManage && <button className="icon-text" onClick={() => setVoidTarget({ kind: "note", id: note.id, label: note.number })} disabled={busy}><Ban size={15} /> ยกเลิก</button>}
                    </div>
                  </td>
                </tr>
              ))}
              {!notes.length && <tr><td colSpan={8} style={{ textAlign: "center", padding: 32, color: "#94a3b8" }}>{loading ? "กำลังโหลด..." : "ยังไม่มีใบลดหนี้/เพิ่มหนี้"}</td></tr>}
            </tbody>
          </table>
        </div>
      )}

      {activeView === "receipts" && (
        <div style={{ overflowX: "auto" }}>
          <table className="data-table" style={{ width: "100%", minWidth: 720 }}>
            <thead><tr><th>เลขที่</th><th>ลูกค้า</th><th>อ้างอิงใบแจ้งหนี้</th><th>วันที่</th><th style={{ textAlign: "right" }}>รับชำระ</th><th style={{ textAlign: "right" }}>หัก ณ ที่จ่าย</th><th style={{ textAlign: "right" }}>สุทธิ</th><th>สถานะ</th><th style={{ textAlign: "right" }}>จัดการ</th></tr></thead>
            <tbody>
              {receipts.map((receipt) => (
                <tr key={receipt.id}>
                  <td style={{ fontWeight: 600 }}>{receipt.number}</td>
                  <td>{receipt.customer}</td>
                  <td>{receipt.invoiceNumber || "-"}</td>
                  <td>{thaiDate(receipt.receiptDate)}</td>
                  <td style={{ textAlign: "right" }}>{money(receipt.appliedAmount)}</td>
                  <td style={{ textAlign: "right" }}>{receipt.withholdingTaxAmount ? money(receipt.withholdingTaxAmount) : "-"}</td>
                  <td style={{ textAlign: "right", fontWeight: 600 }}>{money(receipt.netAmount)}</td>
                  <td><StatusBadge meta={receiptStatusMeta[receipt.status]} /></td>
                  <td>
                    <div style={{ display: "flex", gap: 6, justifyContent: "flex-end", flexWrap: "wrap" }}>
                      <button className="icon-text" onClick={() => openPreview("receipt", receipt.id)} disabled={busy}><Printer size={15} /> พิมพ์</button>
                      {receipt.status === "issued" && canManage && <button className="icon-text" onClick={() => setVoidTarget({ kind: "receipt", id: receipt.id, label: receipt.number })} disabled={busy}><Ban size={15} /> ยกเลิก</button>}
                    </div>
                  </td>
                </tr>
              ))}
              {!receipts.length && <tr><td colSpan={9} style={{ textAlign: "center", padding: 32, color: "#94a3b8" }}>{loading ? "กำลังโหลด..." : "ยังไม่มีใบเสร็จรับเงิน"}</td></tr>}
            </tbody>
          </table>
        </div>
      )}

      {activeView === "deliveries" && (
        <div style={{ overflowX: "auto" }}>
          <table className="data-table" style={{ width: "100%", minWidth: 680 }}>
            <thead><tr><th>เลขที่</th><th>ลูกค้า</th><th>อ้างอิงใบแจ้งหนี้</th><th>วันที่ส่ง</th><th>ผู้รับ</th><th>สถานะ</th><th style={{ textAlign: "right" }}>จัดการ</th></tr></thead>
            <tbody>
              {deliveries.map((d) => (
                <tr key={d.id}>
                  <td style={{ fontWeight: 600 }}>{d.number}</td><td>{d.customer}</td><td>{d.invoiceNumber || "-"}</td><td>{thaiDate(d.deliveryDate)}</td><td>{d.recipientName || "-"}</td>
                  <td><StatusBadge meta={{ issued: { label: "ออกแล้ว", color: "#2563eb" }, delivered: { label: "ส่งสำเร็จ", color: "#16a34a" }, void: { label: "ยกเลิก", color: "#dc2626" } }[d.status]} /></td>
                  <td><div style={{ display: "flex", gap: 6, justifyContent: "flex-end", flexWrap: "wrap" }}>
                    <button className="icon-text" onClick={() => openPreview("delivery", d.id)} disabled={busy}><Printer size={15} /> พิมพ์</button>
                    {d.status === "issued" && canManage && <button className="icon-text" onClick={() => runAction(() => api.deliverDeliveryNote(d.id), "ยืนยันการส่งแล้ว")} disabled={busy}><CheckCircle2 size={15} /> ยืนยันส่ง</button>}
                    {d.status !== "void" && canManage && <button className="icon-text" onClick={() => setVoidTarget({ kind: "delivery", id: d.id, label: d.number })} disabled={busy}><Ban size={15} /> ยกเลิก</button>}
                  </div></td>
                </tr>
              ))}
              {!deliveries.length && <tr><td colSpan={7} style={{ textAlign: "center", padding: 32, color: "#94a3b8" }}>{loading ? "กำลังโหลด..." : "ยังไม่มีใบส่งของ"}</td></tr>}
            </tbody>
          </table>
        </div>
      )}

      {activeView === "recurring" && (
        <div style={{ overflowX: "auto" }}>
          <table className="data-table" style={{ width: "100%", minWidth: 680 }}>
            <thead><tr><th>ชื่อรายการ</th><th>ลูกค้า</th><th>รอบ</th><th>รอบถัดไป</th><th style={{ textAlign: "right" }}>สร้างแล้ว</th><th>สถานะ</th><th style={{ textAlign: "right" }}>จัดการ</th></tr></thead>
            <tbody>
              {recurring.map((r) => (
                <tr key={r.id}>
                  <td style={{ fontWeight: 600 }}>{r.name}</td><td>{r.customer}</td>
                  <td>{{ monthly: "รายเดือน", quarterly: "ราย 3 เดือน", yearly: "รายปี" }[r.interval]}</td>
                  <td>{thaiDate(r.nextRunDate)}</td><td style={{ textAlign: "right" }}>{r.generatedCount}</td>
                  <td><StatusBadge meta={r.active ? { label: "ทำงาน", color: "#16a34a" } : { label: "พัก", color: "#64748b" }} /></td>
                  <td><div style={{ display: "flex", gap: 6, justifyContent: "flex-end", flexWrap: "wrap" }}>
                    {canManage && <button className="icon-text" onClick={() => runAction(async () => { const g = await api.generateRecurring(r.id); notify(`สร้างใบแจ้งหนี้ฉบับร่าง ${money(g.data.grandTotal)} บาท`); })} disabled={busy}><PlayCircle size={15} /> สร้างตอนนี้</button>}
                    {canManage && <button className="icon-text" onClick={() => runAction(() => api.updateRecurringInvoice(r.id, { active: !r.active, version: r.version }), r.active ? "พักรายการแล้ว" : "เปิดใช้งานแล้ว")} disabled={busy}>{r.active ? "พัก" : "เปิด"}</button>}
                  </div></td>
                </tr>
              ))}
              {!recurring.length && <tr><td colSpan={7} style={{ textAlign: "center", padding: 32, color: "#94a3b8" }}>{loading ? "กำลังโหลด..." : "ยังไม่มีรายการตั้งเวลา"}</td></tr>}
            </tbody>
          </table>
        </div>
      )}

      {formOpen && <InvoiceForm seed={formSeed} notify={notify} onClose={() => { setFormOpen(false); setFormSeed(null); }} onSaved={async () => { setFormOpen(false); setFormSeed(null); await refresh(); }} />}
      {deliveryInvoice && <DeliveryForm invoice={deliveryInvoice.id ? deliveryInvoice : null} notify={notify} onClose={() => setDeliveryInvoice(null)} onSaved={async () => { setDeliveryInvoice(null); setView("deliveries"); await refresh(); }} />}
      {recurringOpen && <RecurringForm notify={notify} onClose={() => setRecurringOpen(false)} onSaved={async () => { setRecurringOpen(false); await refresh(); }} />}

      {paymentInvoice && (
        <RecordPaymentModal invoice={paymentInvoice} notify={notify} onClose={() => setPaymentInvoice(null)}
          onSaved={async (receipt) => { setPaymentInvoice(null); notify(`บันทึกการรับชำระ ${money(receipt.appliedAmount)} บาท (ใบเสร็จ ${receipt.number})`); await refresh(); }} />
      )}

      {noteInvoice && (
        <NoteForm invoice={noteInvoice} notify={notify} onClose={() => setNoteInvoice(null)}
          onSaved={async (note) => { setNoteInvoice(null); notify(`ออก${note.noteType === "credit" ? "ใบลดหนี้" : "ใบเพิ่มหนี้"} ${note.number} แล้ว`); await refresh(); }} />
      )}

      {voidTarget && (
        <VoidModal target={voidTarget} onClose={() => setVoidTarget(null)}
          onConfirm={async (reason) => {
            const voider = { invoice: api.voidInvoice, receipt: api.voidReceipt, note: api.voidNote, delivery: api.voidDeliveryNote }[voidTarget.kind];
            const ok = await runAction(() => voider(voidTarget.id, reason), "ยกเลิกเอกสารแล้ว");
            if (ok) setVoidTarget(null);
          }} />
      )}

      {preview && (preview.type === "delivery"
        ? <DeliveryPreview data={preview.data} onClose={() => setPreview(null)} />
        : <DocumentPreview preview={preview} onClose={() => setPreview(null)} notify={notify} />)}
    </div>
  );
}

function LineEditor({ lines, setLines }) {
  const setDescription = (id, value) => {
    setLines((current) => current.map((l) => (l.id === id ? { ...l, description: value } : l)));
  };
  return (
    <div style={{ overflowX: "auto", marginBottom: 10 }}>
      <table style={{ width: "100%", minWidth: 640, borderCollapse: "collapse" }}>
        <thead>
          <tr style={{ textAlign: "left", borderBottom: "1px solid #e2e8f0" }}>
            <th>รายการ</th><th style={{ width: 80 }}>จำนวน</th><th style={{ width: 80 }}>หน่วย</th><th style={{ width: 110 }}>ราคา/หน่วย</th><th style={{ width: 90 }}>ส่วนลด %</th><th style={{ width: 110, textAlign: "right" }}>จำนวนเงิน</th><th />
          </tr>
        </thead>
        <tbody>
          {lines.map((line) => {
            const amounts = lineAmounts(line);
            const update = (patch) => setLines((current) => current.map((l) => (l.id === line.id ? { ...l, ...patch } : l)));
            return (
              <tr key={line.id} style={{ borderBottom: "1px solid #f1f5f9" }}>
                <td><input value={line.description} onChange={(e) => setDescription(line.id, e.target.value)} style={{ width: "100%" }} placeholder="รายละเอียดสินค้า" /></td>
                <td><input type="number" min={0} step="0.0001" value={line.qty} onChange={(e) => update({ qty: e.target.value })} style={{ width: "100%" }} /></td>
                <td><input value={line.unit} onChange={(e) => update({ unit: e.target.value })} style={{ width: "100%" }} /></td>
                <td><input type="number" min={0} step="0.0001" value={line.price} onChange={(e) => update({ price: e.target.value })} style={{ width: "100%" }} /></td>
                <td><input type="number" min={0} max={100} step="0.01" value={Array.isArray(line.discountSteps) && line.discountSteps.length ? line.discountSteps[0] : line.discount} onChange={(e) => update({ discount: e.target.value, discountSteps: [] })} style={{ width: "100%" }} /></td>
                <td style={{ textAlign: "right" }}>{money(amounts.net)}</td>
                <td><button className="icon-button" onClick={() => setLines((current) => current.filter((l) => l.id !== line.id))}><Trash2 size={16} /></button></td>
              </tr>
            );
          })}
          {!lines.length && <tr><td colSpan={7} style={{ textAlign: "center", padding: 18, color: "#94a3b8" }}>ยังไม่มีรายการ</td></tr>}
        </tbody>
      </table>
    </div>
  );
}

function TotalsPanel({ totals, vat, taxInclusive }) {
  return (
    <div style={{ background: "rgba(148,163,184,0.12)", borderRadius: 12, padding: 12, display: "grid", gap: 4 }}>
      <div style={{ display: "flex", justifyContent: "space-between" }}><span>รวมเงิน</span><strong>{money(totals.subtotal)}</strong></div>
      <div style={{ display: "flex", justifyContent: "space-between" }}><span>ส่วนลด</span><strong>{money(totals.discount)}</strong></div>
      <div style={{ display: "flex", justifyContent: "space-between" }}><span>ก่อน VAT</span><strong>{money(totals.beforeVat)}</strong></div>
      <div style={{ display: "flex", justifyContent: "space-between" }}><span>VAT {num(vat)}%{taxInclusive ? " (รวมในราคา)" : ""}</span><strong>{money(totals.vat)}</strong></div>
      <div style={{ display: "flex", justifyContent: "space-between", fontSize: 18, fontWeight: 700, borderTop: "1px solid rgba(148,163,184,0.4)", paddingTop: 6 }}><span>รวมทั้งสิ้น</span><strong>{money(totals.total)}</strong></div>
    </div>
  );
}

function InvoiceForm({ seed, notify, onClose, onSaved }) {
  const [customers, setCustomers] = useState([]);
  const [issuers, setIssuers] = useState([]);
  const [issuerId, setIssuerId] = useState("");
  const [customerId, setCustomerId] = useState(seed?.customerId || "");
  const [name, setName] = useState(seed?.name || "");
  const [taxId, setTaxId] = useState(seed?.taxId || "");
  const [address, setAddress] = useState(seed?.address || "");
  const [phone, setPhone] = useState(seed?.phone || "");
  const [contact, setContact] = useState(seed?.contact || "");
  const [invoiceDate, setInvoiceDate] = useState(todayIso());
  const [taxDate, setTaxDate] = useState("");
  const [dueDays, setDueDays] = useState(30);
  const [vat, setVat] = useState(seed?.vat ?? 7);
  const [taxInclusive, setTaxInclusive] = useState(seed?.taxInclusive || false);
  const [creditTerms] = useState(seed?.creditTerms || "");
  const [deliveryTerms] = useState(seed?.deliveryTerms || "");
  const [notes, setNotes] = useState(seed?.notes || "");
  const [lines, setLines] = useState(seed?.lines?.length ? seed.lines : []);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    (async () => {
      try {
        const [customerResult, issuerResult] = await Promise.all([api.customers(), api.issuerCompanies()]);
        setCustomers(customerResult.data);
        setIssuers(issuerResult.data);
        const preferred = issuerResult.data.find((issuer) => issuer.isDefault) || issuerResult.data[0];
        if (preferred) setIssuerId(preferred.id);
      } catch (error) { notify(error.message); }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const applyCustomer = (id) => {
    setCustomerId(id);
    const customer = customers.find((item) => item.id === id);
    if (customer) { setName(customer.name || ""); setTaxId(customer.taxId || ""); setAddress(customer.address || ""); setPhone(customer.phone || ""); setContact(customer.contact || ""); }
  };
  const addBlankLine = () => setLines((current) => [...current, { id: `m-${current.length}-${Date.now()}`, description: "", unit: "ชิ้น", qty: 1, price: 0, discountSteps: [], discount: 0 }]);
  const totals = useMemo(() => computeTotals(lines, vat, taxInclusive), [lines, vat, taxInclusive]);

  const save = async () => {
    if (!issuerId) return notify("กรุณาเลือกบริษัทผู้ออกเอกสาร");
    if (!customerId && !name.trim()) return notify("กรุณาเลือกหรือระบุลูกค้า");
    const validLines = lines.filter((line) => line.description.trim() && num(line.qty) > 0);
    if (!validLines.length) return notify("กรุณาเพิ่มรายการสินค้าอย่างน้อย 1 รายการ");
    setSaving(true);
    try {
      const { data } = await api.createInvoice({
        issuerCompanyId: issuerId,
        sourceQuotationId: seed?.sourceQuotationId || undefined,
        customer: { id: customerId || undefined, name: name.trim(), taxId: taxId || null, address: address || null, phone: phone || null, contact: contact || null, paymentTermsDays: Number(dueDays) || 0 },
        invoiceDate, taxDate: taxDate || null, dueDays: Number(dueDays) || 0, taxRate: String(vat), taxInclusive,
        creditTerms: creditTerms || null, deliveryTerms: deliveryTerms || null, notes: notes || null,
        lines: validLines.map((line) => ({ description: line.description.trim(), quantity: String(line.qty), unit: line.unit || "ชิ้น", unitPrice: String(line.price), discountSteps: lineDiscountSteps(line).map(String) })),
      });
      notify(`สร้างใบแจ้งหนี้ฉบับร่างแล้ว (ยอดรวม ${money(data.grandTotal)} บาท) กด "ออกเอกสาร" เพื่อออกเลขที่`);
      await onSaved(data);
    } catch (error) { notify(error.message); } finally { setSaving(false); }
  };

  return (
    <div style={overlayStyle} onClick={onClose}>
      <div style={cardStyle} onClick={(e) => e.stopPropagation()}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 12 }}>
          <h2 style={{ margin: 0, display: "flex", gap: 8, alignItems: "center" }}><ReceiptText size={20} /> สร้างใบแจ้งหนี้ {seed?.sourceLabel ? `(จาก ${seed.sourceLabel})` : ""}</h2>
          <button className="icon-button" onClick={onClose}><X size={20} /></button>
        </div>
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))", gap: 12, marginBottom: 12 }}>
          <label>บริษัทผู้ออกเอกสาร<select value={issuerId} onChange={(e) => setIssuerId(e.target.value)} style={{ width: "100%" }}>{issuers.map((issuer) => <option key={issuer.id} value={issuer.id}>{issuer.legalName}</option>)}</select></label>
          <label>ลูกค้า<select value={customerId} onChange={(e) => applyCustomer(e.target.value)} style={{ width: "100%" }}><option value="">— เลือกลูกค้า —</option>{customers.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}</select></label>
          <label>ชื่อผู้รับ (บนเอกสาร)<input value={name} onChange={(e) => setName(e.target.value)} style={{ width: "100%" }} /></label>
          <label>เลขประจำตัวผู้เสียภาษี<input value={taxId} onChange={(e) => setTaxId(e.target.value)} style={{ width: "100%" }} /></label>
          <label>ที่อยู่<input value={address} onChange={(e) => setAddress(e.target.value)} style={{ width: "100%" }} /></label>
          <label>ผู้ติดต่อ<input value={contact} onChange={(e) => setContact(e.target.value)} style={{ width: "100%" }} /></label>
          <label>วันที่ออก<input type="date" value={invoiceDate} onChange={(e) => setInvoiceDate(e.target.value)} style={{ width: "100%" }} /></label>
          <label>จุดความรับผิด VAT (tax point)<input type="date" value={taxDate} onChange={(e) => setTaxDate(e.target.value)} placeholder="เท่ากับวันที่ออก" title="ปล่อยว่างหากตรงกับวันที่ออก; ใช้กับบริการที่จุดความรับผิดเกิดเมื่อรับชำระ" style={{ width: "100%" }} /></label>
          <label>ครบกำหนดชำระ (วัน)<input type="number" min={0} max={365} value={dueDays} onChange={(e) => setDueDays(e.target.value)} style={{ width: "100%" }} /></label>
          <label>VAT (%)<input type="number" min={0} max={100} step="0.01" value={vat} onChange={(e) => setVat(e.target.value)} style={{ width: "100%" }} /></label>
          <label style={{ display: "flex", alignItems: "center", gap: 8, marginTop: 22 }}><input type="checkbox" checked={taxInclusive} onChange={(e) => setTaxInclusive(e.target.checked)} /> ราคารวม VAT แล้ว</label>
        </div>
        <LineEditor lines={lines} setLines={setLines} />
        <button className="icon-text" onClick={addBlankLine}><Plus size={16} /> เพิ่มรายการ</button>
        <div style={{ display: "grid", gridTemplateColumns: "1fr 260px", gap: 16, marginTop: 12, alignItems: "start" }}>
          <label>หมายเหตุ / เงื่อนไข<input value={notes} onChange={(e) => setNotes(e.target.value)} style={{ width: "100%" }} /></label>
          <TotalsPanel totals={totals} vat={vat} taxInclusive={taxInclusive} />
        </div>
        <div style={{ display: "flex", justifyContent: "flex-end", gap: 10, marginTop: 16 }}>
          <button className="secondary-button" onClick={onClose} disabled={saving}>ยกเลิก</button>
          <button className="primary-button" onClick={save} disabled={saving}>{saving ? "กำลังบันทึก..." : "บันทึกใบแจ้งหนี้"}</button>
        </div>
      </div>
    </div>
  );
}

function NoteForm({ invoice, notify, onClose, onSaved }) {
  const [noteType, setNoteType] = useState("credit");
  const [noteDate, setNoteDate] = useState(todayIso());
  const [reason, setReason] = useState("");
  const [vat] = useState(invoice.taxRate || 7);
  const [taxInclusive] = useState(false);
  const [lines, setLines] = useState([{ id: "n-0", description: "", unit: "ชิ้น", qty: 1, price: 0, discountSteps: [], discount: 0 }]);
  const [saving, setSaving] = useState(false);
  const totals = useMemo(() => computeTotals(lines, vat, taxInclusive), [lines, vat, taxInclusive]);

  const save = async () => {
    if (!reason.trim()) return notify("กรุณาระบุเหตุผลการออกเอกสาร");
    const validLines = lines.filter((line) => line.description.trim() && num(line.qty) > 0);
    if (!validLines.length) return notify("กรุณาเพิ่มรายการอย่างน้อย 1 รายการ");
    setSaving(true);
    try {
      const { data } = await api.createNote({
        invoiceId: invoice.id, noteType, noteDate, reason: reason.trim(), taxRate: String(vat), taxInclusive,
        lines: validLines.map((line) => ({ description: line.description.trim(), quantity: String(line.qty), unit: line.unit || "ชิ้น", unitPrice: String(line.price), discountSteps: lineDiscountSteps(line).map(String) })),
      });
      await onSaved(data);
    } catch (error) { notify(error.message); } finally { setSaving(false); }
  };

  return (
    <div style={overlayStyle} onClick={onClose}>
      <div style={cardStyle} onClick={(e) => e.stopPropagation()}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 12 }}>
          <h2 style={{ margin: 0, display: "flex", gap: 8, alignItems: "center" }}>{noteType === "credit" ? <FileMinus size={20} /> : <FilePlus size={20} />} ออกใบลดหนี้ / ใบเพิ่มหนี้</h2>
          <button className="icon-button" onClick={onClose}><X size={20} /></button>
        </div>
        <p style={{ marginTop: 0 }}>อ้างอิงใบกำกับภาษี <strong>{invoice.number}</strong> · ยอดรวม {money(invoice.grandTotal)} บาท</p>
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(200px, 1fr))", gap: 12, marginBottom: 12 }}>
          <label>ประเภทเอกสาร<select value={noteType} onChange={(e) => setNoteType(e.target.value)} style={{ width: "100%" }}><option value="credit">ใบลดหนี้ (ลดยอด)</option><option value="debit">ใบเพิ่มหนี้ (เพิ่มยอด)</option></select></label>
          <label>วันที่<input type="date" value={noteDate} onChange={(e) => setNoteDate(e.target.value)} style={{ width: "100%" }} /></label>
          <label>VAT (%)<input value={vat} readOnly style={{ width: "100%", background: "rgba(148,163,184,0.15)" }} /></label>
        </div>
        <label style={{ display: "block", marginBottom: 10 }}>เหตุผลการออกเอกสาร (บังคับ)<input value={reason} onChange={(e) => setReason(e.target.value)} style={{ width: "100%" }} placeholder="เช่น รับคืนสินค้า / ปรับลดราคา / คิดค่าบริการเพิ่ม" /></label>
        <LineEditor lines={lines} setLines={setLines} />
        <button className="icon-text" onClick={() => setLines((c) => [...c, { id: `n-${c.length}-${Date.now()}`, description: "", unit: "ชิ้น", qty: 1, price: 0, discountSteps: [], discount: 0 }])}><Plus size={16} /> เพิ่มรายการ</button>
        <div style={{ display: "grid", gridTemplateColumns: "1fr 260px", gap: 16, marginTop: 12, alignItems: "start" }}>
          <p style={{ color: "#64748b" }}>{noteType === "credit" ? "ยอดนี้จะลดยอดหนี้คงค้างของใบกำกับภาษี" : "ยอดนี้จะเพิ่มยอดหนี้คงค้างของใบกำกับภาษี"}</p>
          <TotalsPanel totals={totals} vat={vat} taxInclusive={taxInclusive} />
        </div>
        <div style={{ display: "flex", justifyContent: "flex-end", gap: 10, marginTop: 16 }}>
          <button className="secondary-button" onClick={onClose} disabled={saving}>ยกเลิก</button>
          <button className="primary-button" onClick={save} disabled={saving}>{saving ? "กำลังบันทึก..." : "ออกเอกสาร"}</button>
        </div>
      </div>
    </div>
  );
}

function RecordPaymentModal({ invoice, notify, onClose, onSaved }) {
  const [receiptDate, setReceiptDate] = useState(todayIso());
  const [appliedAmount, setAppliedAmount] = useState(invoice.outstanding);
  const [withholding, setWithholding] = useState(0);
  const [paymentMethod, setPaymentMethod] = useState("transfer");
  const [reference, setReference] = useState("");
  const [note, setNote] = useState("");
  const [saving, setSaving] = useState(false);
  const net = satang(num(appliedAmount) - num(withholding));

  const save = async () => {
    if (num(appliedAmount) <= 0) return notify("กรุณาระบุยอดรับชำระ");
    if (num(appliedAmount) > invoice.outstanding + 0.0001) return notify(`ยอดรับชำระเกินยอดคงค้าง (${money(invoice.outstanding)} บาท)`);
    setSaving(true);
    try {
      const { data } = await api.createReceipt({ invoiceId: invoice.id, receiptDate, appliedAmount: String(appliedAmount), withholdingTaxAmount: String(withholding || 0), paymentMethod, paymentReference: reference || null, note: note || null });
      await onSaved(data);
    } catch (error) { notify(error.message); } finally { setSaving(false); }
  };

  return (
    <div style={overlayStyle} onClick={onClose}>
      <div style={{ ...cardStyle, width: "min(520px, 100%)" }} onClick={(e) => e.stopPropagation()}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 12 }}>
          <h2 style={{ margin: 0, display: "flex", gap: 8, alignItems: "center" }}><HandCoins size={20} /> รับชำระเงิน</h2>
          <button className="icon-button" onClick={onClose}><X size={20} /></button>
        </div>
        <p style={{ marginTop: 0 }}>ใบแจ้งหนี้ <strong>{invoice.number}</strong> · ยอดรวม {money(invoice.grandTotal)} · คงค้าง <strong style={{ color: "#d97706" }}>{money(invoice.outstanding)}</strong></p>
        <div style={{ display: "grid", gap: 10 }}>
          <label>วันที่รับชำระ<input type="date" value={receiptDate} onChange={(e) => setReceiptDate(e.target.value)} style={{ width: "100%" }} /></label>
          <label>ยอดที่รับชำระ (บาท)<input type="number" min={0} step="0.01" value={appliedAmount} onChange={(e) => setAppliedAmount(e.target.value)} style={{ width: "100%" }} /></label>
          <label>ภาษีหัก ณ ที่จ่าย (บาท)<input type="number" min={0} step="0.01" value={withholding} onChange={(e) => setWithholding(e.target.value)} style={{ width: "100%" }} /></label>
          <label>ช่องทาง<select value={paymentMethod} onChange={(e) => setPaymentMethod(e.target.value)} style={{ width: "100%" }}>{Object.entries(paymentMethodThai).map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select></label>
          <label>อ้างอิง (เลขที่โอน/เช็ค)<input value={reference} onChange={(e) => setReference(e.target.value)} style={{ width: "100%" }} /></label>
          <label>หมายเหตุ<input value={note} onChange={(e) => setNote(e.target.value)} style={{ width: "100%" }} /></label>
          <div style={{ display: "flex", justifyContent: "space-between", fontWeight: 700, fontSize: 16, background: "rgba(22,163,74,0.1)", padding: 10, borderRadius: 10 }}><span>เงินสดสุทธิที่รับ</span><span>{money(net)}</span></div>
        </div>
        <div style={{ display: "flex", justifyContent: "flex-end", gap: 10, marginTop: 16 }}>
          <button className="secondary-button" onClick={onClose} disabled={saving}>ยกเลิก</button>
          <button className="primary-button" onClick={save} disabled={saving}>{saving ? "กำลังบันทึก..." : "ออกใบเสร็จรับเงิน"}</button>
        </div>
      </div>
    </div>
  );
}

function VoidModal({ target, onClose, onConfirm }) {
  const [reason, setReason] = useState("");
  const [saving, setSaving] = useState(false);
  return (
    <div style={overlayStyle} onClick={onClose}>
      <div style={{ ...cardStyle, width: "min(480px, 100%)" }} onClick={(e) => e.stopPropagation()}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 12 }}>
          <h2 style={{ margin: 0, display: "flex", gap: 8, alignItems: "center" }}><Ban size={20} /> ยกเลิกเอกสาร {target.label}</h2>
          <button className="icon-button" onClick={onClose}><X size={20} /></button>
        </div>
        <p style={{ marginTop: 0, color: "#64748b" }}>เอกสารที่ยกเลิกจะยังคงเลขที่ไว้เพื่อการตรวจสอบ กรุณาระบุเหตุผล</p>
        <textarea value={reason} onChange={(e) => setReason(e.target.value)} rows={3} style={{ width: "100%" }} placeholder="เหตุผลการยกเลิก" />
        <div style={{ display: "flex", justifyContent: "flex-end", gap: 10, marginTop: 12 }}>
          <button className="secondary-button" onClick={onClose} disabled={saving}>ปิด</button>
          <button className="primary-button" style={{ background: "#dc2626" }} disabled={saving || !reason.trim()} onClick={async () => { setSaving(true); await onConfirm(reason.trim()); setSaving(false); }}>ยืนยันยกเลิก</button>
        </div>
      </div>
    </div>
  );
}

function DeliveryForm({ invoice, notify, onClose, onSaved }) {
  const [customers, setCustomers] = useState([]);
  const [issuers, setIssuers] = useState([]);
  const [issuerId, setIssuerId] = useState("");
  const [customerId, setCustomerId] = useState("");
  const [name, setName] = useState("");
  const [deliveryDate, setDeliveryDate] = useState(todayIso());
  const [recipientName, setRecipientName] = useState("");
  const [vehicleNote, setVehicleNote] = useState("");
  const [invoiceId, setInvoiceId] = useState(invoice?.id || null);
  const [lines, setLines] = useState([{ id: "d-0", productId: null, description: "", qty: 1, unit: "ชิ้น" }]);
  const [productSearch, setProductSearch] = useState("");
  const [results, setResults] = useState([]);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    (async () => {
      try {
        const [cr, ir] = await Promise.all([api.customers(), api.issuerCompanies()]);
        setCustomers(cr.data); setIssuers(ir.data);
        const pref = ir.data.find((i) => i.isDefault) || ir.data[0];
        if (pref) setIssuerId(pref.id);
        if (invoice?.id) {
          const { data } = await api.invoice(invoice.id);
          setInvoiceId(invoice.id);
          setCustomerId(data.customer_id); setName(data.customer?.name || data.customer_snapshot?.name || "");
          setLines((data.lines || []).map((li, idx) => ({ id: `iv-${idx}`, productId: li.product_id || null, description: li.description, qty: num(li.quantity), unit: li.unit })));
        }
      } catch (e) { notify(e.message); }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const applyCustomer = (id) => { setCustomerId(id); const c = customers.find((x) => x.id === id); if (c) setName(c.name || ""); };
  const searchProducts = async (v) => { setProductSearch(v); if (v.trim().length < 2) { setResults([]); return; } try { setResults((await api.searchProducts(v.trim())).data.slice(0, 8)); } catch { setResults([]); } };
  const addProduct = (p) => { setLines((c) => [...c, { id: `p-${p.id}-${c.length}`, productId: p.id, description: p.name, qty: 1, unit: p.unit }]); setProductSearch(""); setResults([]); };
  const update = (id, patch) => setLines((c) => c.map((l) => (l.id === id ? { ...l, ...patch } : l)));

  const save = async () => {
    if (!issuerId) return notify("เลือกบริษัทผู้ออกเอกสาร");
    if (!customerId && !name.trim()) return notify("เลือกลูกค้า");
    const valid = lines.filter((l) => l.description.trim() && num(l.qty) > 0);
    if (!valid.length) return notify("เพิ่มรายการอย่างน้อย 1 รายการ");
    setSaving(true);
    try {
      await api.createDeliveryNote({
        issuerCompanyId: issuerId, invoiceId: invoiceId || undefined,
        customer: { id: customerId || undefined, name: name.trim() }, deliveryDate, recipientName: recipientName || null, vehicleNote: vehicleNote || null,
        lines: valid.map((l) => ({ productId: l.productId || undefined, description: l.description.trim(), quantity: String(l.qty), unit: l.unit || "ชิ้น" })),
      });
      notify("ออกใบส่งของแล้ว");
      await onSaved();
    } catch (e) { notify(e.message); } finally { setSaving(false); }
  };

  return (
    <div style={overlayStyle} onClick={onClose}><div style={cardStyle} onClick={(e) => e.stopPropagation()}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 12 }}><h2 style={{ margin: 0, display: "flex", gap: 8, alignItems: "center" }}><Truck size={20} /> สร้างใบส่งของ</h2><button className="icon-button" onClick={onClose}><X size={20} /></button></div>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit,minmax(200px,1fr))", gap: 12, marginBottom: 10 }}>
        <label>ผู้ออกเอกสาร<select value={issuerId} onChange={(e) => setIssuerId(e.target.value)} style={{ width: "100%" }}>{issuers.map((i) => <option key={i.id} value={i.id}>{i.legalName}</option>)}</select></label>
        <label>ลูกค้า<select value={customerId} onChange={(e) => applyCustomer(e.target.value)} style={{ width: "100%" }}><option value="">— เลือก —</option>{customers.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}</select></label>
        <label>วันที่ส่ง<input type="date" value={deliveryDate} onChange={(e) => setDeliveryDate(e.target.value)} style={{ width: "100%" }} /></label>
        <label>ผู้รับสินค้า<input value={recipientName} onChange={(e) => setRecipientName(e.target.value)} style={{ width: "100%" }} /></label>
        <label>ทะเบียนรถ/หมายเหตุ<input value={vehicleNote} onChange={(e) => setVehicleNote(e.target.value)} style={{ width: "100%" }} /></label>
      </div>
      <div style={{ position: "relative", marginBottom: 8 }}>
        <label className="search-input" style={{ width: "100%" }}><Search size={18} /><input value={productSearch} onChange={(e) => searchProducts(e.target.value)} placeholder="ค้นหาสินค้าเพื่อเพิ่ม (ตัดสต๊อก)" /></label>
        {results.length > 0 && <div style={{ position: "absolute", zIndex: 5, background: "#fff", color: "#0f172a", border: "1px solid #e2e8f0", borderRadius: 10, width: "100%", maxHeight: 200, overflowY: "auto" }}>{results.map((p) => <button key={p.id} style={{ display: "block", width: "100%", textAlign: "left", padding: "8px 12px", border: "none", background: "none", cursor: "pointer" }} onClick={() => addProduct(p)}>{p.name}{p.trackStock ? ` · คงเหลือ ${p.stockOnHand}` : ""}</button>)}</div>}
      </div>
      <div style={{ overflowX: "auto", marginBottom: 8 }}>
        <table style={{ width: "100%", minWidth: 480, borderCollapse: "collapse" }}>
          <thead><tr style={{ textAlign: "left", borderBottom: "1px solid #e2e8f0" }}><th>รายการ</th><th style={{ width: 90 }}>จำนวน</th><th style={{ width: 90 }}>หน่วย</th><th /></tr></thead>
          <tbody>
            {lines.map((l) => (
              <tr key={l.id} style={{ borderBottom: "1px solid #f1f5f9" }}>
                <td><input value={l.description} onChange={(e) => update(l.id, { description: e.target.value })} style={{ width: "100%" }} /></td>
                <td><input type="number" min={0} step="0.0001" value={l.qty} onChange={(e) => update(l.id, { qty: e.target.value })} style={{ width: "100%" }} /></td>
                <td><input value={l.unit} onChange={(e) => update(l.id, { unit: e.target.value })} style={{ width: "100%" }} /></td>
                <td><button className="icon-button" onClick={() => setLines((c) => c.filter((x) => x.id !== l.id))}><Trash2 size={16} /></button></td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <button className="icon-text" onClick={() => setLines((c) => [...c, { id: `m-${c.length}-${Date.now()}`, productId: null, description: "", qty: 1, unit: "ชิ้น" }])}><Plus size={16} /> เพิ่มรายการ</button>
      <div style={{ display: "flex", justifyContent: "flex-end", gap: 10, marginTop: 14 }}><button className="secondary-button" onClick={onClose} disabled={saving}>ยกเลิก</button><button className="primary-button" onClick={save} disabled={saving}>{saving ? "กำลังบันทึก..." : "ออกใบส่งของ"}</button></div>
    </div></div>
  );
}

function RecurringForm({ notify, onClose, onSaved }) {
  const [customers, setCustomers] = useState([]);
  const [issuers, setIssuers] = useState([]);
  const [issuerId, setIssuerId] = useState("");
  const [name, setName] = useState("");
  const [customerId, setCustomerId] = useState("");
  const [interval, setInterval] = useState("monthly");
  const [startDate, setStartDate] = useState(todayIso());
  const [dueDays, setDueDays] = useState(30);
  const [vat, setVat] = useState(7);
  const [lines, setLines] = useState([{ id: "r-0", description: "", unit: "เดือน", qty: 1, price: 0, discountSteps: [], discount: 0 }]);
  const [saving, setSaving] = useState(false);
  useEffect(() => { (async () => { try { const [cr, ir] = await Promise.all([api.customers(), api.issuerCompanies()]); setCustomers(cr.data); setIssuers(ir.data); const p = ir.data.find((i) => i.isDefault) || ir.data[0]; if (p) setIssuerId(p.id); } catch (e) { notify(e.message); } })(); /* eslint-disable-next-line */ }, []);
  const totals = useMemo(() => computeTotals(lines, vat, false), [lines, vat]);
  const save = async () => {
    if (!name.trim()) return notify("ตั้งชื่อรายการ");
    if (!customerId) return notify("เลือกลูกค้า");
    const valid = lines.filter((l) => l.description.trim() && num(l.qty) > 0);
    if (!valid.length) return notify("เพิ่มรายการอย่างน้อย 1 รายการ");
    setSaving(true);
    try {
      await api.createRecurringInvoice({ name: name.trim(), issuerCompanyId: issuerId, customerId, taxRate: String(vat), taxInclusive: false, dueDays: Number(dueDays), interval, startDate, lines: valid.map((l) => ({ description: l.description.trim(), quantity: String(l.qty), unit: l.unit || "หน่วย", unitPrice: String(l.price), discountSteps: lineDiscountSteps(l).map(String) })) });
      notify("สร้างรายการตั้งเวลาแล้ว");
      await onSaved();
    } catch (e) { notify(e.message); } finally { setSaving(false); }
  };
  return (
    <div style={overlayStyle} onClick={onClose}><div style={cardStyle} onClick={(e) => e.stopPropagation()}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 12 }}><h2 style={{ margin: 0, display: "flex", gap: 8, alignItems: "center" }}><Repeat size={20} /> รายการตั้งเวลาออกใบแจ้งหนี้</h2><button className="icon-button" onClick={onClose}><X size={20} /></button></div>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit,minmax(200px,1fr))", gap: 12, marginBottom: 10 }}>
        <label>ชื่อรายการ<input value={name} onChange={(e) => setName(e.target.value)} style={{ width: "100%" }} /></label>
        <label>ผู้ออกเอกสาร<select value={issuerId} onChange={(e) => setIssuerId(e.target.value)} style={{ width: "100%" }}>{issuers.map((i) => <option key={i.id} value={i.id}>{i.legalName}</option>)}</select></label>
        <label>ลูกค้า<select value={customerId} onChange={(e) => setCustomerId(e.target.value)} style={{ width: "100%" }}><option value="">— เลือก —</option>{customers.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}</select></label>
        <label>รอบ<select value={interval} onChange={(e) => setInterval(e.target.value)} style={{ width: "100%" }}><option value="monthly">รายเดือน</option><option value="quarterly">ราย 3 เดือน</option><option value="yearly">รายปี</option></select></label>
        <label>เริ่มรอบแรก<input type="date" value={startDate} onChange={(e) => setStartDate(e.target.value)} style={{ width: "100%" }} /></label>
        <label>ครบกำหนด (วัน)<input type="number" value={dueDays} onChange={(e) => setDueDays(e.target.value)} style={{ width: "100%" }} /></label>
        <label>VAT %<input type="number" value={vat} onChange={(e) => setVat(e.target.value)} style={{ width: "100%" }} /></label>
      </div>
      <LineEditor lines={lines} setLines={setLines} />
      <button className="icon-text" onClick={() => setLines((c) => [...c, { id: `r-${c.length}-${Date.now()}`, description: "", unit: "หน่วย", qty: 1, price: 0, discountSteps: [], discount: 0 }])}><Plus size={16} /> เพิ่มรายการ</button>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginTop: 12 }}>
        <span>รวมต่อรอบ: <strong>{money(totals.total)}</strong> บาท</span>
        <div style={{ display: "flex", gap: 10 }}><button className="secondary-button" onClick={onClose} disabled={saving}>ยกเลิก</button><button className="primary-button" onClick={save} disabled={saving}>บันทึก</button></div>
      </div>
    </div></div>
  );
}

function DeliveryPreview({ data, onClose }) {
  const paperRef = useRef(null);
  const issuer = data.issuer_snapshot || {};
  const customer = data.customer || data.customer_snapshot || {};
  return (
    <div style={{ ...overlayStyle, zIndex: 70 }} onClick={onClose}><div style={{ ...cardStyle, width: "min(880px,100%)", padding: 0 }} onClick={(e) => e.stopPropagation()}>
      <div style={{ display: "flex", justifyContent: "space-between", padding: "12px 16px", borderBottom: "1px solid #e2e8f0" }}><strong>ใบส่งของ {data.delivery_number}</strong><div style={{ display: "flex", gap: 8 }}><button className="icon-text" onClick={() => window.print()}><Printer size={16} /> พิมพ์</button><button className="icon-button" onClick={onClose}><X size={20} /></button></div></div>
      <div style={{ maxHeight: "78vh", overflowY: "auto", background: "#f1f5f9", padding: 16 }}>
        <div className="quotation-document printable-area" data-pdf-document ref={paperRef} style={{ "--paper-page-count": 1 }}>
          <section className="quotation-paper quotation-page first-page" data-pdf-page>
            <div className="paper-topline" />
            <header className="paper-header">
              <div className="paper-brand">{issuer.logoData && <img src={issuer.logoData} alt={issuer.legalName} />}<div><strong>{issuer.legalName}</strong>{issuer.address && <span>{issuer.address}</span>}{issuer.phone && <span>โทร. {issuer.phone}</span>}</div></div>
              <div className="paper-title"><h1>ใบส่งของ</h1><strong>DELIVERY NOTE</strong><span>เลขที่ {data.delivery_number}</span><span>วันที่ {thaiDate(data.delivery_date)}</span>{data.invoice_snapshot?.invoiceNumber && <span>อ้างอิงใบแจ้งหนี้ {data.invoice_snapshot.invoiceNumber}</span>}</div>
            </header>
            <section className="paper-customer">
              <div><span>ผู้รับสินค้า / Deliver to</span><strong>{customer.name || "-"}</strong><p>{customer.address || "-"}</p></div>
              <div><p><b>ผู้รับ</b> {data.recipient_name || "-"}</p><p><b>ทะเบียนรถ/หมายเหตุ</b> {data.vehicle_note || "-"}</p></div>
            </section>
            <table className="paper-table">
              <thead><tr><th>ลำดับ</th><th>รายการ</th><th>จำนวน</th><th>หน่วย</th></tr></thead>
              <tbody>{(data.lines || []).map((l, i) => <tr key={l.id || i}><td>{i + 1}</td><td>{l.description}</td><td>{Number(l.quantity).toLocaleString("th-TH")}</td><td>{l.unit}</td></tr>)}</tbody>
            </table>
            <footer className="paper-signatures" style={{ marginTop: 24 }}>
              <div><span>ลงชื่อ ..................... ผู้ส่งสินค้า</span><strong>( {data.sales_person_name || "................"} )</strong></div>
              <div><span>ลงชื่อ ..................... ผู้รับสินค้า</span><strong>( ..................... )</strong><small>วันที่ ....../....../......</small></div>
            </footer>
            <div className="paper-footer"><span>{issuer.quotationFooter || issuer.legalName}</span></div>
          </section>
        </div>
      </div>
    </div></div>
  );
}

function DocumentPreview({ preview, onClose, notify }) {
  const paperRef = useRef(null);
  const [exporting, setExporting] = useState(false);
  const { type, data } = preview;
  const issuer = data.issuer_snapshot || {};
  const customer = data.customer || data.customer_snapshot || {};
  const summary = data.summary || {};
  const invoiceSnap = data.invoice_snapshot || {};

  const config = {
    invoice: { title: ["ใบแจ้งหนี้ / ใบกำกับภาษี", "INVOICE / TAX INVOICE"], number: data.invoice_number, date: data.invoice_date, logKey: "invoice", label: data.invoice_number || "INVOICE" },
    note: { title: [data.note_type === "credit" ? "ใบลดหนี้" : "ใบเพิ่มหนี้", data.note_type === "credit" ? "CREDIT NOTE" : "DEBIT NOTE"], number: data.note_number, date: data.note_date, logKey: "note", label: data.note_number || "NOTE" },
    receipt: { title: ["ใบเสร็จรับเงิน", "RECEIPT"], number: data.receipt_number, date: data.receipt_date, logKey: "receipt", label: data.receipt_number || "RECEIPT" },
  }[type];

  const lineRows = (data.lines || []).map((line, index) => ({
    no: index + 1, description: line.description, qty: Number(line.quantity).toLocaleString("th-TH"), unit: line.unit,
    price: money(line.unit_price), discount: formatDiscountSteps(line.discount_steps) || "-",
    amount: money(line.line_total ?? satang(num(line.gross_amount) - num(line.discount_amount))),
  }));
  const pages = type === "receipt" ? [[]] : paginateRows(lineRows);

  const exportPdf = async () => {
    if (!paperRef.current) return;
    setExporting(true);
    try {
      const filename = quotationPdfFilename(config.label).replace("Quotation", type === "invoice" ? "Invoice" : type === "note" ? "Note" : "Receipt");
      const file = await createQuotationPdf(paperRef.current, filename);
      const base64 = await pdfFileToBase64(file);
      const { data: download } = await api.createPdfDownload({ filename, base64 });
      const logger = type === "invoice" ? api.logInvoiceEvent : type === "receipt" ? api.logReceiptEvent : api.logNoteEvent;
      logger(data.id, "print_or_save_pdf").catch(() => {});
      window.location.href = download.url;
    } catch (error) { notify?.(`สร้าง PDF ไม่สำเร็จ: ${error.message}`); } finally { setExporting(false); }
  };

  const CustomerBlock = () => (
    <section className="paper-customer">
      <div><span>{type === "receipt" ? "ได้รับเงินจาก / Received from" : "ลูกค้า / Customer"}</span><strong>{customer.name || "-"}</strong><p>{customer.address || "-"}</p></div>
      <div>
        <p><b>เลขประจำตัวผู้เสียภาษี</b> {customer.taxId || customer.tax_id || "-"}</p>
        <p><b>ผู้ติดต่อ</b> {customer.contact || customer.contact_name || "-"}</p>
        <p><b>โทร.</b> {customer.phone || "-"}</p>
      </div>
    </section>
  );

  const Totals = ({ subtotal, discountTotal, taxRate, taxTotal, taxInclusive, grandTotal, shippingAmount }) => (
    <section className="paper-totals">
      <div><span>รวมเงิน</span><strong>{money(subtotal)}</strong></div>
      <div><span>ส่วนลด</span><strong>{money(discountTotal)}</strong></div>
      {shippingAmount > 0 && <div><span>ค่าขนส่ง</span><strong>{money(shippingAmount)}</strong></div>}
      <div><span>VAT {taxRate}%{taxInclusive ? " (รวมในราคา)" : ""}</span><strong>{money(taxTotal)}</strong></div>
      <div className="paper-grand"><span>รวมเงินทั้งสิ้น</span><strong>{money(grandTotal)}</strong></div>
    </section>
  );

  return (
    <div style={{ ...overlayStyle, zIndex: 70 }} onClick={onClose}>
      <div style={{ ...cardStyle, width: "min(880px, 100%)", padding: 0 }} onClick={(e) => e.stopPropagation()}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", padding: "12px 16px", borderBottom: "1px solid #e2e8f0" }}>
          <strong>{config.title[0]} {config.number || ""}</strong>
          <div style={{ display: "flex", gap: 8 }}>
            <button className="icon-text" onClick={exportPdf} disabled={exporting}><FileDown size={16} /> {exporting ? "กำลังสร้าง..." : "ดาวน์โหลด PDF"}</button>
            <button className="icon-text" onClick={() => window.print()}><Printer size={16} /> พิมพ์</button>
            <button className="icon-button" onClick={onClose}><X size={20} /></button>
          </div>
        </div>
        <div style={{ maxHeight: "78vh", overflowY: "auto", background: "#f1f5f9", padding: 16 }}>
          <div className="quotation-document printable-area" data-pdf-document ref={paperRef} style={{ "--paper-page-count": pages.length }}>
            {pages.map((pageLines, pageIndex) => {
              const isFirst = pageIndex === 0;
              const isLast = pageIndex === pages.length - 1;
              return (
                <section className={`quotation-paper quotation-page${isFirst ? " first-page" : " continuation-page"}`} data-pdf-page key={pageIndex}>
                  <div className="paper-topline" />
                  <header className="paper-header">
                    <div className="paper-brand">
                      {issuer.logoData && <img src={issuer.logoData} alt={issuer.legalName} />}
                      <div>
                        <strong>{issuer.legalName}</strong>
                        {issuer.branchName && <span>{issuer.branchName}</span>}
                        {issuer.address && <span>{issuer.address}</span>}
                        {issuer.taxId && <span>เลขประจำตัวผู้เสียภาษี {issuer.taxId}</span>}
                        {issuer.phone && <span>โทร. {issuer.phone}</span>}
                      </div>
                    </div>
                    <div className="paper-title">
                      <h1>{config.title[0]}</h1><strong>{config.title[1]}</strong>
                      <span>เลขที่ {config.number || "(ฉบับร่าง)"}</span>
                      <span>วันที่ {thaiDate(config.date)}</span>
                      {type === "invoice" && data.due_date && <span>ครบกำหนด {thaiDate(data.due_date)}</span>}
                      {(type === "receipt" || type === "note") && invoiceSnap.invoiceNumber && <span>อ้างอิงใบกำกับภาษี {invoiceSnap.invoiceNumber}</span>}
                      {pages.length > 1 && <span>หน้า {pageIndex + 1}/{pages.length}</span>}
                    </div>
                  </header>

                  {isFirst && <CustomerBlock />}
                  {isFirst && type === "note" && <p className="paper-intro">เหตุผล: {data.reason}</p>}

                  {type !== "receipt" && (
                    <table className="paper-table">
                      <thead><tr><th>ลำดับ</th><th>รายการ</th><th>จำนวน</th><th>หน่วย</th><th>ราคา/หน่วย</th><th>ส่วนลด</th><th>จำนวนเงิน</th></tr></thead>
                      <tbody>
                        {pageLines.map((row) => (
                          <tr key={row.no}><td>{row.no}</td><td>{row.description}</td><td>{row.qty}</td><td>{row.unit}</td><td>{row.price}</td><td>{row.discount}</td><td>{row.amount}</td></tr>
                        ))}
                      </tbody>
                    </table>
                  )}

                  {type === "receipt" && isFirst && (
                    <table className="paper-table">
                      <thead><tr><th>รายการ</th><th>จำนวนเงิน</th></tr></thead>
                      <tbody>
                        <tr><td>ชำระตามใบกำกับภาษีเลขที่ {invoiceSnap.invoiceNumber || "-"}</td><td>{money(summary.appliedAmount)}</td></tr>
                        {summary.withholdingTaxAmount > 0 && <tr><td>หัก ภาษี ณ ที่จ่าย</td><td>-{money(summary.withholdingTaxAmount)}</td></tr>}
                      </tbody>
                    </table>
                  )}

                  {isLast && (
                    <div className="paper-closing">
                      <div className="paper-bottom">
                        <section className="paper-notes">
                          {type === "invoice" && <><h3>หมายเหตุ / Remarks</h3>{[data.credit_terms, data.delivery_terms, data.notes].filter(Boolean).map((t, i) => <p key={i}>{i + 1}. {t}</p>)}{summary.outstanding > 0 && <p>ยอดคงค้าง {money(summary.outstanding)} บาท</p>}{data.promptPay && <p style={{ marginTop: 6 }}><strong>ชำระผ่าน PromptPay</strong> {data.promptPay.promptpayId} · ยอด {money(data.promptPay.amount)} บาท (สแกน/โอนผ่านแอปธนาคาร)</p>}</>}
                          {type === "note" && <><h3>เหตุผลการออกเอกสาร</h3><p>{data.reason}</p><p>อ้างอิงใบกำกับภาษีเลขที่ {invoiceSnap.invoiceNumber} มูลค่า {money(invoiceSnap.grandTotal)} บาท</p></>}
                          {type === "receipt" && <><h3>รายละเอียดการรับชำระ</h3><p>ช่องทาง: {paymentMethodThai[data.payment_method] || data.payment_method}</p>{data.payment_reference && <p>อ้างอิง: {data.payment_reference}</p>}{data.note && <p>หมายเหตุ: {data.note}</p>}</>}
                        </section>
                        {type === "receipt" ? (
                          <section className="paper-totals">
                            <div><span>ยอดที่รับชำระ</span><strong>{money(summary.appliedAmount)}</strong></div>
                            <div><span>ภาษีหัก ณ ที่จ่าย</span><strong>{money(summary.withholdingTaxAmount)}</strong></div>
                            <div className="paper-grand"><span>รับเงินสุทธิ</span><strong>{money(summary.netAmount)}</strong></div>
                          </section>
                        ) : (
                          <Totals subtotal={summary.subtotal} discountTotal={summary.discountTotal} taxRate={summary.taxRate} taxTotal={summary.taxTotal} taxInclusive={summary.taxInclusive} grandTotal={summary.grandTotal} shippingAmount={summary.shippingAmount || 0} />
                        )}
                      </div>
                      <div className="paper-baht">({bahtText(type === "receipt" ? summary.netAmount : summary.grandTotal)})</div>
                      <footer className="paper-signatures">
                        <div><span>ลงชื่อ ..................... {type === "receipt" ? "ผู้รับเงิน" : "ผู้มีอำนาจลงนาม"}</span><strong>( {data.sales_person_name || "................"} )</strong><small>{data.sales_person_title || ""}</small></div>
                        <div><span>ลงชื่อ ..................... {type === "receipt" ? "ผู้จ่ายเงิน" : "ผู้รับเอกสาร"}</span><strong>( ..................... )</strong><small>วันที่ ....../....../......</small></div>
                      </footer>
                    </div>
                  )}
                  <div className="paper-footer"><span>{issuer.quotationFooter || issuer.legalName}</span>{pages.length > 1 && <span>หน้า {pageIndex + 1}/{pages.length}</span>}</div>
                </section>
              );
            })}
          </div>
        </div>
      </div>
    </div>
  );
}
