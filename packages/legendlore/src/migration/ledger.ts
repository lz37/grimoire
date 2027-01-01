import { createHash } from 'node:crypto'
import { existsSync, lstatSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'

import { REMOTE_STATUSES } from '#legendlore/common/types'
import { field, MigrationError, segment } from '#legendlore/migration/files'

import type { LedgerInput } from '#legendlore/migration/config'
import type { LegacyDocumentRef } from '#legendlore/migration/provider'

export const MAX_LEGACY_ROWS = 4096
export const MAX_HANDOFF_BYTES = 64 * 1024
const MAX_LEDGER_BYTES = 256 * 1024 * 1024

export interface LegacySource {
  readonly ref: LegacyDocumentRef
  readonly oldSpace: string
  readonly revision: string
  readonly status: string
  readonly operationId: string | null
  readonly attempts: number
  readonly recordId?: string
}

export interface LegacySuppression {
  readonly ref: LegacyDocumentRef
  readonly kind: 'source' | 'fact' | 'factVersion'
  readonly revision?: string
}

export interface OldLedger {
  readonly sources: readonly LegacySource[]
  readonly suppressions: readonly LegacySuppression[]
  readonly originals: number
  readonly localOnly: number
  readonly cachedFacts: number
  readonly cachedObservations: number
  readonly pendingCleanup: number
  readonly oldReceipts: number
  readonly conflicts: number
}

function database<T>(path: string, read: (db: DatabaseSync) => T): T {
  try {
    const info = lstatSync(path)
    if (
      !info.isFile() ||
      info.size > MAX_LEDGER_BYTES ||
      ['-wal', '-shm', '-journal'].some((suffix) => existsSync(path + suffix))
    ) {
      throw new MigrationError(
        'Legacy ledger must be a bounded, standalone backup without SQLite sidecars',
      )
    }
    const uri = pathToFileURL(path)
    uri.searchParams.set('immutable', '1')
    const db = new DatabaseSync(uri.href, {
      readOnly: true,
      allowExtension: false,
      limits: { length: 256 * 1024, attach: 0 },
    })
    try {
      db.exec('PRAGMA trusted_schema = OFF')
      const version = db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get()?.value
      if (version !== '1') throw new MigrationError('Unsupported legacy ledger schema')
      return read(db)
    } finally {
      db.close()
    }
  } catch (error) {
    if (error instanceof MigrationError) throw error
    throw new MigrationError('Cannot read legacy ledger backup')
  }
}

function required(value: unknown): string {
  if (!field(value)) throw new MigrationError('Invalid legacy ledger field')
  return value
}

function reference(
  input: LedgerInput,
  salt: string,
  space: string,
  id: unknown,
): LegacyDocumentRef {
  if (!segment(id)) throw new MigrationError('Invalid legacy ledger document reference')
  const tag = `lore-${salt}-${createHash('sha256').update(space).digest('hex').slice(0, 16)}`
  const bank =
    input.bankMode === 'shared'
      ? input.bank
      : `grimoire-${createHash('sha256').update(tag).digest('hex').slice(0, 32)}`
  return { bank, tag, id }
}

function status(value: unknown): string {
  const accepted = REMOTE_STATUSES.find((candidate) => candidate === value)
  if (accepted === undefined) throw new MigrationError('Unknown legacy ledger delivery state')
  return accepted
}

function attempt(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0)
    throw new MigrationError('Invalid legacy ledger delivery state')
  return value
}

