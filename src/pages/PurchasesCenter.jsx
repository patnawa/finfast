import { useEffect, useMemo, useState } from "react";
import { Plus, X, RefreshCw, Ban, HandCoins, ScrollText, Building2, Printer, Truck, PackageCheck, CheckCircle2, Search } from "lucide-react";
import { api } from "../api";
import { money, satang, thaiDate, dateInput, bahtText } from "../utils";

const todayIso = () => dateInput(new Date());
const num = (v) => (v === null || v === undefined || v === "" ? 0 : Number(v));
const overlay = { position: "fixed", inset: 0, background: "rgba(15,23,42,0.55)", display: "flex", alignItems: "flex-start", justifyContent: "center", padding: "24px 12px", overflowY: "auto", zIndex: 60 };
const card = { background: "var(--surface,#fff)", color: "var(--text,#0f172a)", borderRadius: 16, width: "min(640px,100%)", boxShadow: "0 24px 60px rgba(15,23,42,0.35)", padding: 20 };
const billStatus = { unpaid: { label: "ค้างชำระ", color: "#d97706" }, partially_paid: { label: "จ่ายบางส่วน", color: "#2563eb" }, paid: { label: "จ่ายครบ", color: "#16a34a" }, void: { label: "ยกเลิก", color: "#dc2626" } };
const Badge = ({ meta }) => <span style={{ padding: "2px 10px", borderRadius: 999, fontSize: 12, fontWeight: 600, color: "#fff", background: meta?.color || "#64748b" }}>{meta?.label || "-"}</span>;

