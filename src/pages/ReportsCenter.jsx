import { useEffect, useMemo, useState } from "react";
import { BarChart3, FileSpreadsheet, RefreshCw, TrendingUp, AlertTriangle, Wallet, FileText } from "lucide-react";
import { api } from "../api";
import { money, thaiDate, dateInput } from "../utils";

const firstOfMonth = () => {
  const now = new Date();
  return dateInput(new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)));
};

const Card = ({ icon: Icon, label, value, tone = "#2563eb", sub }) => (
  <div style={{ background: "var(--surface,#fff)", border: "1px solid rgba(148,163,184,0.25)", borderRadius: 14, padding: 16, display: "flex", flexDirection: "column", gap: 6, minWidth: 180, flex: 1 }}>
    <div style={{ display: "flex", alignItems: "center", gap: 8, color: tone }}><Icon size={18} /><span style={{ fontSize: 13, color: "#64748b" }}>{label}</span></div>
    <strong style={{ fontSize: 22 }}>{value}</strong>
    {sub && <span style={{ fontSize: 12, color: "#94a3b8" }}>{sub}</span>}
  </div>
);

const bucketLabels = {
  current: "ยังไม่ถึงกำหนด",
  d1_30: "เกิน 1-30 วัน",
  d31_60: "เกิน 31-60 วัน",
  d61_90: "เกิน 61-90 วัน",
  d90_plus: "เกิน 90 วัน",
};

