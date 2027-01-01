import { HarnessError } from '@deepseek-ai/dsh-error'
import { Client, DatabaseError } from 'pg'

import { SerialQueue } from '#scribe/queue'
import { CREATE_SCHEMA, SCHEMA_VERSION } from '#scribe/schema'

import type { QueryResult, QueryResultRow } from 'pg'

const LOCK_NAMESPACE = 0x73637262
const NO_LOCK = 0

export class ScribeWriterLostError extends HarnessError {
  constructor() {
    super(
      'Scribe lost its PostgreSQL writer connection; restart the controller',
      'SCRIBE_WRITER_LOST',
    )
  }
}

export class ScribeUnknownCommitError extends HarnessError {
  constructor() {
    super(
      'Scribe did not receive a PostgreSQL commit result; restart and inspect durable state before retrying',
      'SCRIBE_COMMIT_UNKNOWN',
    )
  }
}

/** The stored schema version or its table must match this release. */
function schemaVersionError(): HarnessError {
  return new HarnessError(
    `Scribe requires PostgreSQL schema version ${SCHEMA_VERSION}; use the matching release or restore its backup`,
    'SCRIBE_SCHEMA_VERSION',
  )
}

/** An ordinary server ERROR proves the statement did not complete. A local timeout does not. */
function refused(error: unknown): error is DatabaseError {
  return (
    error instanceof DatabaseError &&
    error.severity === 'ERROR' &&
    error.code !== '40003' &&
    error.code?.startsWith('08') !== true
  )
}

export interface ScribeSql {
  query<Row extends QueryResultRow = Record<string, unknown>>(
    sql: string,
    values?: unknown[],
  ): Promise<QueryResult<Row>>
}

/** One physical PostgreSQL connection. No pool, reconnect, or operation replay. */
export class ScribeDatabase implements ScribeSql {
  private readonly queue = new SerialQueue()
  private lockId = NO_LOCK
  private lost?: ScribeWriterLostError
  private ending?: Promise<void>
  private closing?: Promise<void>
  private identity = ''
  private readonly lossListeners = new Set<(error: ScribeWriterLostError) => void>()

  private constructor(
    private readonly client: Client,
    readonly deployment: string,
  ) {
    client.on('error', () => this.loseOwnership())
    client.on('end', () => {
      if (this.ending === undefined) this.loseOwnership()
    })
  }

  get storeId(): string {
    return this.identity
  }

  /** Observe loss of the writer session before the next operation notices it. */
  onLost(listener: (error: ScribeWriterLostError) => void): () => void {
    if (this.lost !== undefined) {
      listener(this.lost)
      return () => {}
    }
    this.lossListeners.add(listener)
    return () => {
      this.lossListeners.delete(listener)
    }
  }

  static async connect(deployment: string, connectionString: string): Promise<ScribeDatabase> {
    const client = new Client({
      connectionString,
      connectionTimeoutMillis: 5_000,
      keepAlive: true,
      keepAliveInitialDelayMillis: 5_000,
      query_timeout: 15_000,
    })
    const database = new ScribeDatabase(client, deployment)
    try {
      await client.connect()
    } catch {
      await database.close()
      throw new HarnessError(
        'Cannot connect to the configured Scribe PostgreSQL database',
        'SCRIBE_CONNECT',
      )
    }
    try {
      await database.initialize()
      return database
    } catch (error) {
      await database.close()
      throw error
    }
  }

  private async initialize(): Promise<void> {
    await this.query(`
      SET search_path TO pg_catalog;
      SET synchronous_commit TO on;
      SET statement_timeout TO '10s';
      SET idle_in_transaction_session_timeout TO '15s';
    `)
    await this.query(`SELECT set_config('application_name', $1, false)`, [
      `dsh-scribe:${this.deployment}`,
    ])
    if (!(await this.hasSchema())) {
      await this.transaction(async (tx) => {
        await tx.query('SELECT pg_advisory_xact_lock($1, $2)', [LOCK_NAMESPACE, NO_LOCK])
        if (!(await this.hasSchema())) await tx.query(CREATE_SCHEMA)
      })
    }

    const metadata = await this.query<{ version: number; store_id: string }>(
      'SELECT version, store_id FROM dsh_scribe.schema_version WHERE singleton',
    ).catch((error: unknown) => {
      if (error instanceof DatabaseError && error.code === '42P01') throw schemaVersionError()
      throw error
    })
    const schema = metadata.rows[0]
    if (schema?.version !== SCHEMA_VERSION) throw schemaVersionError()
    this.identity = schema.store_id

    const deployment = [this.deployment]
    const lookup = () =>
      this.query<{ lock_id: number }>(
        'SELECT lock_id FROM dsh_scribe.deployments WHERE deployment = $1',
        deployment,
      )
    let row = (await lookup()).rows[0]
    if (row === undefined) {
      await this.query(
        'INSERT INTO dsh_scribe.deployments (deployment) VALUES ($1) ON CONFLICT DO NOTHING',
        deployment,
      )
      row = (await lookup()).rows[0]
    }
    if (row === undefined) throw new Error('Scribe deployment identity disappeared')
    const lock = await this.query<{ acquired: boolean }>(
      'SELECT pg_try_advisory_lock($1, $2) AS acquired',
      [LOCK_NAMESPACE, row.lock_id],
    )
    if (!lock.rows[0]?.acquired) {
      throw new HarnessError(
        `Scribe deployment '${this.deployment}' already has a writer`,
        'SCRIBE_WRITER_BUSY',
      )
    }
    this.lockId = row.lock_id
    await this.assertOwnership()
  }

