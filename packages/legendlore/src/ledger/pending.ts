import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

/** Offline operator view of unsettled obligations, never their body, target, or binding. */
export function pendingMemoryReceipts(directory: string): { id: string; status: string }[] {
  const receipts: { id: string; status: string }[] = []
  if (!existsSync(directory)) return receipts
  for (const name of readdirSync(directory)) {
    if (!/^legend-external-[a-f0-9]{16}\.sqlite$/u.test(name)) continue
    const db = new DatabaseSync(join(directory, name), { readOnly: true })
    try {
      const rows = db
        .prepare(`SELECT id, status FROM sources WHERE status IN ('pending','sending','accepted','processing','unknown')
          UNION SELECT target_id, state FROM remote_ops WHERE state NOT IN ('deleted','failed')
          UNION SELECT item_id, 'pending_verify' FROM fact_edit_dispatches
          UNION SELECT item_id, status FROM fact_receipts WHERE status IN ('pending_verify','pending_sync','unknown')`)
        .all()
      for (const row of rows) receipts.push({ id: String(row.id), status: String(row.status) })
    } finally {
      db.close()
    }
  }
  return receipts
}
