// Delivers an outbound message. Real LINE push needs LINE_CHANNEL_ACCESS_TOKEN
// and the customer's LINE userId as `recipient`. When no live channel is
// configured (or the recipient has no LINE id), delivery is stubbed as 'sent'
// with stub=true so the surrounding workflow (reminders, receipts) still works
// and is testable end to end. Plug a real token in config to go live.
export const deliverMessage = async (config, message) => {
  const token = config?.LINE_CHANNEL_ACCESS_TOKEN
  const looksLikeLineId = typeof message.recipient === 'string' && /^U[0-9a-f]{32}$/i.test(message.recipient)
  if (message.channel === 'line' && token && looksLikeLineId) {
    try {
      const response = await fetch('https://api.line.me/v2/bot/message/push', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify({ to: message.recipient, messages: [{ type: 'text', text: message.body }] }),
        signal: AbortSignal.timeout(8000),
      })
      if (!response.ok) return { status: 'failed', stub: false, error: `LINE push ${response.status}` }
      return { status: 'sent', stub: false, error: null }
    } catch (error) {
      return { status: 'failed', stub: false, error: String(error?.message || error) }
    }
  }
  return { status: 'sent', stub: true, error: 'stub-delivery (no live channel configured)' }
}
