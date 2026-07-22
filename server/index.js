import { config } from './config.js'
import { database, closeDatabase } from './db.js'
import { createApp } from './app.js'
import { SapB1Client } from './sap/sap-b1-client.js'
import { createOutboxWorker } from './sap/outbox-worker.js'

const sap = new SapB1Client(config)
const app = createApp({ db: database, config, sap })
const server = app.listen(config.PORT, '0.0.0.0', () => {
  console.log(`Finfast Quote API listening on http://localhost:${config.PORT}`)
  console.log(`SAP Business One integration: ${sap.enabled ? 'enabled' : 'disabled'}`)
})
server.requestTimeout = 30_000
server.headersTimeout = 35_000
server.keepAliveTimeout = 5_000
const worker = createOutboxWorker({ db: database, sap, intervalMs: config.SAP_B1_SYNC_INTERVAL_MS })
if (sap.enabled) worker.start()

const pruneAuditLogs = async () => {
  try {
    // audit_logs is append-only; the immutability trigger only permits deletes in
    // a transaction that opts in via this session flag. Retention prunes the
    // oldest rows, which leaves the surviving hash chain internally consistent.
    const result = await database.transaction(async client => {
      await client.query("SET LOCAL finfast.allow_audit_purge='on'")
      return client.query(`DELETE FROM audit_logs
        WHERE created_at < now()-($1::text||' days')::interval`, [config.AUDIT_RETENTION_DAYS])
    })
    if (result.rowCount) console.log(`Pruned ${result.rowCount} audit logs older than ${config.AUDIT_RETENTION_DAYS} days`)
  } catch (error) {
    console.error('Audit log retention cleanup failed', error)
  }
}
void pruneAuditLogs()
const auditRetentionTimer = setInterval(pruneAuditLogs, 24 * 60 * 60 * 1000)
auditRetentionTimer.unref?.()

const shutdown = async signal => {
  console.log(`${signal} received, shutting down`)
  worker.stop()
  clearInterval(auditRetentionTimer)
  const forceClose = setTimeout(() => server.closeAllConnections(), 30_000)
  forceClose.unref?.()
  await new Promise(resolve => server.close(resolve))
  clearTimeout(forceClose)
  await sap.close()
  await closeDatabase()
  process.exit(0)
}
process.on('SIGINT', () => shutdown('SIGINT'))
process.on('SIGTERM', () => shutdown('SIGTERM'))