  private async hasSchema(): Promise<boolean> {
    const { rows } = await this.query<{ present: boolean }>(
      // A bootstrapper may have waited for another writer's DDL. Read the
      // current statement snapshot rather than a cached namespace lookup.
      "SELECT EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'dsh_scribe') AS present",
    )
    return rows[0]?.present
  }

  private async assertOwnership(): Promise<void> {
    const { rows } = await this.query<{ held: boolean }>(
      `SELECT EXISTS (
        SELECT 1 FROM pg_locks
        WHERE locktype = 'advisory' AND pid = pg_backend_pid() AND granted
          AND mode = 'ExclusiveLock' AND classid = $1::oid AND objid = $2::oid
          AND objsubid = 2
          AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
      ) AS held`,
      [LOCK_NAMESPACE, this.lockId],
    )
    if (!rows[0]?.held) throw this.loseOwnership()
  }

  private loseOwnership(): ScribeWriterLostError {
    if (this.lost === undefined) {
      this.lost = new ScribeWriterLostError()
      for (const listener of this.lossListeners) listener(this.lost)
      this.lossListeners.clear()
    }
    // With no COMMIT, ending the session discards any open transaction. With
    // an unobserved COMMIT, never use this connection or repeat its work.
    void this.end().catch(() => undefined)
    return this.lost
  }

  private end(): Promise<void> {
    return (this.ending ??= this.client.end())
  }

  async query<Row extends QueryResultRow>(
    sql: string,
    values?: unknown[],
  ): Promise<QueryResult<Row>> {
    if (this.lost !== undefined) throw this.lost
    try {
      return await this.client.query<Row>(sql, values)
    } catch (error) {
      throw refused(error) ? error : this.loseOwnership()
    }
  }

  read<T>(work: (sql: ScribeSql) => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (this.closing !== undefined) return Promise.reject(new ScribeWriterLostError())
    return this.queue.run(async () => {
      signal?.throwIfAborted()
      if (this.lost !== undefined) throw this.lost
      return work(this)
    })
  }

  write<T>(work: (sql: ScribeSql) => Promise<T>, signal?: AbortSignal): Promise<T> {
    return this.read(() => this.transaction(work), signal)
  }

  barrier(signal?: AbortSignal): Promise<void> {
    return this.read(() => this.assertOwnership(), signal)
  }

  private async rollback(reason: unknown): Promise<never> {
    if (this.lost === undefined) {
      try {
        await this.query('ROLLBACK')
      } catch (error) {
        this.loseOwnership()
        throw new AggregateError([reason, error], 'Scribe could not finish PostgreSQL rollback', {
          cause: error,
        })
      }
    }
    throw reason
  }

  private async transaction<T>(work: (sql: ScribeSql) => Promise<T>): Promise<T> {
    await this.query('BEGIN ISOLATION LEVEL READ COMMITTED')
    let result: T
    try {
      result = await work(this)
      // Checked before every durable commit, on the same server session and
      // transaction. If that server session dies, it cannot commit elsewhere.
      if (this.lockId !== NO_LOCK) await this.assertOwnership()
    } catch (error) {
      return this.rollback(error)
    }
    if (this.lost !== undefined) throw this.lost
    let command: string
    try {
      const reply = await this.client.query('COMMIT')
      command = reply.command
    } catch (error) {
      if (refused(error)) return this.rollback(error)
      this.loseOwnership()
      throw new ScribeUnknownCommitError()
    }
    if (command !== 'COMMIT') throw new Error('PostgreSQL rolled back the Scribe transaction')
    return result
  }

  close(): Promise<void> {
    return (this.closing ??= this.queue.drain().then(() => this.end()))
  }
}