export default function PurchasesCenter({ notify, backendOnline, currentUser }) {
  const [tab, setTab] = useState("suppliers");
  const [suppliers, setSuppliers] = useState([]);
  const [bills, setBills] = useState([]);
  const [certs, setCerts] = useState([]);
  const [pos, setPos] = useState([]);
  const [claims, setClaims] = useState([]);
  const [loading, setLoading] = useState(false);
  const [modal, setModal] = useState(null); // {type, ...}
  const [busy, setBusy] = useState(false);
  const canManage = ["admin", "manager"].includes(currentUser?.role);

  const refresh = async () => {
    if (!backendOnline) return;
    setLoading(true);
    try {
      if (tab === "suppliers") setSuppliers((await api.suppliers({ status: "all" })).data);
      else if (tab === "bills") setBills((await api.supplierBills()).data);
      else if (tab === "pos") setPos((await api.purchaseOrders()).data);
      else if (tab === "claims") setClaims((await api.paymentClaims("pending")).data);
      else setCerts((await api.whtCertificates()).data);
    } catch (e) { notify(e.message); } finally { setLoading(false); }
  };
  useEffect(() => { refresh(); /* eslint-disable-next-line */ }, [tab]);

  const run = async (fn, msg) => {
    setBusy(true);
    try { await fn(); if (msg) notify(msg); await refresh(); return true; }
    catch (e) { notify(e.message); return false; } finally { setBusy(false); }
  };

  return (
    <div className="panel">
      <div style={{ display: "flex", gap: 8, marginBottom: 16, flexWrap: "wrap" }}>
        {[["suppliers", "ผู้ขาย", Building2], ["pos", "ใบสั่งซื้อ", Truck], ["bills", "บิลซื้อ (ภาษีซื้อ)", ScrollText], ["certs", "หัก ณ ที่จ่าย (50 ทวิ)", ScrollText], ["claims", "แจ้งชำระเงิน", HandCoins]].map(([id, label, Icon]) => (
          <button key={id} className={tab === id ? "primary-button compact" : "icon-text"} onClick={() => setTab(id)}><Icon size={16} /> {label}</button>
        ))}
        <button className="icon-text" style={{ marginLeft: "auto" }} onClick={refresh} disabled={loading}><RefreshCw size={16} /> รีเฟรช</button>
        {canManage && tab === "suppliers" && <button className="primary-button compact" onClick={() => setModal({ type: "supplier" })}><Plus size={16} /> เพิ่มผู้ขาย</button>}
        {canManage && tab === "bills" && <button className="primary-button compact" onClick={() => setModal({ type: "bill" })}><Plus size={16} /> บันทึกบิลซื้อ</button>}
        {canManage && tab === "certs" && <button className="primary-button compact" onClick={() => setModal({ type: "cert" })}><Plus size={16} /> ออกหนังสือรับรอง</button>}
        {canManage && tab === "pos" && <div style={{ display: "flex", gap: 8 }}><button className="icon-text" onClick={() => setModal({ type: "autoReorder" })} disabled={busy}><PackageCheck size={16} /> สั่งซื้ออัตโนมัติ</button><button className="primary-button compact" onClick={() => setModal({ type: "po" })}><Plus size={16} /> สร้างใบสั่งซื้อ</button></div>}
      </div>
      {!backendOnline && <p className="hint">ต้องเชื่อมต่อฐานข้อมูลกลางก่อนใช้งาน</p>}

      {tab === "suppliers" && (
        <Table cols={["รหัส", "ชื่อผู้ขาย", "เลขผู้เสียภาษี", "โทร", "สถานะ"]} empty={loading ? "กำลังโหลด..." : "ยังไม่มีผู้ขาย"} rows={suppliers.map(s => (
          <tr key={s.id}><td>{s.code}</td><td>{s.name}</td><td>{s.taxId || "-"}</td><td>{s.phone || "-"}</td><td>{s.active ? "ใช้งาน" : "ปิด"}</td></tr>
        ))} />
      )}

      {tab === "bills" && (
        <Table cols={["เลขที่บิล", "ผู้ขาย", "วันที่", "ฐานภาษี", "ภาษีซื้อ", "รวม", "คงค้าง", "สถานะ", ""]} empty={loading ? "กำลังโหลด..." : "ยังไม่มีบิลซื้อ"} rows={bills.map(b => (
          <tr key={b.id}>
            <td style={{ fontWeight: 600 }}>{b.billNumber}</td><td>{b.supplier}</td><td>{thaiDate(b.billDate)}</td>
            <td style={{ textAlign: "right" }}>{money(b.subtotal)}</td><td style={{ textAlign: "right" }}>{money(b.taxTotal)}</td>
            <td style={{ textAlign: "right" }}>{money(b.grandTotal)}</td><td style={{ textAlign: "right", color: b.outstanding > 0 ? "#d97706" : "#16a34a" }}>{money(b.outstanding)}</td>
            <td><Badge meta={billStatus[b.status]} /></td>
            <td><div style={{ display: "flex", gap: 6, justifyContent: "flex-end" }}>
              {canManage && ["unpaid", "partially_paid"].includes(b.status) && <button className="icon-text" onClick={() => setModal({ type: "pay", bill: b })} disabled={busy}><HandCoins size={14} /> จ่าย</button>}
              {canManage && b.status !== "void" && b.paidAmount === 0 && <button className="icon-text" onClick={() => setModal({ type: "void", kind: "bill", id: b.id, label: b.billNumber })} disabled={busy}><Ban size={14} /> ยกเลิก</button>}
            </div></td>
          </tr>
        ))} />
      )}

      {tab === "certs" && (
        <Table cols={["เลขที่", "ผู้ขาย", "วันที่", "แบบ", "ประเภทเงินได้", "ฐาน", "อัตรา%", "ภาษีที่หัก", "สถานะ", ""]} empty={loading ? "กำลังโหลด..." : "ยังไม่มีหนังสือรับรอง"} rows={certs.map(w => (
          <tr key={w.id}>
            <td style={{ fontWeight: 600 }}>{w.number}</td><td>{w.supplier}</td><td>{thaiDate(w.certDate)}</td>
            <td>{w.taxForm === "pnd3" ? "ภ.ง.ด.3" : "ภ.ง.ด.53"}</td><td>{w.incomeType}</td>
            <td style={{ textAlign: "right" }}>{money(w.baseAmount)}</td><td style={{ textAlign: "right" }}>{w.whtRate}</td><td style={{ textAlign: "right", fontWeight: 600 }}>{money(w.whtAmount)}</td>
            <td><Badge meta={w.status === "void" ? billStatus.void : { label: "ออกแล้ว", color: "#16a34a" }} /></td>
            <td><div style={{ display: "flex", gap: 6, justifyContent: "flex-end" }}>
              <button className="icon-text" onClick={() => setModal({ type: "certPrint", id: w.id })} disabled={busy}><Printer size={14} /> พิมพ์</button>
              {canManage && w.status !== "void" && <button className="icon-text" onClick={() => setModal({ type: "void", kind: "cert", id: w.id, label: w.number })} disabled={busy}><Ban size={14} /> ยกเลิก</button>}
            </div></td>
          </tr>
        ))} />
      )}

      {tab === "pos" && (
        <Table cols={["เลขที่", "ผู้ขาย", "วันที่สั่ง", "ฐานภาษี", "รวม", "สถานะ", ""]} empty={loading ? "กำลังโหลด..." : "ยังไม่มีใบสั่งซื้อ"} rows={pos.map(p => (
          <tr key={p.id}>
            <td style={{ fontWeight: 600 }}>{p.number}</td><td>{p.supplier}</td><td>{thaiDate(p.orderDate)}</td>
            <td style={{ textAlign: "right" }}>{money(p.subtotal)}</td><td style={{ textAlign: "right" }}>{money(p.grandTotal)}</td>
            <td><Badge meta={{ draft: { label: "ร่าง", color: "#64748b" }, ordered: { label: "สั่งแล้ว", color: "#2563eb" }, received: { label: "รับแล้ว", color: "#16a34a" }, cancelled: { label: "ยกเลิก", color: "#dc2626" } }[p.status]} /></td>
            <td><div style={{ display: "flex", gap: 6, justifyContent: "flex-end" }}>
              {canManage && ["draft", "ordered"].includes(p.status) && <button className="icon-text" onClick={() => run(() => api.receivePurchaseOrder(p.id), "รับสินค้าแล้ว")} disabled={busy}><PackageCheck size={14} /> รับสินค้า</button>}
              {canManage && ["draft", "ordered"].includes(p.status) && <button className="icon-text" onClick={() => run(() => api.cancelPurchaseOrder(p.id), "ยกเลิกแล้ว")} disabled={busy}><Ban size={14} /> ยกเลิก</button>}
            </div></td>
          </tr>
        ))} />
      )}

      {tab === "claims" && (
        <Table cols={["ลูกค้า", "ใบแจ้งหนี้", "วันที่แจ้ง", "ยอด", "อ้างอิง", ""]} empty={loading ? "กำลังโหลด..." : "ไม่มีรายการแจ้งชำระที่รอตรวจสอบ"} rows={claims.map(c => (
          <tr key={c.id}>
            <td>{c.customer}</td><td style={{ fontWeight: 600 }}>{c.invoiceNumber}</td><td>{thaiDate(c.claimDate)}</td>
            <td style={{ textAlign: "right" }}>{money(c.amount)}</td><td>{c.reference || "-"}</td>
            <td><div style={{ display: "flex", gap: 6, justifyContent: "flex-end" }}>
              {canManage && <button className="icon-text" onClick={() => run(async () => { const r = await api.approvePaymentClaim(c.id); notify(`อนุมัติแล้ว · ใบเสร็จ ${r.data.receiptNumber}`); }, null)} disabled={busy}><CheckCircle2 size={14} /> อนุมัติ</button>}
              {canManage && <button className="icon-text" onClick={() => run(() => api.rejectPaymentClaim(c.id, "ไม่ถูกต้อง"), "ปฏิเสธแล้ว")} disabled={busy}><Ban size={14} /> ปฏิเสธ</button>}
            </div></td>
          </tr>
        ))} />
      )}

      {modal?.type === "po" && <POModal notify={notify} onClose={() => setModal(null)} onSaved={async () => { setModal(null); await refresh(); }} />}
      {modal?.type === "autoReorder" && <AutoReorderModal notify={notify} onClose={() => setModal(null)} onSaved={async () => { setModal(null); await refresh(); }} />}
      {modal?.type === "supplier" && <SupplierModal notify={notify} onClose={() => setModal(null)} onSaved={async () => { setModal(null); await refresh(); }} />}
      {modal?.type === "bill" && <BillModal notify={notify} onClose={() => setModal(null)} onSaved={async () => { setModal(null); await refresh(); }} />}
      {modal?.type === "cert" && <CertModal notify={notify} onClose={() => setModal(null)} onSaved={async () => { setModal(null); await refresh(); }} />}
      {modal?.type === "pay" && <PayModal bill={modal.bill} notify={notify} onClose={() => setModal(null)} onSaved={async () => { setModal(null); await refresh(); }} />}
      {modal?.type === "void" && <VoidModal target={modal} onClose={() => setModal(null)} onConfirm={async (reason) => {
        const fn = modal.kind === "bill" ? api.voidSupplierBill : api.voidWhtCertificate;
        if (await run(() => fn(modal.id, reason), "ยกเลิกแล้ว")) setModal(null);
      }} />}
      {modal?.type === "certPrint" && <WhtCertPreview id={modal.id} notify={notify} onClose={() => setModal(null)} />}
    </div>
  );
}

