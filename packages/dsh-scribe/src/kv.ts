import { StorageError, UNIT_NAME_RE } from '@deepseek-ai/dsh-storage'

import { ScribeUnknownCommitError } from '#scribe/database'
import { SerialQueue } from '#scribe/queue'

import type { KvUnit, KvUnitDescriptor, StorageBackend } from '@deepseek-ai/dsh-storage'

import type { ScribeDatabase, ScribeSql } from '#scribe/database'

/** dsh owns validation, synchronous snapshots, notifications, and domain write ordering. */
export class ScribeKvBackend implements StorageBackend {
  private readonly units = new Map<string, Promise<ScribeKvUnit>>()
  private closing?: Promise<void>

  constructor(
    private readonly db: ScribeDatabase,
    private readonly exclusiveMedium: boolean,
  ) {}

  readonly kv = {
    open: async (descriptor: KvUnitDescriptor): Promise<KvUnit> => {
      if (this.closing !== undefined)
        throw new StorageError('closed', 'Scribe KV backend is closed')
      const { name, tables } = descriptor
      if (!UNIT_NAME_RE.test(name) || tables.some((table) => !UNIT_NAME_RE.test(table))) {
        throw new StorageError('malformed-medium', 'Invalid Scribe KV unit or table name')
      }
      if (this.units.has(name)) throw new Error(`KV unit '${name}' is already open`)
      const opening = this.open(descriptor)
      this.units.set(name, opening)
      try {
        const unit = await opening
        if (this.closing !== undefined)
          throw new StorageError('closed', 'Scribe KV backend is closed')
        return unit
      } catch (error) {
        this.units.delete(name)
        throw error
      }
    },
  }

  private async open(descriptor: KvUnitDescriptor): Promise<ScribeKvUnit> {
    const { name, version, compatibleVersions } = descriptor
    const key = [this.db.deployment, name]
    const saved = await this.db.read(async (sql) => {
      const { rows } = await sql.query<{ version: string }>(
        'SELECT version::text FROM dsh_scribe.kv_units WHERE deployment = $1 AND domain = $2',
        key,
      )
      return rows[0]
    })
    if (saved === undefined) {
      try {
        await this.db.write(async (sql) => {
          await sql.query(
            'INSERT INTO dsh_scribe.kv_units (deployment, domain, version) VALUES ($1, $2, $3)',
            [...key, version],
          )
        })
      } catch (error) {
        if (error instanceof ScribeUnknownCommitError) {
          throw new StorageError('unknown-state', error.message, { cause: error })
        }
        throw error
      }
    } else {
      const savedVersion = Number(saved.version)
      if (savedVersion !== version && compatibleVersions?.includes(savedVersion) !== true) {
        throw new StorageError(
          'version-mismatch',
          `KV unit '${name}' is version ${savedVersion}, not ${version}`,
        )
      }
    }
    return new ScribeKvUnit(this.db, descriptor, () => this.units.delete(name))
  }

  close(): Promise<void> {
    return (this.closing ??= this.disposeUnits())
  }

  private async disposeUnits(): Promise<void> {
    const opened = await Promise.allSettled(this.units.values())
    const closing: Promise<void>[] = []
    for (const result of opened) {
      if (result.status === 'fulfilled') closing.push(result.value.close())
    }
    await Promise.all(closing)
    if (this.exclusiveMedium) await this.db.close()
  }
}

class ScribeKvUnit implements KvUnit {
  private readonly queue = new SerialQueue()
  private readonly key: [string, string]
  private closing?: Promise<void>
  private failure?: StorageError

  constructor(
    private readonly db: ScribeDatabase,
    private readonly descriptor: KvUnitDescriptor,
    private readonly release: () => void,
  ) {
    this.key = [db.deployment, descriptor.name]
  }

