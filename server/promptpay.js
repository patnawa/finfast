// PromptPay QR payload (EMVCo Merchant-Presented QR, Thai PromptPay profile).
// Produces the exact string a bank app scans to prefill a transfer. Pure and
// deterministic so it can be unit-tested and rendered as a QR on the client.

const tlv = (tag, value) => tag + String(value.length).padStart(2, '0') + value

// CRC-16/CCITT-FALSE: poly 0x1021, init 0xFFFF, no reflection, no final xor.
export const crc16 = (payload) => {
  let crc = 0xffff
  for (let i = 0; i < payload.length; i++) {
    crc ^= payload.charCodeAt(i) << 8
    for (let bit = 0; bit < 8; bit++) {
      crc = (crc & 0x8000) ? ((crc << 1) ^ 0x1021) : (crc << 1)
      crc &= 0xffff
    }
  }
  return crc.toString(16).toUpperCase().padStart(4, '0')
}

// target: mobile (0812345678), national/tax id (13 digits) or e-wallet (15 digits).
// amount: optional number; when present the QR is dynamic (pre-filled amount).
export const buildPromptPayPayload = (target, amount = null) => {
  const id = String(target ?? '').replace(/\D/g, '')
  if (!id) throw new Error('invalid promptpay target')

  const AID = 'A000000677010111'
  let account
  if (id.length === 13) account = tlv('00', AID) + tlv('02', id)          // national id / tax id
  else if (id.length === 15) account = tlv('00', AID) + tlv('03', id)     // e-wallet id
  else {                                                                  // mobile number
    const local = id.replace(/^0+/, '')
    const msisdn = ('0'.repeat(13) + '66' + local).slice(-13)
    account = tlv('00', AID) + tlv('01', msisdn)
  }

  const hasAmount = amount !== null && amount !== undefined && Number(amount) > 0
  let payload =
    tlv('00', '01') +
    tlv('01', hasAmount ? '12' : '11') +
    tlv('29', account) +
    tlv('53', '764') +
    (hasAmount ? tlv('54', Number(amount).toFixed(2)) : '') +
    tlv('58', 'TH')
  payload += '6304' + crc16(payload + '6304')
  return payload
}