const Table = ({ cols, rows, empty }) => (
  <div style={{ overflowX: "auto" }}>
    <table className="data-table" style={{ width: "100%", minWidth: 720 }}>
      <thead><tr>{cols.map((c, i) => <th key={i} style={{ textAlign: i >= 3 && i < cols.length - 2 ? "right" : "left" }}>{c}</th>)}</tr></thead>
      <tbody>{rows.length ? rows : <tr><td colSpan={cols.length} style={{ textAlign: "center", padding: 30, color: "#94a3b8" }}>{empty}</td></tr>}</tbody>
    </table>
  </div>
);

function Field({ label, children }) { return <label style={{ display: "block", marginBottom: 8 }}>{label}{children}</label>; }

function SupplierModal({ notify, onClose, onSaved }) {
  const [form, setForm] = useState({ name: "", taxId: "", branchName: "", address: "", phone: "", contact: "", email: "" });
  const [saving, setSaving] = useState(false);
  const set = (k) => (e) => setForm({ ...form, [k]: e.target.value });
  const save = async () => {
    if (form.name.trim().length < 2) return notify("กรุณาระบุชื่อผู้ขาย");
    setSaving(true);
    try { await api.createSupplier(form); notify("เพิ่มผู้ขายแล้ว"); await onSaved(); }
    catch (e) { notify(e.message); } finally { setSaving(false); }
  };
  return (
    <div style={overlay} onClick={onClose}><div style={card} onClick={e => e.stopPropagation()}>
      <div style={{ display: "flex", justifyContent: "space-between", marginBottom: 12 }}><h2 style={{ margin: 0 }}>เพิ่มผู้ขาย</h2><button className="icon-button" onClick={onClose}><X size={20} /></button></div>
      <Field label="ชื่อผู้ขาย"><input value={form.name} onChange={set("name")} style={{ width: "100%" }} /></Field>
      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
        <Field label="เลขผู้เสียภาษี"><input value={form.taxId} onChange={set("taxId")} style={{ width: "100%" }} /></Field>
        <Field label="สาขา"><input value={form.branchName} onChange={set("branchName")} style={{ width: "100%" }} /></Field>
        <Field label="โทร"><input value={form.phone} onChange={set("phone")} style={{ width: "100%" }} /></Field>
        <Field label="ผู้ติดต่อ"><input value={form.contact} onChange={set("contact")} style={{ width: "100%" }} /></Field>
      </div>
      <Field label="ที่อยู่"><input value={form.address} onChange={set("address")} style={{ width: "100%" }} /></Field>
      <div style={{ display: "flex", justifyContent: "flex-end", gap: 10, marginTop: 12 }}><button className="secondary-button" onClick={onClose} disabled={saving}>ยกเลิก</button><button className="primary-button" onClick={save} disabled={saving}>บันทึก</button></div>
    </div></div>
  );
}