  async loadAll() {
    return this.run(() =>
      this.db.read(async (sql) => {
        const tables: Record<string, Record<string, unknown>> = Object.fromEntries(
          this.descriptor.tables.map((table) => [table, {}]),
        )
        const { rows } = await sql.query<{
          table_name: string
          record_key: string
          value: unknown
        }>(
          `SELECT table_name, record_key, value FROM dsh_scribe.kv_records
          WHERE deployment = $1 AND domain = $2`,
          this.key,
        )
        for (const row of rows) {
          if (!Object.hasOwn(tables, row.table_name)) continue
          const records = tables[row.table_name]
          const key: unknown = JSON.parse(row.record_key)
          if (typeof key !== 'string' || Object.hasOwn(records, key)) {
            throw new StorageError(
              'malformed-medium',
              `Invalid or duplicate stored key in '${this.descriptor.name}'`,
            )
          }
          Object.defineProperty(records, key, {
            value: row.value,
            enumerable: true,
            configurable: true,
            writable: true,
          })
        }
        let global: unknown = null
        if (this.descriptor.hasGlobal) {
          const { rows: globals } = await sql.query<{ global_value: unknown }>(
            'SELECT global_value FROM dsh_scribe.kv_units WHERE deployment = $1 AND domain = $2',
            this.key,
          )
          const saved = globals[0]
          if (saved === undefined)
            throw new StorageError('malformed-medium', 'Scribe KV unit metadata is missing')
          global = saved.global_value
        }
        return { tables, global }
      }),
    )
  }

  async putRecord(table: string, key: string, value: unknown): Promise<void> {
    return this.run(async () => {
      this.checkTable(table)
      const payload = json(value)
      await this.db.write(async (sql) => {
        // This medium has one writer. The CTE replaces an existing row or
        // inserts it, without indexing a potentially long key as a btree value.
        await sql.query(
          `WITH updated AS (
            UPDATE dsh_scribe.kv_records SET value = $5::json
            WHERE deployment = $1 AND domain = $2 AND table_name = $3 AND record_key = $4
            RETURNING 1
          )
          INSERT INTO dsh_scribe.kv_records (deployment, domain, table_name, record_key, value)
          SELECT $1, $2, $3, $4, $5::json WHERE NOT EXISTS (SELECT 1 FROM updated)`,
          [...this.key, table, JSON.stringify(key), payload],
        )
        await this.stamp(sql)
      })
    })
  }

  deleteRecord(table: string, key: string): Promise<void> {
    return this.deleteRecords(table, [key])
  }

  deleteRecords(table: string, keys: readonly string[]): Promise<void> {
    const encoded = keys.map((key) => JSON.stringify(key))
    return this.run(async () => {
      this.checkTable(table)
      if (encoded.length === 0) return
      await this.db.write(async (sql) => {
        const { rowCount } = await sql.query(
          `DELETE FROM dsh_scribe.kv_records
          WHERE deployment = $1 AND domain = $2 AND table_name = $3 AND record_key = ANY($4::text[])`,
          [...this.key, table, encoded],
        )
        if (rowCount !== 0) await this.stamp(sql)
      })
    })
  }

  async setGlobal(value: unknown): Promise<void> {
    return this.run(async () => {
      if (!this.descriptor.hasGlobal)
        throw new Error(`KV unit '${this.descriptor.name}' has no global slot`)
      const payload = json(value)
      await this.db.write(async (sql) => {
        await sql.query(
          `UPDATE dsh_scribe.kv_units SET global_value = $3::json, version = $4
          WHERE deployment = $1 AND domain = $2`,
          [...this.key, payload, this.descriptor.version],
        )
      })
    })
  }

  private checkTable(table: string): void {
    if (!this.descriptor.tables.includes(table)) throw new Error(`Undeclared KV table '${table}'`)
  }

  private async stamp(sql: ScribeSql): Promise<void> {
    await sql.query(
      `UPDATE dsh_scribe.kv_units SET version = $3
        WHERE deployment = $1 AND domain = $2 AND version <> $3`,
      [...this.key, this.descriptor.version],
    )
  }

  private run<T>(work: () => Promise<T>): Promise<T> {
    if (this.closing !== undefined)
      return Promise.reject(new StorageError('closed', 'Scribe KV unit is closed'))
    return this.queue.run(async () => {
      if (this.failure !== undefined) throw this.failure
      try {
        return await work()
      } catch (error) {
        if (!(error instanceof ScribeUnknownCommitError)) throw error
        this.failure = new StorageError('unknown-state', error.message, { cause: error })
        throw this.failure
      }
    })
  }

  close(): Promise<void> {
    return (this.closing ??= this.queue.drain().then(this.release))
  }
}

function json(value: unknown): string {
  const serialized = JSON.stringify(value)
  if (serialized === undefined) throw new TypeError('Scribe KV value must be JSON serializable')
  return serialized
}
