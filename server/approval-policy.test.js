import test from 'node:test'
import assert from 'node:assert/strict'
import {
  APPROVAL_BYPASS_NOTE,
  APPROVAL_DISABLED_NOTE,
  APPROVAL_SUBMITTED_NOTE,
  approvalControlsVisible,
  resolveApprovalOutcome,
} from './approval-policy.js'

const OFF = { enabled: false, approval_required_from: '0.00' }
const ON_FROM_ZERO = { enabled: true, approval_required_from: '0.00' }
const ON_FROM_50K = { enabled: true, approval_required_from: '50000.00' }

test('approvals switched off never queue a document', () => {
  for (const total of ['0', '1', '49999.99', '50000', '9999999.99']) {
    const outcome = resolveApprovalOutcome(OFF, total, false)
    assert.equal(outcome.status, 'approved', `total ${total} must auto-approve`)
    assert.equal(outcome.approvalRequired, false)
    assert.equal(outcome.note, APPROVAL_DISABLED_NOTE)
  }
})

test('the company switch outranks the threshold', () => {
  // A threshold of 0 would queue everything if the switch were ignored, which
  // is exactly the bug the quotation page showed: approvals off, yet the page
  // still offered "ส่งอนุมัติ".
  assert.equal(resolveApprovalOutcome({ ...OFF, approval_required_from: '0' }, '1000000', false).status, 'approved')
  assert.equal(resolveApprovalOutcome(ON_FROM_ZERO, '1000000', false).status, 'pending_approval')
})

test('the threshold is inclusive at its boundary', () => {
  assert.equal(resolveApprovalOutcome(ON_FROM_50K, '49999.99', false).status, 'approved')
  assert.equal(resolveApprovalOutcome(ON_FROM_50K, '50000.00', false).status, 'pending_approval')
  assert.equal(resolveApprovalOutcome(ON_FROM_50K, '50000.01', false).status, 'pending_approval')
})

test('the threshold compares exact decimals, not floats', () => {
  // 0.1 + 0.2 style drift must never decide whether a document needs approval.
  const settings = { enabled: true, approval_required_from: '0.30' }
  assert.equal(resolveApprovalOutcome(settings, '0.30', false).status, 'pending_approval')
  assert.equal(resolveApprovalOutcome(settings, '0.29', false).status, 'approved')
  const big = { enabled: true, approval_required_from: '70000000000000.00' }
  assert.equal(resolveApprovalOutcome(big, '69999999999999.99', false).status, 'approved')
  assert.equal(resolveApprovalOutcome(big, '70000000000000.00', false).status, 'pending_approval')
})

test('a per-document bypass outranks everything', () => {
  const outcome = resolveApprovalOutcome(ON_FROM_ZERO, '9999999', true)
  assert.equal(outcome.status, 'approved')
  assert.equal(outcome.approvalRequired, false)
  assert.equal(outcome.note, APPROVAL_BYPASS_NOTE)
})

test('a queued document records why it was queued', () => {
  const outcome = resolveApprovalOutcome(ON_FROM_50K, '60000', false)
  assert.equal(outcome.status, 'pending_approval')
  assert.equal(outcome.approvalRequired, true)
  assert.equal(outcome.note, APPROVAL_SUBMITTED_NOTE)
})

test('an auto-approval under the threshold says so', () => {
  const outcome = resolveApprovalOutcome(ON_FROM_50K, '1000', false)
  assert.equal(outcome.status, 'approved')
  assert.match(outcome.note, /อนุมัติอัตโนมัติ: ยอดต่ำกว่า/)
  assert.notEqual(outcome.note, APPROVAL_DISABLED_NOTE)
})

test('missing or malformed settings fail closed to auto-approval', () => {
  // A company with no approval_settings row must still be able to submit.
  for (const settings of [undefined, null, {}, { enabled: false }]) {
    assert.equal(resolveApprovalOutcome(settings, '1000', false).status, 'approved')
  }
  // enabled with no threshold behaves as a threshold of zero.
  assert.equal(resolveApprovalOutcome({ enabled: true }, '0', false).status, 'pending_approval')
})

test('the editor hides approval controls when approvals are off', () => {
  assert.deepEqual(approvalControlsVisible(OFF, { canBypass: true }), {
    showSubmitAsApproval: false,
    showBypassToggle: false,
  })
  assert.deepEqual(approvalControlsVisible(ON_FROM_ZERO, { canBypass: true }), {
    showSubmitAsApproval: true,
    showBypassToggle: true,
  })
  // The bypass toggle additionally needs the per-user permission.
  assert.deepEqual(approvalControlsVisible(ON_FROM_ZERO, { canBypass: false }), {
    showSubmitAsApproval: true,
    showBypassToggle: false,
  })
})
