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
  const [dateFrom, setDateFrom] = useState(firstOfMonth());
  const [dateTo, setDateTo] = useState(dateInput(new Date()));
  const [loading, setLoading] = useState(false);

  const loadDashboard = async () => setDashboard((await api.billingDashboard()).data);
  const loadAging = async () => setAging(await api.arAging());
  const loadVat = async () => setVat(await api.outputVatReport({ dateFrom, dateTo }));

  const refresh = async () => {
    if (!backendOnline) return;
    setLoading(true);
    try {
      if (tab === "dashboard") await loadDashboard();
      else if (tab === "aging") await loadAging();
      else await loadVat();
    } catch (error) {
      notify(error.message);
    } finally {
      setLoading(false);
    }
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
        {[["dashboard", "สรุปการเงิน"], ["aging", "ลูกหนี้คงค้าง"], ["vat", "ภาษีขาย (ภ.พ.30)"]].map(([id, label]) => (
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
                <Card icon={FileText} label="มูลค่าสินค้า/บริการ" value={`${money(vat.summary.taxBase)} ฿`} tone="#2563eb" sub={`${vat.summary.count} รายการ`} />
                <Card icon={TrendingUp} label="ภาษีขาย (VAT)" value={`${money(vat.summary.taxAmount)} ฿`} tone="#16a34a" />
                <Card icon={Wallet} label="รวมทั้งสิ้น" value={`${money(vat.summary.total)} ฿`} tone="#7c3aed" />
              </div>
              <div style={{ overflowX: "auto" }}>
                <table className="data-table" style={{ width: "100%", minWidth: 720 }}>
                  <thead><tr><th>วันที่</th><th>เลขที่</th><th>ประเภท</th><th>ลูกค้า</th><th>เลขผู้เสียภาษี</th><th style={{ textAlign: "right" }}>มูลค่า</th><th style={{ textAlign: "right" }}>ภาษี</th></tr></thead>
                  <tbody>
                    {vat.data.map((row, index) => (
                      <tr key={`${row.number}-${index}`}>
                        <td>{thaiDate(row.date)}</td>
                        <td style={{ fontWeight: 600 }}>{row.number}</td>
                        <td>{typeThai(row.type)}</td>
                        <td>{row.customerName || "-"}</td>
                        <td>{row.customerTaxId || "-"}</td>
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
    </div>
  );
}
