import Decimal from 'decimal.js'

// The submit-for-approval decision, extracted from the route so it can be
// exercised directly. The route owns the side effects (finding an eligible
// approver, writing history); this owns only the question "does this document
// need a human approval step, and why".
//
// Precedence, highest first:
//   1. A per-document bypass chosen by an authorised creator.
//   2. The company switch: approvals off means nothing is ever queued.
//   3. The amount threshold: only documents at or above it are queued.

export const APPROVAL_DISABLED_NOTE = 'อนุมัติอัตโนมัติเนื่องจากปิดระบบอนุมัติ'
export const APPROVAL_BYPASS_NOTE = 'ผู้จัดทำเลือกข้ามการอนุมัติสำหรับเอกสารฉบับนี้'
export const APPROVAL_SUBMITTED_NOTE = 'ส่งขออนุมัติ'

/**
 * @param {{enabled?: boolean, approval_required_from?: string|number}} settings
 * @param {string|number} grandTotal
 * @param {boolean} approvalBypass
 * @returns {{status: 'approved'|'pending_approval', approvalRequired: boolean, note: string}}
 */
export const resolveApprovalOutcome = (settings, grandTotal, approvalBypass) => {
  const threshold = new Decimal(String(settings?.approval_required_from ?? 0))
  const total = new Decimal(String(grandTotal ?? 0))
  const approvalRequired =
    !approvalBypass && Boolean(settings?.enabled) && total.gte(threshold)

  if (approvalRequired) {
    return { status: 'pending_approval', approvalRequired: true, note: APPROVAL_SUBMITTED_NOTE }
  }
  const note = approvalBypass
    ? APPROVAL_BYPASS_NOTE
    : settings?.enabled
      ? `อนุมัติอัตโนมัติ: ยอดต่ำกว่า ${Number(threshold).toLocaleString('th-TH')} บาท`
      : APPROVAL_DISABLED_NOTE
  return { status: 'approved', approvalRequired: false, note }
}

/**
 * Whether the quotation editor should offer the approval controls at all.
 * With approvals switched off every document is confirmed on submit, so a
 * "ส่งอนุมัติ" button and a bypass checkbox describe a queue that does not
 * exist.
 */
export const approvalControlsVisible = (settings, { canBypass = false } = {}) => ({
  showSubmitAsApproval: Boolean(settings?.enabled),
  showBypassToggle: Boolean(settings?.enabled) && Boolean(canBypass),
})