function BillModal({ notify, onClose, onSaved }) {
  const [suppliers, setSuppliers] = useState([]);
  const [form, setForm] = useState({ supplierId: "", billNumber: "", billDate: todayIso(), dueDays: 30, subtotal: 0, taxRate: 7, description: "" });
  const [saving, setSaving] = useState(false);
  useEffect(() => { api.suppliers().then(r => setSuppliers(r.data)).catch(() => {}); }, []);
  const set = (k) => (e) => setForm({ ...form, [k]: e.target.value });
  const taxTotal = satang(num(form.subtotal) * (num(form.taxRate) / 100));
  const grand = satang(num(form.subtotal) + taxTotal);
  const save = async () => {
    if (!form.supplierId) return notify("เลือกผู้ขาย");
    if (!form.billNumber.trim()) return notify("ระบุเลขที่บิล");
    setSaving(true);
    try { await api.createSupplierBill({ ...form, subtotal: String(form.subtotal), taxRate: String(form.taxRate), dueDays: Number(form.dueDays) }); notify("บันทึกบิลซื้อแล้ว"); await onSaved(); }
    catch (e) { notify(e.message); } finally { setSaving(false); }
  };
  return (
    <div style={overlay} onClick={onClose}><div style={card} onClick={e => e.stopPropagation()}>
      <div style={{ display: "flex", justifyContent: "space-between", marginBottom: 12 }}><h2 style={{ margin: 0 }}>บันทึกบิลซื้อ (ภาษีซื้อ)</h2><button className="icon-button" onClick={onClose}><X size={20} /></button></div>
      <Field label="ผู้ขาย"><select value={form.supplierId} onChange={set("supplierId")} style={{ width: "100%" }}><option value="">— เลือก —</option>{suppliers.map(s => <option key={s.id} value={s.id}>{s.name}</option>)}</select></Field>
      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
        <Field label="เลขที่บิล (ของผู้ขาย)"><input value={form.billNumber} onChange={set("billNumber")} style={{ width: "100%" }} /></Field>
        <Field label="วันที่บิล"><input type="date" value={form.billDate} onChange={set("billDate")} style={{ width: "100%" }} /></Field>
        <Field label="มูลค่าก่อน VAT"><input type="number" value={form.subtotal} onChange={set("subtotal")} style={{ width: "100%" }} /></Field>
        <Field label="VAT %"><input type="number" value={form.taxRate} onChange={set("taxRate")} style={{ width: "100%" }} /></Field>
      </div>
      <Field label="รายละเอียด"><input value={form.description} onChange={set("description")} style={{ width: "100%" }} /></Field>
      <div style={{ background: "rgba(148,163,184,0.12)", borderRadius: 10, padding: 10, display: "grid", gap: 4 }}>
        <div style={{ display: "flex", justifyContent: "space-between" }}><span>ภาษีซื้อ</span><strong>{money(taxTotal)}</strong></div>
        <div style={{ display: "flex", justifyContent: "space-between", fontWeight: 700 }}><span>รวม</span><strong>{money(grand)}</strong></div>
      </div>
      <div style={{ display: "flex", justifyContent: "flex-end", gap: 10, marginTop: 12 }}><button className="secondary-button" onClick={onClose} disabled={saving}>ยกเลิก</button><button className="primary-button" onClick={save} disabled={saving}>บันทึก</button></div>
    </div></div>
  );
}

