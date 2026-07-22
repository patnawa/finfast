import {
  Activity, ALargeSmall, BarChart3, Box, Building2, ClipboardList, FileSpreadsheet,
  FileText, History, Import, LayoutDashboard, Menu, PackageSearch, Plus,
  Search, Settings, ShieldCheck, Sparkles, Users, X,
  KeyRound, LogOut, LogIn, Truck, ReceiptText, Receipt, ShoppingCart,
} from 'lucide-react'

export const navItems = [
  { id: 'dashboard', label: 'ภาพรวม', icon: LayoutDashboard },
  { id: 'quotes', label: 'ใบเสนอราคา', icon: FileText },
  { id: 'invoices', label: 'ใบแจ้งหนี้', icon: ReceiptText },
  { id: 'receipts', label: 'ใบเสร็จรับเงิน', icon: Receipt },
  { id: 'purchases', label: 'จัดซื้อ/เจ้าหนี้', icon: ShoppingCart },
  { id: 'reports', label: 'รายงานการเงิน', icon: BarChart3 },
  { id: 'customers', label: 'ข้อมูลลูกค้า', icon: Users },
  { id: 'catalog', label: 'คลังสินค้า', icon: PackageSearch },
  { id: 'shipping', label: 'ค่าขนส่ง', icon: Truck },
  { id: 'import', label: 'นำเข้าข้อมูล', icon: Import },
]

export const systemNavItems = [
  { id: 'history', label: 'ประวัติใบเสนอราคา', icon: History },
  { id: 'approvals', label: 'อนุมัติเอกสาร', icon: ClipboardList },
  { id: 'users', label: 'ผู้ใช้งานและสิทธิ์', icon: ShieldCheck },
  { id: 'login-activity', label: 'ประวัติเข้าใช้งาน', icon: LogIn },
  { id: 'audit', label: 'Audit Log', icon: Activity },
  { id: 'company', label: 'ข้อมูลบริษัท', icon: Building2 },
  { id: 'settings', label: 'ตั้งค่า', icon: Settings },
]

export const allNavItems = [...navItems, ...systemNavItems]

export function Sidebar({ page, onNavigate, open, onClose, user, allowedPages = [], simpleMode = false, onToggleSimple, onLogout, onProfile }) {
  return <>
    <aside className={`sidebar ${open ? 'sidebar-open' : ''}`}>
      <div className="brand">
        <div className="brand-mark"><span /></div>
        <div><strong>Finfast Quote</strong><small>Quotation studio</small></div>
        <button className="icon-button sidebar-close" onClick={onClose} aria-label="ปิดเมนู"><X size={20} /></button>
      </div>
      <nav className="main-nav">
        <p className="nav-label">เวิร์กสเปซ</p>
        {navItems.filter(item => allowedPages.includes(item.id)).map(({ id, label, icon: Icon }) => (
          <button key={id} className={page === id ? 'active' : ''} onClick={() => { onNavigate(id); onClose() }}>
            <Icon size={19} strokeWidth={1.8} /><span>{label}</span>
          </button>
        ))}
        <p className="nav-label secondary">จัดการระบบ</p>
        {systemNavItems.filter(item => allowedPages.includes(item.id)).map(({ id, label, icon: Icon }) => <button key={id} className={page === id ? 'active' : ''} onClick={() => { onNavigate(id); onClose() }}><Icon size={19} /><span>{label}</span></button>)}
      </nav>
      {onToggleSimple && (
        <button
          onClick={onToggleSimple}
          title={simpleMode ? 'แสดงเมนูขั้นสูงทั้งหมด' : 'ซ่อนเมนูขั้นสูง (โหมดง่าย)'}
          style={{ display: 'flex', alignItems: 'center', gap: 8, margin: '4px 12px 8px', padding: '8px 12px', borderRadius: 10, border: '1px solid rgba(148,163,184,0.3)', background: simpleMode ? 'rgba(37,99,235,0.12)' : 'transparent', color: 'inherit', cursor: 'pointer', fontSize: 13 }}
        >
          <Sparkles size={16} />
          <span>{simpleMode ? 'โหมดง่าย · เปิดอยู่' : 'แสดงเมนูทั้งหมด'}</span>
        </button>
      )}
      <div className="sidebar-card">
        <div className="sidebar-card-icon"><Sparkles size={18} /></div>
        <div><strong>Smart Import</strong><p>นำเข้า Excel, CSV, Word · พรีวิว PDF</p></div>
      </div>
      <div className="user-card authenticated-user">
        <button className="user-profile-button" onClick={onProfile}><div className="avatar">{user?.displayName?.slice(0,1) || 'U'}<i /></div><div><strong>{user?.displayName}</strong><small>{user?.jobTitle || user?.role}</small></div><KeyRound size={15} /></button><button className="sidebar-logout" onClick={onLogout} title="ออกจากระบบ"><LogOut size={17} /></button>
      </div>
    </aside>
    {open && <div className="sidebar-backdrop" onClick={onClose} />}
  </>
}

export function Header({ title, subtitle, onMenu, onCreate, canCreate = true, fontScale, onFontScale }) {
  return <header className="topbar">
    <div className="topbar-title">
      <button className="icon-button mobile-menu" onClick={onMenu}><Menu size={22} /></button>
      <div><h1>{title}</h1><p>{subtitle}</p></div>
    </div>
    <div className="topbar-actions">
      <button className="font-scale-button" onClick={onFontScale} title="ปรับขนาดตัวอักษร" aria-label="ปรับขนาดตัวอักษร">
        <ALargeSmall size={20} /><span>{fontScale === 'large' ? 'ใหญ่' : fontScale === 'comfortable' ? 'สบายตา' : 'มาตรฐาน'}</span>
      </button>
      {canCreate && <button className="primary-button compact" onClick={onCreate}><Plus size={18} />สร้างใบเสนอราคา</button>}
    </div>
  </header>
}

export function MobileNav({ page, onNavigate, allowedPages = [] }) {
  return <nav className="mobile-nav">
    {navItems.filter(item => item.id !== 'import' && allowedPages.includes(item.id)).map(({ id, label, icon: Icon }) => (
      <button key={id} className={page === id ? 'active' : ''} onClick={() => onNavigate(id)}>
        <Icon size={21} /><span>{label.replace('ใบเสนอราคา', 'ใบเสนอ')}</span>
      </button>
    ))}
  </nav>
}

export function EmptyState({ onAdd }) {
  return <div className="empty-state">
    <div className="empty-icon"><Box size={30} /></div>
    <h3>ยังไม่มีรายการสินค้า</h3>
    <p>ค้นหาจากสินค้ากว่า 1,000 รายการ หรือเพิ่มรายการแบบกำหนดเอง</p>
    <button className="primary-button" onClick={onAdd}><Plus size={18} />เพิ่มสินค้า</button>
  </div>
}

export function SearchInput({ value, onChange, placeholder = 'ค้นหา...' }) {
  return <label className="search-input"><Search size={18} /><input value={value} onChange={e => onChange(e.target.value)} placeholder={placeholder} /></label>
}

export const StatIcon = ({ type }) => {
  const map = { quote: ClipboardList, product: Box, value: BarChart3, file: FileSpreadsheet }
  const Icon = map[type] || FileText
  return <Icon size={21} />
}
