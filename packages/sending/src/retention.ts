import type { Db, Queue } from 'pg-boss'

import type { SendingState } from '#sending/contract'

export const RETRY_LIMIT = 2
const RETRY_DELAY = "interval '1 second'"
const RECOVERY_SECONDS = 15 * 60
export const queueOptions = {
  policy: 'singleton',
  retryLimit: 0,
  expireInSeconds: 60,
  retentionSeconds: 24 * 60 * 60,
  deleteAfterSeconds: RECOVERY_SECONDS,
} satisfies Omit<Queue, 'name'>

export interface QueueRows {
  recoverOwner(): Promise<void>
  empty(): Promise<boolean>
  hasQueue(name: string): Promise<boolean>
  inspect(name: string, id: string): Promise<SendingState | undefined>
  cancel(name: string, id: string): Promise<boolean>
  retry(name: string, id: string, attempt?: number, mode?: 'defer'): Promise<boolean>
}

// pg-boss owns fetching, lease exclusivity, and periodic cleanup. These scoped queries
// add the admission and retention rules not provided by its stock manual settlement API.
export function retention(db: Db, schema: string): QueueRows {
  const table = `${schema}.job`
  const deadline = `LEAST(started_on + expire_seconds * interval '1 second', keep_until)`
  const active = `state = 'active' AND ${deadline} > clock_timestamp()`
  const abandoned = `(state = 'failed' OR (state = 'active' AND ${deadline} <= clock_timestamp()))`
  const recoveryWindow = `interval '${RECOVERY_SECONDS} seconds'`

  return {
    async recoverOwner() {
      // A previous owner's active attempt is abandoned even if its original deadline is
      // in the future. Do not replay its text or refresh an already elapsed retention.
      await db.executeSql(`
        UPDATE ${table} SET state = 'failed', output = NULL,
          completed_on = LEAST(${deadline}, clock_timestamp())
        WHERE state = 'active';
        DELETE FROM ${table}
        WHERE keep_until <= clock_timestamp()
          OR (state = 'failed' AND completed_on + ${recoveryWindow} <= clock_timestamp());
      `)
    },
    async empty() {
      const { rows } = await db.executeSql(`SELECT 1 FROM ${table} LIMIT 1`)
      return rows.length === 0
    },
    async hasQueue(name: string) {
      const { rows } = await db.executeSql(`SELECT 1 FROM ${schema}.queue WHERE name = $1`, [name])
      return rows.length !== 0
    },
    async inspect(name: string, id: string) {
      const { rows } = await db.executeSql(
        `SELECT CASE
          WHEN ${active} THEN 'active'
          WHEN state < 'active' AND keep_until > clock_timestamp() THEN 'pending'
          ELSE 'expired'
        END AS status FROM ${table} WHERE name = $1 AND id = $2::uuid`,
        [name, id],
      )
      const status: unknown = rows[0]?.status
      if (status === 'active' || status === 'pending' || status === 'expired') return status
      return undefined
    },
    async cancel(name: string, id: string) {
      const { rows } = await db.executeSql(
        `DELETE FROM ${table} WHERE name = $1 AND id = $2::uuid
          AND NOT (${active}) RETURNING id`,
        [name, id],
      )
      return rows.length === 1
    },
    async retry(name, id, attempt, mode) {
      const condition =
        attempt === undefined
          ? `${abandoned} AND COALESCE(completed_on, ${deadline}) + ${recoveryWindow} > clock_timestamp()`
          : `${active} AND retry_count = $4`
      // A voluntarily settled preflight claim may be taken without incrementing
      // pg-boss's retry count. Abandoned claims keep the original attempt fence.
      const defer = attempt !== undefined && mode === 'defer'
      const start = defer ? 'clock_timestamp()' : `clock_timestamp() + ${RETRY_DELAY}`
      const values: unknown[] = [name, id, defer ? null : RETRY_LIMIT]
      if (attempt !== undefined) values.push(attempt)
      const { rows } = await db.executeSql(
        `UPDATE ${table} SET state = 'retry', start_after = ${start},
          completed_on = NULL, output = NULL ${defer ? ', started_on = NULL' : ''}
        WHERE name = $1 AND id = $2::uuid AND ($3::int IS NULL OR retry_count < $3) AND ${condition}
          AND keep_until > ${start} RETURNING id`,
        values,
      )
      return rows.length === 1
    },
  }
}