function CertModal({ notify, onClose, onSaved }) {
  const [suppliers, setSuppliers] = useState([]);
  const [presets, setPresets] = useState([]);
  const [form, setForm] = useState({ supplierId: "", certDate: todayIso(), taxForm: "pnd53", incomeType: "ค่าบริการ", baseAmount: 0, whtRate: 3, note: "" });
  const [saving, setSaving] = useState(false);
  useEffect(() => { api.suppliers().then(r => setSuppliers(r.data)).catch(() => {}); api.whtRatePresets().then(r => setPresets(r.data)).catch(() => {}); }, []);
  const set = (k) => (e) => setForm({ ...form, [k]: e.target.value });
  // Selecting a statutory income type snaps the rate to the legal percentage; the
  // server enforces the same rule so a wrong rate cannot be issued.
  const pickIncomeType = (e) => {
    const label = e.target.value;
    const preset = presets.find(p => p.label === label);
    setForm(f => ({ ...f, incomeType: label, whtRate: preset ? preset.rate : f.whtRate }));
  };
  const matchedPreset = presets.find(p => p.label === form.incomeType);
  const wht = satang(num(form.baseAmount) * (num(form.whtRate) / 100));
  const save = async () => {
    if (!form.supplierId) return notify("เลือกผู้ขาย");
    setSaving(true);
    try { await api.createWhtCertificate({ ...form, baseAmount: String(form.baseAmount), whtRate: String(form.whtRate) }); notify("ออกหนังสือรับรองแล้ว"); await onSaved(); }
    catch (e) { notify(e.message); } finally { setSaving(false); }
  };
  return (
    <div style={overlay} onClick={onClose}><div style={card} onClick={e => e.stopPropagation()}>
      <div style={{ display: "flex", justifyContent: "space-between", marginBottom: 12 }}><h2 style={{ margin: 0 }}>หนังสือรับรองหัก ณ ที่จ่าย (50 ทวิ)</h2><button className="icon-button" onClick={onClose}><X size={20} /></button></div>
      <Field label="ผู้ขาย / ผู้ถูกหักภาษี"><select value={form.supplierId} onChange={set("supplierId")} style={{ width: "100%" }}><option value="">— เลือก —</option>{suppliers.map(s => <option key={s.id} value={s.id}>{s.name}</option>)}</select></Field>
      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
        <Field label="วันที่"><input type="date" value={form.certDate} onChange={set("certDate")} style={{ width: "100%" }} /></Field>
        <Field label="แบบยื่น"><select value={form.taxForm} onChange={set("taxForm")} style={{ width: "100%" }}><option value="pnd53">ภ.ง.ด.53 (นิติบุคคล)</option><option value="pnd3">ภ.ง.ด.3 (บุคคลธรรมดา)</option></select></Field>
        <Field label="ประเภทเงินได้"><input list="wht-income-types" value={form.incomeType} onChange={pickIncomeType} style={{ width: "100%" }} /><datalist id="wht-income-types">{presets.map(p => <option key={p.code} value={p.label} />)}</datalist></Field>
        <Field label="อัตราหัก %"><input type="number" value={form.whtRate} onChange={set("whtRate")} disabled={Boolean(matchedPreset)} title={matchedPreset ? `อัตราตามกฎหมายสำหรับ ${form.incomeType} = ${matchedPreset.rate}%` : ""} style={{ width: "100%" }} /></Field>
        <Field label="ฐานเงินได้"><input type="number" value={form.baseAmount} onChange={set("baseAmount")} style={{ width: "100%" }} /></Field>
      </div>
      <div style={{ background: "rgba(22,163,74,0.1)", borderRadius: 10, padding: 10, display: "flex", justifyContent: "space-between", fontWeight: 700 }}><span>ภาษีที่หัก</span><span>{money(wht)}</span></div>
      <div style={{ display: "flex", justifyContent: "flex-end", gap: 10, marginTop: 12 }}><button className="secondary-button" onClick={onClose} disabled={saving}>ยกเลิก</button><button className="primary-button" onClick={save} disabled={saving}>ออกเอกสาร</button></div>
    </div></div>
  );
}