export default function ReportsCenter({ notify, backendOnline }) {
  const [tab, setTab] = useState("dashboard");
  const [dashboard, setDashboard] = useState(null);
  const [aging, setAging] = useState(null);
  const [vat, setVat] = useState(null);
  const [netVat, setNetVat] = useState(null);
  const [inputVat, setInputVat] = useState(null);
  const [analytics, setAnalytics] = useState(null);
  const [lowStock, setLowStock] = useState(null);
  const [cashflow, setCashflow] = useState(null);
  const [apAging, setApAging] = useState(null);
  const [pp30, setPp30] = useState(null);
  const [gl, setGl] = useState(null);
  const [periods, setPeriods] = useState(null);
  const [periodForm, setPeriodForm] = useState({ year: new Date().getUTCFullYear(), month: new Date().getUTCMonth() + 1, note: "" });
  const [auditIntegrity, setAuditIntegrity] = useState(null);
  const [followup, setFollowup] = useState(null);
  const [customers, setCustomers] = useState([]);
  const [statementCustomer, setStatementCustomer] = useState("");
  const [statement, setStatement] = useState(null);
  const [dateFrom, setDateFrom] = useState(firstOfMonth());
  const [dateTo, setDateTo] = useState(dateInput(new Date()));
  const [loading, setLoading] = useState(false);

  const loadVat = async () => setVat(await api.outputVatReport({ dateFrom, dateTo }));

  const refresh = async () => {
    if (!backendOnline) return;
    setLoading(true);
    try {
      if (tab === "dashboard") setDashboard((await api.billingDashboard()).data);
      else if (tab === "aging") setAging(await api.arAging());
      else if (tab === "vat") await loadVat();
      else if (tab === "netvat") setNetVat((await api.vatSummary({ dateFrom, dateTo })).data);
      else if (tab === "inputvat") setInputVat(await api.inputVatReport({ dateFrom, dateTo }));
      else if (tab === "analytics") setAnalytics((await api.salesAnalytics({ dateFrom, dateTo })).data);
      else if (tab === "lowstock") setLowStock(await api.lowStock());
      else if (tab === "cashflow") setCashflow((await api.cashFlowForecast()).data);
      else if (tab === "apaging") setApAging(await api.apAging());
      else if (tab === "pp30") setPp30((await api.pp30({ dateFrom, dateTo })).data);
      else if (tab === "gl") setGl(await api.glJournal({ dateFrom, dateTo }));
      else if (tab === "period") setPeriods((await api.accountingPeriods()).data);
      else if (tab === "audit") setAuditIntegrity((await api.auditIntegrity()).data);
      else if (tab === "followup") setFollowup((await api.quoteFollowup(30)).data);
      else if (tab === "statement") setCustomers((await api.customers()).data);
    } catch (error) {
      notify(error.message);
    } finally {
      setLoading(false);
    }
  };
  const loadStatement = async (id) => {
    setStatementCustomer(id);
    if (!id) { setStatement(null); return; }
    try { setStatement((await api.customerStatement(id)).data); } catch (error) { notify(error.message); }
  };

  useEffect(() => {
    refresh();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab]);

  const exportVatCsv = () => {
    if (!vat?.data?.length) return;
    const header = ["วันที่", "เลขที่", "ประเภท", "ลูกค้า", "เลขผู้เสียภาษี", "มูลค่า", "ภาษี", "รวม"];
    const rows = vat.data.map((row) => [thaiDate(row.date), row.number, row.type, row.customerName || "", row.customerTaxId || "", row.taxBase, row.taxAmount, row.total]);
    const csv = [header, ...rows].map((line) => line.map((cell) => `"${String(cell ?? "").replace(/"/g, '""')}"`).join(",")).join("\n");
    const blob = new Blob(["﻿" + csv], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `output-vat-${dateFrom}_${dateTo}.csv`;
    link.click();
    URL.revokeObjectURL(url);
  };

  const typeThai = (type) => ({ invoice: "ใบกำกับภาษี", credit: "ใบลดหนี้", debit: "ใบเพิ่มหนี้" }[type] || type);

  const agingTotals = useMemo(() => aging?.buckets || {}, [aging]);

  return (
    <div className="panel">
      <div style={{ display: "flex", gap: 8, marginBottom: 16, flexWrap: "wrap" }}>
        {[["dashboard", "สรุปการเงิน"], ["cashflow", "กระแสเงินสด"], ["aging", "ลูกหนี้คงค้าง"], ["apaging", "เจ้าหนี้คงค้าง"], ["vat", "ภาษีขาย (ภ.พ.30)"], ["pp30", "สรุป ภ.พ.30"], ["inputvat", "ภาษีซื้อ"], ["gl", "สมุดรายวัน (GL)"], ["period", "ปิดงวดบัญชี"], ["audit", "ตรวจสอบ Audit"], ["analytics", "วิเคราะห์การขาย"], ["followup", "ติดตามใบเสนอราคา"], ["lowstock", "สินค้าใกล้หมด"], ["statement", "ใบแจ้งยอดลูกค้า"]].map(([id, label]) => (
          <button key={id} className={tab === id ? "primary-button compact" : "icon-text"} onClick={() => setTab(id)}>
            {label}
          </button>
        ))}
        <button className="icon-text" style={{ marginLeft: "auto" }} onClick={refresh} disabled={loading}><RefreshCw size={16} /> รีเฟรช</button>
      </div>

      {!backendOnline && <p className="hint">ต้องเชื่อมต่อฐานข้อมูลกลางก่อนดูรายงาน</p>}

      {tab === "dashboard" && dashboard && (
        <>
          <div style={{ display: "flex", gap: 12, flexWrap: "wrap", marginBottom: 16 }}>
            <Card icon={Wallet} label="ลูกหนี้คงค้างทั้งหมด" value={`${money(dashboard.totalOutstanding)} ฿`} tone="#2563eb" sub={`${dashboard.openInvoiceCount} ใบที่ยังเปิดอยู่`} />
            <Card icon={AlertTriangle} label="เกินกำหนดชำระ" value={`${money(dashboard.totalOverdue)} ฿`} tone="#dc2626" sub={`${dashboard.overdueCount} ใบ`} />
            <Card icon={TrendingUp} label="รับชำระเดือนนี้ (สุทธิ)" value={`${money(dashboard.collectedThisMonthNet)} ฿`} tone="#16a34a" sub={`${dashboard.receiptsThisMonth} ใบเสร็จ`} />
            <Card icon={FileText} label="ออกใบกำกับภาษีเดือนนี้" value={`${dashboard.issuedThisMonthCount} ใบ`} tone="#7c3aed" sub={`${money(dashboard.issuedThisMonthValue)} ฿`} />
          </div>
          <p style={{ color: "#94a3b8" }}>ฉบับร่างที่ยังไม่ออกเลขที่: {dashboard.draftInvoiceCount} ใบ</p>
        </>
      )}

      {tab === "aging" && aging && (
        <>
          <div style={{ display: "flex", gap: 10, flexWrap: "wrap", marginBottom: 16 }}>
            {Object.entries(bucketLabels).map(([key, label]) => (
              <div key={key} style={{ flex: 1, minWidth: 140, background: key === "d90_plus" ? "rgba(220,38,38,0.08)" : "rgba(148,163,184,0.1)", borderRadius: 12, padding: 12 }}>
                <div style={{ fontSize: 12, color: "#64748b" }}>{label}</div>
                <strong style={{ fontSize: 18 }}>{money(agingTotals[key] || 0)}</strong>
              </div>
            ))}
          </div>
          <div style={{ overflowX: "auto" }}>
            <table className="data-table" style={{ width: "100%", minWidth: 640 }}>
              <thead><tr><th>เลขที่</th><th>ลูกค้า</th><th>ครบกำหนด</th><th style={{ textAlign: "right" }}>คงค้าง</th><th style={{ textAlign: "right" }}>เกินกำหนด (วัน)</th><th>ช่วงอายุ</th></tr></thead>
              <tbody>
                {aging.data.map((row) => (
                  <tr key={row.id}>
                    <td style={{ fontWeight: 600 }}>{row.number}</td>
                    <td>{row.customer}</td>
                    <td>{thaiDate(row.dueDate)}</td>
                    <td style={{ textAlign: "right" }}>{money(row.outstanding)}</td>
                    <td style={{ textAlign: "right", color: row.daysOverdue > 0 ? "#dc2626" : "#94a3b8" }}>{row.daysOverdue || "-"}</td>
                    <td>{bucketLabels[row.bucket]}</td>
                  </tr>
                ))}
                {!aging.data.length && <tr><td colSpan={6} style={{ textAlign: "center", padding: 28, color: "#94a3b8" }}>ไม่มีลูกหนี้คงค้าง</td></tr>}
              </tbody>
            </table>
          </div>
          <p style={{ marginTop: 10, fontWeight: 600 }}>รวมคงค้าง: {money(aging.totalOutstanding)} ฿</p>
        </>
      )}

      {tab === "vat" && (
        <>
          <div style={{ display: "flex", gap: 10, alignItems: "flex-end", flexWrap: "wrap", marginBottom: 14 }}>
            <label>ตั้งแต่<input type="date" value={dateFrom} onChange={(e) => setDateFrom(e.target.value)} style={{ display: "block" }} /></label>
            <label>ถึง<input type="date" value={dateTo} onChange={(e) => setDateTo(e.target.value)} style={{ display: "block" }} /></label>
            <button className="primary-button compact" onClick={loadVat}><BarChart3 size={16} /> ออกรายงาน</button>
            <button className="icon-text" onClick={exportVatCsv} disabled={!vat?.data?.length}><FileSpreadsheet size={16} /> Export CSV</button>
          </div>
          {vat && (
            <>
              <div style={{ display: "flex", gap: 12, flexWrap: "wrap", marginBottom: 14 }}>
                <Card icon={FileText} label="มูลค่าสินค้า/บริการ" value={`${money(vat.summary.taxBase)} ฿`} tone="#2563eb" sub={`${vat.summary.count} รายการ · ตามจุดความรับผิด (tax point)`} />
                <Card icon={TrendingUp} label="ภาษีขาย (VAT)" value={`${money(vat.summary.taxAmount)} ฿`} tone="#16a34a" />
                <Card icon={Wallet} label="รวมทั้งสิ้น" value={`${money(vat.summary.total)} ฿`} tone="#7c3aed" />
                {(vat.summary.missingTaxIdCount > 0 || vat.summary.invalidTaxIdCount > 0) && (
                  <Card icon={AlertTriangle} label="เลขผู้เสียภาษีต้องแก้ไข" value={`${vat.summary.missingTaxIdCount + vat.summary.invalidTaxIdCount} ใบ`} tone="#dc2626" sub={`ขาด ${vat.summary.missingTaxIdCount} · ไม่ถูกต้อง ${vat.summary.invalidTaxIdCount}`} />
                )}
              </div>
              <div style={{ overflowX: "auto" }}>
                <table className="data-table" style={{ width: "100%", minWidth: 720 }}>
                  <thead><tr><th>วันที่ (tax point)</th><th>เลขที่</th><th>ประเภท</th><th>ลูกค้า</th><th>เลขผู้เสียภาษี</th><th style={{ textAlign: "right" }}>มูลค่า</th><th style={{ textAlign: "right" }}>ภาษี</th></tr></thead>
                  <tbody>
                    {vat.data.map((row, index) => (
                      <tr key={`${row.number}-${index}`}>
                        <td>{thaiDate(row.date)}</td>
                        <td style={{ fontWeight: 600 }}>{row.number}</td>
                        <td>{typeThai(row.type)}</td>
                        <td>{row.customerName || "-"}</td>
                        <td style={{ color: row.taxIdMissing || row.taxIdInvalid ? "#dc2626" : undefined, fontWeight: row.taxIdMissing || row.taxIdInvalid ? 600 : undefined }}>
                          {row.customerTaxId || "⚠ ไม่มีเลขผู้เสียภาษี"}
                          {row.taxIdInvalid && " ⚠ ไม่ถูกต้อง"}
                        </td>
                        <td style={{ textAlign: "right", color: row.taxBase < 0 ? "#dc2626" : undefined }}>{money(row.taxBase)}</td>
                        <td style={{ textAlign: "right", color: row.taxAmount < 0 ? "#dc2626" : undefined }}>{money(row.taxAmount)}</td>
                      </tr>
                    ))}
                    {!vat.data.length && <tr><td colSpan={7} style={{ textAlign: "center", padding: 28, color: "#94a3b8" }}>ไม่มีเอกสารในช่วงเวลานี้</td></tr>}
                  </tbody>
                </table>
              </div>
            </>
          )}
        </>
      )}

      {(tab === "inputvat" || tab === "netvat" || tab === "analytics" || tab === "pp30" || tab === "gl") && (
        <div style={{ display: "flex", gap: 10, alignItems: "flex-end", flexWrap: "wrap", marginBottom: 14 }}>
          <label>ตั้งแต่<input type="date" value={dateFrom} onChange={(e) => setDateFrom(e.target.value)} style={{ display: "block" }} /></label>
          <label>ถึง<input type="date" value={dateTo} onChange={(e) => setDateTo(e.target.value)} style={{ display: "block" }} /></label>
          <button className="primary-button compact" onClick={refresh}><BarChart3 size={16} /> ออกรายงาน</button>
        </div>
      )}

      {tab === "cashflow" && cashflow && (
        <div style={{ overflowX: "auto" }}>
          <table className="data-table" style={{ width: "100%", minWidth: 640 }}>
            <thead><tr><th>ช่วงเวลา</th><th style={{ textAlign: "right" }}>รับ (ลูกหนี้)</th><th style={{ textAlign: "right" }}>จ่าย (เจ้าหนี้)</th><th style={{ textAlign: "right" }}>สุทธิ</th></tr></thead>
            <tbody>
              {[["overdue", "เกินกำหนด"], ["d0_30", "ภายใน 30 วัน"], ["d31_60", "31-60 วัน"], ["d61_90", "61-90 วัน"], ["d90_plus", "เกิน 90 วัน"], ["total", "รวม"]].map(([k, label]) => (
                <tr key={k} style={k === "total" ? { fontWeight: 700, borderTop: "2px solid #e2e8f0" } : {}}>
                  <td>{label}</td><td style={{ textAlign: "right", color: "#16a34a" }}>{money(cashflow.receivable[k])}</td>
                  <td style={{ textAlign: "right", color: "#dc2626" }}>{money(cashflow.payable[k])}</td>
                  <td style={{ textAlign: "right", color: cashflow.net[k] >= 0 ? "#16a34a" : "#dc2626" }}>{money(cashflow.net[k])}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {tab === "apaging" && apAging && (
        <>
          <div style={{ display: "flex", gap: 10, flexWrap: "wrap", marginBottom: 16 }}>
            {Object.entries(bucketLabels).map(([key, label]) => (
              <div key={key} style={{ flex: 1, minWidth: 140, background: "rgba(148,163,184,0.1)", borderRadius: 12, padding: 12 }}><div style={{ fontSize: 12, color: "#64748b" }}>{label}</div><strong style={{ fontSize: 18 }}>{money(apAging.buckets[key] || 0)}</strong></div>
            ))}
          </div>
          <div style={{ overflowX: "auto" }}>
            <table className="data-table" style={{ width: "100%", minWidth: 560 }}>
              <thead><tr><th>เลขที่บิล</th><th>ผู้ขาย</th><th>ครบกำหนด</th><th style={{ textAlign: "right" }}>คงค้าง</th><th style={{ textAlign: "right" }}>เกิน (วัน)</th></tr></thead>
              <tbody>{apAging.data.map((r) => (<tr key={r.id}><td style={{ fontWeight: 600 }}>{r.number}</td><td>{r.supplier}</td><td>{thaiDate(r.dueDate)}</td><td style={{ textAlign: "right" }}>{money(r.outstanding)}</td><td style={{ textAlign: "right", color: r.daysOverdue > 0 ? "#dc2626" : "#94a3b8" }}>{r.daysOverdue || "-"}</td></tr>))}{!apAging.data.length && <tr><td colSpan={5} style={{ textAlign: "center", padding: 28, color: "#94a3b8" }}>ไม่มีเจ้าหนี้คงค้าง</td></tr>}</tbody>
            </table>
          </div>
          <p style={{ marginTop: 10, fontWeight: 600 }}>รวมค้างจ่าย: {money(apAging.totalOutstanding)} ฿</p>
        </>
      )}

      {tab === "pp30" && pp30 && (
        <div style={{ display: "flex", gap: 12, flexWrap: "wrap" }}>
          <Card icon={TrendingUp} label="ยอดขาย · ภาษีขาย" value={`${money(pp30.sales.tax)} ฿`} tone="#2563eb" sub={`ฐาน ${money(pp30.sales.base)} ฿`} />
          <Card icon={FileText} label="ยอดซื้อ · ภาษีซื้อ" value={`${money(pp30.purchases.tax)} ฿`} tone="#16a34a" sub={`ฐาน ${money(pp30.purchases.base)} ฿`} />
          <Card icon={Wallet} label={pp30.netVatPayable > 0 ? "ภาษีที่ต้องชำระ (ภ.พ.30)" : "ภาษียกไป/ขอคืน"} value={`${money(pp30.netVatPayable > 0 ? pp30.netVatPayable : pp30.netVatCredit)} ฿`} tone={pp30.netVatPayable > 0 ? "#dc2626" : "#16a34a"} />
        </div>
      )}

      {tab === "gl" && gl && (
        <>
          <div style={{ display: "flex", gap: 12, flexWrap: "wrap", marginBottom: 14, alignItems: "center" }}>
            <Card icon={FileText} label="เดบิตรวม" value={`${money(gl.totals.debit)} ฿`} tone="#2563eb" />
            <Card icon={FileText} label="เครดิตรวม" value={`${money(gl.totals.credit)} ฿`} tone="#16a34a" />
            <Card icon={gl.balanced ? Wallet : AlertTriangle} label="สมดุล (Dr = Cr)" value={gl.balanced ? "สมดุล ✓" : "ไม่สมดุล ✗"} tone={gl.balanced ? "#16a34a" : "#dc2626"} />
            <a className="icon-text" href={api.glJournalCsvUrl({ dateFrom, dateTo })} style={{ marginLeft: "auto" }}><FileSpreadsheet size={16} /> ดาวน์โหลด CSV (FlowAccount/PEAK/Express)</a>
          </div>
          <div style={{ overflowX: "auto" }}>
            <table className="data-table" style={{ width: "100%", minWidth: 820 }}>
              <thead><tr><th>วันที่</th><th>เอกสาร</th><th>รหัสบัญชี</th><th>ชื่อบัญชี</th><th style={{ textAlign: "right" }}>เดบิต</th><th style={{ textAlign: "right" }}>เครดิต</th><th>คู่ค้า</th></tr></thead>
              <tbody>
                {gl.data.map((row, i) => (<tr key={i}><td>{thaiDate(row.date)}</td><td>{row.docNumber}</td><td>{row.accountCode}</td><td>{row.accountName}</td><td style={{ textAlign: "right" }}>{Number(row.debit) ? money(row.debit) : ""}</td><td style={{ textAlign: "right" }}>{Number(row.credit) ? money(row.credit) : ""}</td><td>{row.party}</td></tr>))}
                {!gl.data.length && <tr><td colSpan={7} style={{ textAlign: "center", padding: 28, color: "#94a3b8" }}>ไม่มีรายการในช่วงนี้</td></tr>}
              </tbody>
            </table>
          </div>
        </>
      )}

      {tab === "period" && (
        <>
          <p style={{ color: "#64748b", marginTop: 0 }}>ปิดงวดบัญชีหลังยื่น ภ.พ.30/ภ.ง.ด. เพื่อป้องกันการแก้ไขหรือยกเลิกเอกสารย้อนหลังในงวดที่ยื่นแล้ว (การรับชำระเงินในงวดที่เปิดอยู่ยังทำได้ตามปกติ)</p>
          <div style={{ display: "flex", gap: 10, alignItems: "flex-end", flexWrap: "wrap", marginBottom: 16, background: "rgba(148,163,184,0.08)", padding: 12, borderRadius: 12 }}>
            <label>ปี (ค.ศ.)<input type="number" value={periodForm.year} onChange={(e) => setPeriodForm((f) => ({ ...f, year: Number(e.target.value) }))} style={{ display: "block", width: 100 }} /></label>
            <label>เดือน<input type="number" min={1} max={12} value={periodForm.month} onChange={(e) => setPeriodForm((f) => ({ ...f, month: Number(e.target.value) }))} style={{ display: "block", width: 80 }} /></label>
            <label style={{ flex: 1, minWidth: 180 }}>หมายเหตุ<input value={periodForm.note} onChange={(e) => setPeriodForm((f) => ({ ...f, note: e.target.value }))} placeholder="เช่น ยื่น ภ.พ.30 แล้ว" style={{ display: "block", width: "100%" }} /></label>
            <button className="primary-button compact" onClick={async () => { try { await api.closePeriod(periodForm.year, periodForm.month, periodForm.note || null); notify("ปิดงวดแล้ว"); setPeriods((await api.accountingPeriods()).data); } catch (e) { notify(e.message); } }}>ปิดงวด</button>
          </div>
          <div style={{ overflowX: "auto" }}>
            <table className="data-table" style={{ width: "100%", minWidth: 560 }}>
              <thead><tr><th>งวด</th><th>สถานะ</th><th>หมายเหตุ</th><th>ปิดเมื่อ</th><th></th></tr></thead>
              <tbody>
                {(periods || []).map((p) => (
                  <tr key={p.id}>
                    <td style={{ fontWeight: 600 }}>{p.year}-{String(p.month).padStart(2, "0")}</td>
                    <td style={{ color: p.status === "closed" ? "#dc2626" : "#16a34a", fontWeight: 600 }}>{p.status === "closed" ? "ปิดแล้ว" : "เปิดอยู่"}</td>
                    <td>{p.note || "-"}</td>
                    <td>{p.status === "closed" ? thaiDate(p.closedAt) : "-"}</td>
                    <td style={{ textAlign: "right" }}>{p.status === "closed" && <button className="icon-text" onClick={async () => { try { await api.reopenPeriod(p.year, p.month); notify("เปิดงวดแล้ว"); setPeriods((await api.accountingPeriods()).data); } catch (e) { notify(e.message); } }}>เปิดงวดใหม่</button>}</td>
                  </tr>
                ))}
                {(!periods || !periods.length) && <tr><td colSpan={5} style={{ textAlign: "center", padding: 28, color: "#94a3b8" }}>ยังไม่มีการปิดงวด</td></tr>}
              </tbody>
            </table>
          </div>
        </>
      )}

      {tab === "audit" && auditIntegrity && (
        <div style={{ display: "flex", gap: 12, flexWrap: "wrap" }}>
          <Card icon={auditIntegrity.ok ? Wallet : AlertTriangle} label="ความสมบูรณ์ของ Audit Log" value={auditIntegrity.ok ? "ไม่พบการแก้ไข ✓" : `พบความผิดปกติ ${auditIntegrity.breaks.length} จุด ✗`} tone={auditIntegrity.ok ? "#16a34a" : "#dc2626"} sub="ตรวจสอบด้วย hash chain (append-only)" />
          <Card icon={FileText} label="จำนวนบันทึกทั้งหมด" value={`${auditIntegrity.totalEntries.toLocaleString()} รายการ`} tone="#2563eb" sub={auditIntegrity.lastEntryAt ? `ล่าสุด ${thaiDate(auditIntegrity.lastEntryAt)}` : ""} />
          {!auditIntegrity.ok && (
            <div style={{ flexBasis: "100%", background: "rgba(220,38,38,0.08)", borderRadius: 12, padding: 12 }}>
              <strong style={{ color: "#dc2626" }}>จุดที่เชนขาด:</strong>
              <ul>{auditIntegrity.breaks.map((b) => <li key={b.id}>#{b.id} — {b.reason}</li>)}</ul>
            </div>
          )}
        </div>
      )}

      {tab === "followup" && followup && (
        <div style={{ overflowX: "auto" }}>
          <table className="data-table" style={{ width: "100%", minWidth: 560 }}>
            <thead><tr><th>เลขที่</th><th>ลูกค้า</th><th style={{ textAlign: "right" }}>ยอด</th><th>ครบยืนราคา</th><th>เหลือ (วัน)</th><th>สถานะ</th></tr></thead>
            <tbody>
              {followup.map((q) => (<tr key={q.id}><td style={{ fontWeight: 600 }}>{q.number}</td><td>{q.customer}</td><td style={{ textAlign: "right" }}>{money(q.total)}</td><td>{thaiDate(q.validUntil)}</td><td style={{ color: q.expired ? "#dc2626" : "#d97706" }}>{q.expired ? "หมดอายุ" : q.daysToExpiry}</td><td>{q.accepted ? "ลูกค้ายอมรับแล้ว" : "รอติดตาม"}</td></tr>))}
              {!followup.length && <tr><td colSpan={6} style={{ textAlign: "center", padding: 28, color: "#94a3b8" }}>ไม่มีใบเสนอราคาที่ต้องติดตาม</td></tr>}
            </tbody>
          </table>
        </div>
      )}

      {tab === "inputvat" && inputVat && (
        <>
          <div style={{ display: "flex", gap: 12, flexWrap: "wrap", marginBottom: 14 }}>
            <Card icon={FileText} label="มูลค่าซื้อ" value={`${money(inputVat.summary.taxBase)} ฿`} tone="#2563eb" sub={`${inputVat.summary.count} รายการ`} />
            <Card icon={TrendingUp} label="ภาษีซื้อ (input VAT)" value={`${money(inputVat.summary.taxAmount)} ฿`} tone="#16a34a" />
          </div>
          <div style={{ overflowX: "auto" }}>
            <table className="data-table" style={{ width: "100%", minWidth: 640 }}>
              <thead><tr><th>วันที่</th><th>เลขที่บิล</th><th>ผู้ขาย</th><th>เลขผู้เสียภาษี</th><th style={{ textAlign: "right" }}>มูลค่า</th><th style={{ textAlign: "right" }}>ภาษีซื้อ</th></tr></thead>
              <tbody>
                {inputVat.data.map((row, i) => (<tr key={i}><td>{thaiDate(row.date)}</td><td style={{ fontWeight: 600 }}>{row.number}</td><td>{row.supplierName}</td><td>{row.supplierTaxId || "-"}</td><td style={{ textAlign: "right" }}>{money(row.taxBase)}</td><td style={{ textAlign: "right" }}>{money(row.taxAmount)}</td></tr>))}
                {!inputVat.data.length && <tr><td colSpan={6} style={{ textAlign: "center", padding: 28, color: "#94a3b8" }}>ไม่มีบิลซื้อในช่วงนี้</td></tr>}
              </tbody>
            </table>
          </div>
        </>
      )}

      {tab === "netvat" && netVat && (
        <div style={{ display: "flex", gap: 12, flexWrap: "wrap" }}>
          <Card icon={TrendingUp} label="ภาษีขาย (output)" value={`${money(netVat.outputVat)} ฿`} tone="#2563eb" />
          <Card icon={TrendingUp} label="ภาษีซื้อ (input)" value={`${money(netVat.inputVat)} ฿`} tone="#16a34a" />
          <Card icon={Wallet} label={netVat.netVatPayable >= 0 ? "ภาษีที่ต้องชำระ" : "ภาษีที่ขอคืน/ยกไป"} value={`${money(Math.abs(netVat.netVatPayable))} ฿`} tone={netVat.netVatPayable >= 0 ? "#dc2626" : "#16a34a"} />
        </div>
      )}

      {tab === "analytics" && analytics && (
        <>
          <div style={{ display: "flex", gap: 12, flexWrap: "wrap", marginBottom: 16 }}>
            <Card icon={FileText} label="ใบเสนอราคา" value={`${analytics.quotations.count} ใบ`} tone="#7c3aed" sub={`${money(analytics.quotations.value)} ฿`} />
            <Card icon={TrendingUp} label="ใบแจ้งหนี้ (ออกแล้ว)" value={`${analytics.invoices.count} ใบ`} tone="#2563eb" sub={`${money(analytics.invoices.value)} ฿`} />
            <Card icon={Wallet} label="อัตราปิดการขาย" value={`${analytics.conversion.rate}%`} tone="#16a34a" sub={`แปลง ${analytics.conversion.convertedQuotations} ใบเสนอราคา`} />
          </div>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit,minmax(280px,1fr))", gap: 16 }}>
            <MiniTable title="ลูกค้าสูงสุด" rows={analytics.topCustomers} />
            <MiniTable title="สินค้าขายดี" rows={analytics.topProducts} />
            <MiniTable title="ยอดขายตามพนักงาน" rows={analytics.bySalesperson} />
          </div>
        </>
      )}

      {tab === "lowstock" && lowStock && (
        <div style={{ overflowX: "auto" }}>
          <table className="data-table" style={{ width: "100%", minWidth: 560 }}>
            <thead><tr><th>SKU</th><th>ชื่อสินค้า</th><th style={{ textAlign: "right" }}>คงเหลือ</th><th style={{ textAlign: "right" }}>จุดสั่งซื้อ</th></tr></thead>
            <tbody>
              {lowStock.data.map((p) => (<tr key={p.id}><td>{p.sku}</td><td>{p.name}</td><td style={{ textAlign: "right", color: "#dc2626", fontWeight: 600 }}>{p.stockOnHand}</td><td style={{ textAlign: "right" }}>{p.reorderPoint}</td></tr>))}
              {!lowStock.data.length && <tr><td colSpan={4} style={{ textAlign: "center", padding: 28, color: "#94a3b8" }}>ไม่มีสินค้าต่ำกว่าจุดสั่งซื้อ</td></tr>}
            </tbody>
          </table>
        </div>
      )}

      {tab === "statement" && (
        <>
          <label style={{ display: "block", marginBottom: 12 }}>เลือกลูกค้า
            <select value={statementCustomer} onChange={(e) => loadStatement(e.target.value)} style={{ display: "block", minWidth: 260, marginTop: 4 }}>
              <option value="">— เลือกลูกค้า —</option>
              {customers.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
            </select>
          </label>
          {statement && (
            <>
              <div style={{ display: "flex", gap: 12, flexWrap: "wrap", marginBottom: 14 }}>
                <Card icon={Wallet} label="คงค้างทั้งหมด" value={`${money(statement.summary.totalOutstanding)} ฿`} tone="#2563eb" sub={`${statement.summary.openCount} ใบเปิดอยู่`} />
                <Card icon={AlertTriangle} label="เกินกำหนด" value={`${money(statement.summary.overdue)} ฿`} tone="#dc2626" />
              </div>
              <div style={{ overflowX: "auto" }}>
                <table className="data-table" style={{ width: "100%", minWidth: 640 }}>
                  <thead><tr><th>เลขที่</th><th>วันที่</th><th>ครบกำหนด</th><th style={{ textAlign: "right" }}>ยอดรวม</th><th style={{ textAlign: "right" }}>คงค้าง</th><th>สถานะ</th></tr></thead>
                  <tbody>
                    {statement.invoices.map((inv) => (<tr key={inv.id}><td style={{ fontWeight: 600 }}>{inv.number}</td><td>{thaiDate(inv.invoiceDate)}</td><td>{thaiDate(inv.dueDate)}</td><td style={{ textAlign: "right" }}>{money(inv.grandTotal)}</td><td style={{ textAlign: "right", color: inv.outstanding > 0 ? "#d97706" : "#16a34a" }}>{money(inv.outstanding)}</td><td>{inv.overdue ? "เกินกำหนด" : inv.status}</td></tr>))}
                    {!statement.invoices.length && <tr><td colSpan={6} style={{ textAlign: "center", padding: 28, color: "#94a3b8" }}>ไม่มีเอกสาร</td></tr>}
                  </tbody>
                </table>
              </div>
            </>
          )}
        </>
      )}
    </div>
  );
}

const MiniTable = ({ title, rows }) => (
  <div style={{ background: "var(--surface,#fff)", border: "1px solid rgba(148,163,184,0.25)", borderRadius: 12, padding: 12 }}>
    <strong>{title}</strong>
    <table style={{ width: "100%", marginTop: 8, borderCollapse: "collapse" }}>
      <tbody>
        {rows.slice(0, 8).map((row, i) => (<tr key={i} style={{ borderTop: "1px solid #f1f5f9" }}><td style={{ padding: "4px 0" }}>{row.name}</td><td style={{ textAlign: "right", fontWeight: 600 }}>{money(row.value)}</td></tr>))}
        {!rows.length && <tr><td style={{ padding: 8, color: "#94a3b8" }}>ไม่มีข้อมูล</td></tr>}
      </tbody>
    </table>
  </div>
);
