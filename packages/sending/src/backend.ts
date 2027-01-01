import { addAbortListener } from 'node:events'
import { join } from 'node:path'

import { PGlite } from '@electric-sql/pglite'
import { fromPglite } from 'pg-boss'

import { SendingError } from '#sending/contract'
import { EMBEDDED_DIRECTORY } from '#sending/marker'

import type { PoolClient } from 'pg'
import type { Db } from 'pg-boss'

import type { SendingBackend } from '#sending/contract'

export interface DatabaseOwner {
  readonly db: Db
  readonly signal: AbortSignal
  close(): Promise<void>
}

// Separate from Scribe's writer lock; a collision can only refuse an additional owner.
const LOCK_NAMESPACE = 0x6772696d

export async function openDatabase(
  directory: string,
  deployment: string,
  backend: SendingBackend,
): Promise<DatabaseOwner> {
  const loss = new AbortController()
  if (backend.kind === 'pglite') {
    const pg = await PGlite.create({ dataDir: join(directory, EMBEDDED_DIRECTORY) })
    return serializeDatabase(fromPglite(pg), loss.signal, () => pg.close())
  }

  const { signal: capability } = backend
  if (capability?.aborted) throw new SendingError('unavailable')
  const pool = await backend.openPool()
  let owner: PoolClient | undefined
  const lost = () => loss.abort(new SendingError('unavailable'))
  const checkPool = () => {
    if (capability?.aborted || pool.ending || pool.ended) lost()
    loss.signal.throwIfAborted()
  }
  const subscription = capability && addAbortListener(capability, lost)
  const close = async () => {
    subscription?.[Symbol.dispose]()
    owner?.release(true)
    if (!pool.ending && !pool.ended) await pool.end()
    pool.off('error', lost)
  }
  pool.on('error', lost)
  try {
    checkPool()
    const client = await pool.connect()
    owner = client
    client.on('error', lost)
    checkPool()
    const { rows } = await client.query<{ held: boolean }>(
      'SELECT pg_try_advisory_lock($1::int, hashtext($2::text)) AS held',
      [LOCK_NAMESPACE, deployment],
    )
    if (!rows[0]?.held) throw new SendingError('in_use')

    // Execute every operation on the owning session. The pool must not transparently
    // reconnect a request that lost this lock, especially during a prepared handoff.
    const db: Db = {
      async executeSql(text, values) {
        checkPool()
        try {
          const result = await client.query(text, values?.length ? values : undefined)
          checkPool()
          return { rows: Array.isArray(result) ? result.flatMap((part) => part.rows) : result.rows }
        } catch (error) {
          // pg-boss sends migrations and queue creation as BEGIN ... COMMIT blocks.
          // This adapter has a pinned session, so a failed block must be rolled back.
          if (!loss.signal.aborted) await client.query('ROLLBACK').catch(lost)
          throw error
        }
      },
    }
    return serializeDatabase(db, loss.signal, close)
  } catch (error) {
    await close()
    throw error
  }
}

// Both engines pin one session. A failed multi-statement migration must finish its
// rollback before another command can run on that session.
function serializeDatabase(
  raw: Db,
  signal: AbortSignal,
  close: () => Promise<void>,
): DatabaseOwner {
  let tail = Promise.resolve()
  let closing = false
  return {
    signal,
    db: {
      async executeSql(text, values) {
        if (closing) throw new SendingError('stopped')
        const operation = tail.then(() => raw.executeSql(text, values))
        tail = operation.then(
          () => {},
          () => {},
        )
        return operation
      },
    },
    async close() {
      closing = true
      await tail
      await close()
    },
  }
}