function PayModal({ bill, notify, onClose, onSaved }) {
  const [amount, setAmount] = useState(bill.outstanding);
  const [saving, setSaving] = useState(false);
  const save = async () => {
    if (num(amount) <= 0 || num(amount) > bill.outstanding + 0.0001) return notify("ยอดจ่ายไม่ถูกต้อง");
    setSaving(true);
    try { await api.paySupplierBill(bill.id, String(amount)); notify("บันทึกการจ่ายแล้ว"); await onSaved(); }
    catch (e) { notify(e.message); } finally { setSaving(false); }
  };
  return (
    <div style={overlay} onClick={onClose}><div style={{ ...card, width: "min(420px,100%)" }} onClick={e => e.stopPropagation()}>
      <div style={{ display: "flex", justifyContent: "space-between", marginBottom: 12 }}><h2 style={{ margin: 0 }}>จ่ายบิล {bill.billNumber}</h2><button className="icon-button" onClick={onClose}><X size={20} /></button></div>
      <p style={{ marginTop: 0 }}>คงค้าง {money(bill.outstanding)} บาท</p>
      <Field label="ยอดที่จ่าย"><input type="number" value={amount} onChange={e => setAmount(e.target.value)} style={{ width: "100%" }} /></Field>
      <div style={{ display: "flex", justifyContent: "flex-end", gap: 10, marginTop: 12 }}><button className="secondary-button" onClick={onClose} disabled={saving}>ยกเลิก</button><button className="primary-button" onClick={save} disabled={saving}>บันทึก</button></div>
    </div></div>
  );
}

function VoidModal({ target, onClose, onConfirm }) {
  const [reason, setReason] = useState("");
  const [saving, setSaving] = useState(false);
  return (
    <div style={overlay} onClick={onClose}><div style={{ ...card, width: "min(440px,100%)" }} onClick={e => e.stopPropagation()}>
      <div style={{ display: "flex", justifyContent: "space-between", marginBottom: 12 }}><h2 style={{ margin: 0 }}>ยกเลิก {target.label}</h2><button className="icon-button" onClick={onClose}><X size={20} /></button></div>
      <textarea value={reason} onChange={e => setReason(e.target.value)} rows={3} style={{ width: "100%" }} placeholder="เหตุผล" />
      <div style={{ display: "flex", justifyContent: "flex-end", gap: 10, marginTop: 12 }}><button className="secondary-button" onClick={onClose} disabled={saving}>ปิด</button><button className="primary-button" style={{ background: "#dc2626" }} disabled={saving || !reason.trim()} onClick={async () => { setSaving(true); await onConfirm(reason.trim()); setSaving(false); }}>ยืนยัน</button></div>
    </div></div>
  );
}