export function readLedger(input: LedgerInput): OldLedger {
  return database(input.ledger, (db) => {
    const salt = db.prepare("SELECT value FROM meta WHERE key = 'store_salt'").get()?.value
    if (typeof salt !== 'string' || !/^[a-f0-9]{32}$/u.test(salt))
      throw new MigrationError('Invalid legacy ledger scope salt')
    let remainingRows = MAX_LEGACY_ROWS
    function rows(query: string) {
      const results = db.prepare(`${query} LIMIT ?`).all(remainingRows + 1)
      remainingRows -= results.length
      if (remainingRows < 0) throw new MigrationError('Legacy ledger exceeds the offline row limit')
      return results
    }
    const ref = (space: unknown, id: unknown) => reference(input, salt, required(space), id)
    const sources = new Map<string, LegacySource>()
    const suppressions: LegacySuppression[] = []
    let localOnly = 0
    let originals = 0
    let cachedFacts = 0
    let cachedObservations = 0
    let pendingCleanup = 0
    let oldReceipts = 0
    let conflicts = 0
    for (const row of rows(
      'SELECT id, space, revision, status, operation_id, attempts FROM sources ORDER BY id',
    )) {
      const oldSpace = required(row.space)
      const source: LegacySource = {
        ref: ref(oldSpace, row.id),
        oldSpace,
        revision: required(row.revision),
        status: status(row.status),
        operationId: required(row.operation_id),
        attempts: attempt(row.attempts),
      }
      sources.set(source.ref.id, source)
      oldReceipts += 1
    }
    for (const row of rows(`SELECT id, space, state, fallback, remote_doc_id, remote_revision, remote_status, remote_operation_id, remote_attempts,
        text <> '' AS has_original FROM records ORDER BY id`)) {
      if (row.state === 'active' && row.has_original === 1) originals += 1
      if (row.remote_doc_id === null) {
        if (row.state === 'active' && row.has_original === 1) localOnly += 1
        continue
      }
      const oldSpace = required(row.space)
      const document = ref(oldSpace, row.remote_doc_id)
      if (row.state !== 'active') {
        suppressions.push({ ref: document, kind: 'source' })
        continue
      }
      const revision = required(row.remote_revision)
      const remoteStatus = status(row.remote_status)
      const operationId =
        row.remote_operation_id === null ? null : required(row.remote_operation_id)
      const attempts = attempt(row.remote_attempts)
      const recordId = row.fallback === 1 && row.has_original === 1 ? required(row.id) : undefined
      const existing = sources.get(document.id)
      if (existing !== undefined) {
        if (
          existing.oldSpace !== oldSpace ||
          existing.revision !== revision ||
          existing.status !== remoteStatus ||
          existing.operationId !== operationId ||
          existing.attempts !== attempts ||
          existing.recordId !== undefined
        ) {
          conflicts += 1
          suppressions.push(
            { ref: existing.ref, kind: 'source' },
            { ref: document, kind: 'source' },
          )
          continue
        }
      } else if (operationId !== null) oldReceipts += 1
      sources.set(document.id, {
        ref: document,
        oldSpace,
        revision,
        status: remoteStatus,
        operationId,
        attempts,
        recordId,
      })
    }
    for (const row of rows(
      'SELECT space, source_id FROM invalid_sources ORDER BY space, source_id',
    ))
      suppressions.push({ ref: ref(row.space, row.source_id), kind: 'source' })
    for (const row of rows('SELECT space, item_id FROM invalid_items ORDER BY space, item_id'))
      suppressions.push({ ref: ref(row.space, row.item_id), kind: 'fact' })
    for (const row of rows(
      'SELECT space, item_id, revision FROM invalid_versions ORDER BY space, item_id, revision',
    ))
      suppressions.push({
        ref: ref(row.space, row.item_id),
        kind: 'factVersion',
        revision: required(row.revision),
      })
    for (const row of rows(
      'SELECT space, kind, target_id, state FROM remote_ops ORDER BY space, kind, target_id',
    )) {
      if (row.kind !== 'delete_source' && row.kind !== 'forget_record')
        throw new MigrationError('Unknown legacy cleanup operation')
      if (row.state !== 'deleted') pendingCleanup += 1
      oldReceipts += 1
      suppressions.push({
        ref: ref(row.space, row.target_id),
        kind: row.kind === 'delete_source' ? 'source' : 'fact',
      })
    }
    if (
      db
        .prepare(
          "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'fact_edit_dispatches'",
        )
        .get() !== undefined
    ) {
      for (const row of rows(
        'SELECT space, source_id FROM fact_edit_dispatches ORDER BY space, item_id, revision',
      )) {
        pendingCleanup += 1
        suppressions.push({ ref: ref(row.space, row.source_id), kind: 'source' })
      }
    }
    if (
      db
        .prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'fact_receipts'")
        .get() !== undefined
    ) {
      for (const row of rows(
        'SELECT space, item_id, revision, status FROM fact_receipts ORDER BY space, item_id',
      )) {
        oldReceipts += 1
        if (row.status === 'conflict') continue
        const target = ref(row.space, row.item_id)
        if (row.status === 'edited') {
          suppressions.push({ ref: target, kind: 'factVersion', revision: required(row.revision) })
        } else {
          if (row.status === 'pending_verify') pendingCleanup += 1
          suppressions.push({ ref: target, kind: 'fact' })
        }
      }
    }
    for (const row of rows(
      'SELECT space, id, kind, sources FROM remote_items ORDER BY space, id',
    )) {
      if (row.kind === 'observation') cachedObservations += 1
      else if (row.kind === 'fact') {
        cachedFacts += 1
        const cached: unknown = JSON.parse(required(row.sources))
        if (!Array.isArray(cached) || cached.length !== 1) {
          conflicts += 1
          suppressions.push({ ref: ref(row.space, row.id), kind: 'fact' })
        }
      } else throw new MigrationError('Unknown legacy recalled record type')
    }
    return {
      sources: [...sources.values()],
      suppressions,
      originals,
      localOnly,
      oldReceipts,
      cachedFacts,
      cachedObservations,
      pendingCleanup,
      conflicts,
    }
  })
}

export function readUnsentOriginal(input: LedgerInput, source: LegacySource): string | undefined {
  const recordId = source.recordId
  if (recordId === undefined || source.status !== 'pending' || source.attempts !== 0)
    return undefined
  return database(input.ledger, (db) => {
    const row = db
      .prepare(`SELECT text FROM records WHERE id = ? AND space = ? AND state = 'active' AND fallback = 1
      AND remote_doc_id = ? AND remote_revision = ? AND remote_status = 'pending' AND remote_attempts = 0
      AND length(CAST(text AS BLOB)) BETWEEN 1 AND ?`)
      .get(recordId, source.oldSpace, source.ref.id, source.revision, MAX_HANDOFF_BYTES)
    return typeof row?.text === 'string' && row.text.trim() !== '' ? row.text : undefined
  })
}
