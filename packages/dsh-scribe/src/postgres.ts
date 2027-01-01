import { HarnessError } from '@deepseek-ai/dsh-error'
import { Pool } from 'pg'

import type { ScribeDatabase, ScribeWriterLostError } from '#scribe/database'

const CONNECT_TIMEOUT_MS = 5_000
const QUERY_TIMEOUT_MS = 15_000

/** A controlled PostgreSQL connection factory exposed only by explicit opt-in. */
export interface ScribePostgres {
  deployment: string
  identity: string
  readonly signal: AbortSignal
  openPool(): Pool | Promise<Pool>
}

export class ScribePostgresRevokedError extends HarnessError {
  constructor() {
    super(
      'Scribe PostgreSQL capability is no longer available; restart the controller',
      'SCRIBE_POSTGRES_REVOKED',
    )
  }
}

export interface ScribePostgresHandle {
  readonly capability: ScribePostgres
  revoke(error: Error): Promise<void>
}

export function createScribePostgres(
  database: ScribeDatabase,
  connectionString: string,
): ScribePostgresHandle {
  const pools = new Set<Pool>()
  const authority = new AbortController()
  let revoked: Error | undefined
  let closing: Promise<void> | undefined
  let stopListening: (() => void) | undefined

  const revoke = (error: Error): Promise<void> => {
    if (closing === undefined) {
      revoked ??= error
      authority.abort(error)
      stopListening?.()
      stopListening = undefined
      const ending: Promise<void>[] = []
      for (const pool of pools) {
        pools.delete(pool)
        if (pool.ending || pool.ended) continue
        ending.push(pool.end())
      }
      closing = Promise.all(ending).then(() => undefined)
    }
    return closing
  }

  stopListening = database.onLost((error: ScribeWriterLostError) => {
    void revoke(error).catch(() => undefined)
  })

  const capability: ScribePostgres = {
    deployment: database.deployment,
    identity: database.storeId,
    signal: authority.signal,
    async openPool(): Promise<Pool> {
      if (revoked !== undefined) throw revoked
      await database.barrier()
      if (revoked !== undefined) throw revoked
      const pool = new Pool({
        connectionString,
        connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
        query_timeout: QUERY_TIMEOUT_MS,
        keepAlive: true,
        keepAliveInitialDelayMillis: 5_000,
      })
      // Keep the resolved URL out of enumerable pool options so logging or
      // serializing the returned pool cannot reveal the credential.
      Object.defineProperty(pool.options, 'connectionString', {
        value: connectionString,
        enumerable: false,
        configurable: true,
        writable: true,
      })
      pools.add(pool)
      return pool
    },
  }
  return { capability, revoke }
}