function POModal({ notify, onClose, onSaved }) {
  const [suppliers, setSuppliers] = useState([]);
  const [supplierId, setSupplierId] = useState("");
  const [orderDate, setOrderDate] = useState(todayIso());
  const [taxRate, setTaxRate] = useState(7);
  const [note, setNote] = useState("");
  const [lines, setLines] = useState([{ id: "l0", productId: null, description: "", qty: 1, unit: "ชิ้น", cost: 0 }]);
  const [search, setSearch] = useState("");
  const [results, setResults] = useState([]);
  const [saving, setSaving] = useState(false);
  useEffect(() => { api.suppliers().then(r => setSuppliers(r.data)).catch(() => {}); }, []);
  const searchProducts = async (v) => { setSearch(v); if (v.trim().length < 2) { setResults([]); return; } try { setResults((await api.searchProducts(v.trim())).data.slice(0, 8)); } catch { setResults([]); } };
  const addProduct = (p) => { setLines(c => [...c, { id: `p${p.id}${c.length}`, productId: p.id, description: p.name, qty: 1, unit: p.unit, cost: p.cost ?? 0 }]); setSearch(""); setResults([]); };
  const upd = (id, patch) => setLines(c => c.map(l => l.id === id ? { ...l, ...patch } : l));
  const subtotal = lines.reduce((s, l) => satang(s + satang(num(l.qty) * num(l.cost))), 0);
  const grand = satang(subtotal + satang(subtotal * (num(taxRate) / 100)));
  const save = async () => {
    if (!supplierId) return notify("เลือกผู้ขาย");
    const valid = lines.filter(l => l.description.trim() && num(l.qty) > 0);
    if (!valid.length) return notify("เพิ่มรายการอย่างน้อย 1 รายการ");
    setSaving(true);
    try { await api.createPurchaseOrder({ supplierId, orderDate, expectedDays: 7, taxRate: String(taxRate), note: note || null, status: "ordered", lines: valid.map(l => ({ productId: l.productId || undefined, description: l.description.trim(), quantity: String(l.qty), unit: l.unit || "ชิ้น", unitCost: String(l.cost) })) }); notify("สร้างใบสั่งซื้อแล้ว"); await onSaved(); }
    catch (e) { notify(e.message); } finally { setSaving(false); }
  };
  return (
    <div style={overlay} onClick={onClose}><div style={{ ...card, width: "min(760px,100%)" }} onClick={e => e.stopPropagation()}>
      <div style={{ display: "flex", justifyContent: "space-between", marginBottom: 12 }}><h2 style={{ margin: 0 }}>สร้างใบสั่งซื้อ</h2><button className="icon-button" onClick={onClose}><X size={20} /></button></div>
      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr 1fr", gap: 10 }}>
        <Field label="ผู้ขาย"><select value={supplierId} onChange={e => setSupplierId(e.target.value)} style={{ width: "100%" }}><option value="">— เลือก —</option>{suppliers.map(s => <option key={s.id} value={s.id}>{s.name}</option>)}</select></Field>
        <Field label="วันที่สั่ง"><input type="date" value={orderDate} onChange={e => setOrderDate(e.target.value)} style={{ width: "100%" }} /></Field>
        <Field label="VAT %"><input type="number" value={taxRate} onChange={e => setTaxRate(e.target.value)} style={{ width: "100%" }} /></Field>
      </div>
      <div style={{ position: "relative", marginBottom: 8 }}>
        <label className="search-input" style={{ width: "100%" }}><Search size={18} /><input value={search} onChange={e => searchProducts(e.target.value)} placeholder="ค้นหาสินค้าเพื่อเพิ่ม (เชื่อมสต๊อก)" /></label>
        {results.length > 0 && <div style={{ position: "absolute", zIndex: 5, background: "#fff", color: "#0f172a", border: "1px solid #e2e8f0", borderRadius: 10, width: "100%", maxHeight: 200, overflowY: "auto" }}>{results.map(p => <button key={p.id} style={{ display: "block", width: "100%", textAlign: "left", padding: "8px 12px", border: "none", background: "none", cursor: "pointer" }} onClick={() => addProduct(p)}>{p.name}</button>)}</div>}
      </div>
      <div style={{ overflowX: "auto", marginBottom: 8 }}>
        <table style={{ width: "100%", minWidth: 520, borderCollapse: "collapse" }}>
          <thead><tr style={{ textAlign: "left", borderBottom: "1px solid #e2e8f0" }}><th>รายการ</th><th style={{ width: 80 }}>จำนวน</th><th style={{ width: 80 }}>หน่วย</th><th style={{ width: 100 }}>ต้นทุน/หน่วย</th><th /></tr></thead>
          <tbody>{lines.map(l => (<tr key={l.id} style={{ borderBottom: "1px solid #f1f5f9" }}><td><input value={l.description} onChange={e => upd(l.id, { description: e.target.value })} style={{ width: "100%" }} /></td><td><input type="number" value={l.qty} onChange={e => upd(l.id, { qty: e.target.value })} style={{ width: "100%" }} /></td><td><input value={l.unit} onChange={e => upd(l.id, { unit: e.target.value })} style={{ width: "100%" }} /></td><td><input type="number" value={l.cost} onChange={e => upd(l.id, { cost: e.target.value })} style={{ width: "100%" }} /></td><td><button className="icon-button" onClick={() => setLines(c => c.filter(x => x.id !== l.id))}><Ban size={15} /></button></td></tr>))}</tbody>
        </table>
      </div>
      <button className="icon-text" onClick={() => setLines(c => [...c, { id: `m${c.length}${Date.now()}`, productId: null, description: "", qty: 1, unit: "ชิ้น", cost: 0 }])}><Plus size={16} /> เพิ่มรายการ</button>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginTop: 12 }}>
        <span>รวม: <strong>{money(grand)}</strong> บาท</span>
        <div style={{ display: "flex", gap: 10 }}><button className="secondary-button" onClick={onClose} disabled={saving}>ยกเลิก</button><button className="primary-button" onClick={save} disabled={saving}>บันทึก</button></div>
      </div>
    </div></div>
  );
}

function AutoReorderModal({ notify, onClose, onSaved }) {
  const [suppliers, setSuppliers] = useState([]);
  const [supplierId, setSupplierId] = useState("");
  const [saving, setSaving] = useState(false);
  useEffect(() => { api.suppliers().then(r => setSuppliers(r.data)).catch(() => {}); }, []);
  const save = async () => {
    if (!supplierId) return notify("เลือกผู้ขาย");
    setSaving(true);
    try { const r = await api.autoReorder(supplierId); notify(`สร้างใบสั่งซื้อ (ร่าง) ${r.data.number} จากสินค้าต่ำกว่าจุดสั่งซื้อ`); await onSaved(); }
    catch (e) { notify(e.message); } finally { setSaving(false); }
  };
  return (
    <div style={overlay} onClick={onClose}><div style={{ ...card, width: "min(440px,100%)" }} onClick={e => e.stopPropagation()}>
      <div style={{ display: "flex", justifyContent: "space-between", marginBottom: 12 }}><h2 style={{ margin: 0 }}>สั่งซื้ออัตโนมัติ</h2><button className="icon-button" onClick={onClose}><X size={20} /></button></div>
      <p style={{ marginTop: 0, color: "#64748b" }}>สร้างใบสั่งซื้อ (ร่าง) จากสินค้าที่ต่ำกว่าจุดสั่งซื้อทั้งหมด</p>
      <Field label="ผู้ขาย"><select value={supplierId} onChange={e => setSupplierId(e.target.value)} style={{ width: "100%" }}><option value="">— เลือก —</option>{suppliers.map(s => <option key={s.id} value={s.id}>{s.name}</option>)}</select></Field>
      <div style={{ display: "flex", justifyContent: "flex-end", gap: 10, marginTop: 12 }}><button className="secondary-button" onClick={onClose} disabled={saving}>ยกเลิก</button><button className="primary-button" onClick={save} disabled={saving}>สร้าง</button></div>
    </div></div>
  );
}

