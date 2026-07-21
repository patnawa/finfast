const waitTime = attempts => Math.min(3600, 15 * (2 ** Math.min(attempts, 8)))

export function createOutboxWorker({ db, sap, intervalMs = 15000, logger = console }) {
  let timer
  let running = false

  const loadQuotation = async (client, id) => {
    const header = await client.query(`
      SELECT q.*, row_to_json(c.*) customer
      FROM quotations q JOIN customers c ON c.id = q.customer_id
      WHERE q.id = $1`, [id])
    if (!header.rowCount) throw new Error('Quotation not found')
    const lines = await client.query(`
      SELECT qi.*, p.sap_item_code
      FROM quotation_items qi LEFT JOIN products p ON p.id = qi.product_id
      WHERE qi.quotation_id = $1 ORDER BY qi.line_no`, [id])
    return { ...header.rows[0], lines: lines.rows }
  }

  // Claiming commits on its own, before any SAP call. Holding the transaction open
  // across the call meant a lost COMMIT (crash, network drop) rolled the claim back
  // while SAP had already created the document, so the next tick created it a
  // second time. A crash now leaves the event 'processing', which is not picked up
  // again — a stuck event needing a human beats a duplicate document in SAP.
  const claimNext = async () => db.transaction(async client => {
    const selected = await client.query(`
      SELECT * FROM integration_outbox
      WHERE status IN ('pending','failed') AND next_attempt_at <= now()
      ORDER BY created_at
      FOR UPDATE SKIP LOCKED LIMIT 1`)
    if (!selected.rowCount) return null
    const event = selected.rows[0]
    await client.query(`UPDATE integration_outbox SET status='processing', locked_at=now(), locked_by=$2, attempt_count=attempt_count+1 WHERE id=$1`, [event.id, `worker-${process.pid}`])
    return event
  })

  const runEvent = async event => {
    if (event.event_type === 'customer.sap.upsert') {
      const customerResult = await db.query('SELECT * FROM customers WHERE id=$1', [event.aggregate_id])
      if (!customerResult.rowCount) throw new Error('Customer not found')
      const result = await sap.upsertBusinessPartner(customerResult.rows[0])
      await db.query(`UPDATE customers SET sap_card_code=$2, sap_sync_status='synced', sap_last_synced_at=now() WHERE id=$1`, [event.aggregate_id, result.cardCode])
    } else if (event.event_type === 'quotation.sap.create') {
      let quotation = await loadQuotation(db, event.aggregate_id)
      // Creating a quotation in SAP is not idempotent, so never repeat one that
      // already carries a DocEntry (a re-queued or double-claimed event).
      if (quotation.sap_doc_entry) return
      if (!quotation.customer.sap_card_code) {
        const result = await sap.upsertBusinessPartner(quotation.customer)
        await db.query(`UPDATE customers SET sap_card_code=$2, sap_sync_status='synced', sap_last_synced_at=now() WHERE id=$1`, [quotation.customer_id, result.cardCode])
        quotation = await loadQuotation(db, event.aggregate_id)
      }
      const result = await sap.createQuotation(quotation)
      await db.query(`UPDATE quotations SET sap_doc_entry=$2, sap_doc_num=$3, sap_sync_status='synced', sap_last_synced_at=now(), sap_error=NULL WHERE id=$1`, [event.aggregate_id, result.DocEntry, result.DocNum])
    } else throw new Error(`Unsupported integration event: ${event.event_type}`)
  }

  const processOne = async () => {
    const event = await claimNext()
    if (!event) return false
    try {
      await runEvent(event)
      await db.query(`UPDATE integration_outbox SET status='completed', processed_at=now(), last_error=NULL WHERE id=$1`, [event.id])
    } catch (error) {
      // Recorded outside the failed work. Writing this inside the same transaction
      // meant that when the failure was itself a SQL error, the transaction was
      // already aborted: the bookkeeping failed too, attempt_count rolled back, and
      // the event was retried every tick forever — re-firing the SAP call each time.
      const attempts = event.attempt_count + 1
      const terminal = attempts >= 10
      await db.query(`UPDATE integration_outbox SET status=$2, last_error=$3, next_attempt_at=now()+($4 || ' seconds')::interval WHERE id=$1`, [event.id, terminal ? 'dead_letter' : 'failed', String(error.message).slice(0, 2000), waitTime(attempts)])
      if (event.aggregate_type === 'quotation') await db.query(`UPDATE quotations SET sap_sync_status='failed', sap_error=$2 WHERE id=$1`, [event.aggregate_id, String(error.message).slice(0, 2000)])
      logger.error?.({ eventId: event.id, error: error.message }, 'SAP outbox event failed')
    }
    return true
  }

  const tick = async () => {
    if (running || !sap.enabled) return
    running = true
    try { while (await processOne()) { /* drain queue */ } }
    catch (error) { logger.error?.({ error: error.message }, 'SAP outbox worker error') }
    finally { running = false }
  }

  return {
    start() { if (!timer) { timer = setInterval(tick, intervalMs); timer.unref?.(); tick() } },
    stop() { if (timer) clearInterval(timer); timer = undefined },
    tick,
  }
}