function WhtCertPreview({ id, notify, onClose }) {
  const [data, setData] = useState(null);
  useEffect(() => { api.whtCertificate(id).then(r => setData(r.data)).catch(e => notify(e.message)); }, [id, notify]);
  const formLabel = useMemo(() => (data?.taxForm === "pnd3" ? "ภ.ง.ด.3" : "ภ.ง.ด.53"), [data]);
  if (!data) return null;
  const payer = data.payer || {};
  const supplier = data.supplierSnapshot || {};
  return (
    <div style={{ ...overlay, zIndex: 70 }} onClick={onClose}><div style={{ ...card, width: "min(760px,100%)", padding: 0 }} onClick={e => e.stopPropagation()}>
      <div style={{ display: "flex", justifyContent: "space-between", padding: "12px 16px", borderBottom: "1px solid #e2e8f0" }}>
        <strong>หนังสือรับรองการหักภาษี ณ ที่จ่าย {data.number}</strong>
        <div style={{ display: "flex", gap: 8 }}><button className="icon-text" onClick={() => window.print()}><Printer size={16} /> พิมพ์</button><button className="icon-button" onClick={onClose}><X size={20} /></button></div>
      </div>
      <div style={{ maxHeight: "78vh", overflowY: "auto", background: "#f1f5f9", padding: 16 }}>
        <div className="quotation-document printable-area" data-pdf-document style={{ "--paper-page-count": 1 }}>
          <section className="quotation-paper quotation-page first-page" data-pdf-page>
            <div className="paper-topline" />
            <div style={{ textAlign: "center", marginBottom: 12 }}>
              <h1 style={{ margin: 0 }}>หนังสือรับรองการหักภาษี ณ ที่จ่าย</h1>
              <div>ตามมาตรา 50 ทวิ แห่งประมวลรัษฎากร · แบบ {formLabel}</div>
              <div>เลขที่ {data.number}</div>
            </div>
            <section className="paper-customer">
              <div><span>ผู้มีหน้าที่หักภาษี (ผู้จ่ายเงิน)</span><strong>{payer.legalName}</strong><p>{payer.address || "-"}</p><p>เลขประจำตัวผู้เสียภาษี {payer.taxId || "-"}</p></div>
              <div><span>ผู้ถูกหักภาษี (ผู้รับเงิน)</span><strong>{supplier.name}</strong><p>{supplier.address || "-"}</p><p>เลขประจำตัวผู้เสียภาษี {supplier.taxId || "-"}</p></div>
            </section>
            <table className="paper-table">
              <thead><tr><th>ประเภทเงินได้</th><th>วันที่จ่าย</th><th>จำนวนเงินที่จ่าย</th><th>ภาษีที่หัก (อัตรา {data.whtRate}%)</th></tr></thead>
              <tbody><tr><td>{data.incomeType}</td><td>{thaiDate(data.certDate)}</td><td style={{ textAlign: "right" }}>{money(data.baseAmount)}</td><td style={{ textAlign: "right" }}>{money(data.whtAmount)}</td></tr>
                <tr><td colSpan={2} style={{ textAlign: "right", fontWeight: 700 }}>รวม</td><td style={{ textAlign: "right", fontWeight: 700 }}>{money(data.baseAmount)}</td><td style={{ textAlign: "right", fontWeight: 700 }}>{money(data.whtAmount)}</td></tr>
              </tbody>
            </table>
            <div className="paper-baht">ภาษีที่หักและนำส่ง ({bahtText(data.whtAmount)})</div>
            <footer className="paper-signatures">
              <div><span>ลงชื่อ ..................... ผู้จ่ายเงิน/ผู้หักภาษี</span><strong>( ..................... )</strong><small>{payer.legalName}</small></div>
              <div><span>วันที่ออกหนังสือ</span><strong>{thaiDate(data.certDate)}</strong></div>
            </footer>
            <div className="paper-footer"><span>{payer.legalName}</span></div>
          </section>
        </div>
      </div>
    </div></div>
  );
}
