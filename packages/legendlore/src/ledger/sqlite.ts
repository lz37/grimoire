import { randomBytes, randomUUID } from 'node:crypto'
import { chmodSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'

import { memoryTags } from '#legendlore/common/spaces'
import { REMOTE_STATUSES } from '#legendlore/common/types'

import type { SQLOutputValue } from 'node:sqlite'

import type { SourceVersion } from '#legendlore/common/remote'
import type { LegendRemoteStatus } from '#legendlore/common/types'

export type SqlRow = Record<string, SQLOutputValue>

export interface SourceRow {
  id: string
  space: string
  revision: string
  binding: string
  node_id: string | null
  status: LegendRemoteStatus
  operation_id: string
  delivery_pending: boolean
  attempts: number
  next_ms: number
  time: string
  time_ms: number
}

export interface RemoteItemRow {
  space: string
  id: string
  revision: string
  kind: 'fact' | 'observation'
  time: string
  sources: string
}

export interface RemoteOpMetadata {
  operationId?: string
  /** Queue removal must precede a deletion receipt or provider cleanup. */
  delivery?: 'cancel' | 'purge'
  ref?: {
    id: string
    revision: string
    kind: 'fact' | 'observation'
    sources: SourceVersion[]
  }
}

export interface RemoteOpRow {
  space: string
  kind: 'delete_source' | 'forget_record'
  target_id: string
  target_revision: string
  metadata: string
  state: 'pending' | 'verify' | 'unknown' | 'failed' | 'deleted'
  attempts: number
  next_ms: number
  binding: string
  created_ms: number
  claim_token: string | null
}

interface RecoveryWork {
  kind: 'verify_source' | RemoteOpRow['kind']
  id: string
  revision: string
}

interface ReceiptCheck {
  space: string
  binding: string
  source: SourceVersion
  operationId: string
  attempt: number
}

export type RemoteOpClaim = RemoteOpRow & { claim_token: string }

export interface RemoteOpRetry {
  state: RemoteOpRow['state']
  attempts: number
  nextMs: number
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS records (
  id TEXT PRIMARY KEY,
  space TEXT NOT NULL,
  binding TEXT NOT NULL,
  revision TEXT NOT NULL,
  text TEXT NOT NULL,
  time TEXT NOT NULL,
  time_ms INTEGER NOT NULL,
  seq INTEGER NOT NULL,
  node_id TEXT,
  state TEXT NOT NULL,
  fallback INTEGER NOT NULL,
  remote_doc_id TEXT,
  remote_revision TEXT,
  remote_status TEXT NOT NULL,
  remote_operation_id TEXT,
  remote_attempts INTEGER NOT NULL DEFAULT 0,
  remote_next_ms INTEGER NOT NULL DEFAULT 0,
  verify_attempts INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS records_space ON records(space, state, time_ms, seq);
CREATE INDEX IF NOT EXISTS records_remote_doc ON records(space, remote_doc_id);
CREATE TABLE IF NOT EXISTS sources (
  id TEXT PRIMARY KEY,
  space TEXT NOT NULL,
  revision TEXT NOT NULL,
  binding TEXT NOT NULL,
  node_id TEXT,
  status TEXT NOT NULL,
  operation_id TEXT NOT NULL,
  delivery_pending INTEGER NOT NULL DEFAULT 0 CHECK (delivery_pending IN (0, 1)),
  attempts INTEGER NOT NULL DEFAULT 0,
  next_ms INTEGER NOT NULL DEFAULT 0,
  verify_attempts INTEGER NOT NULL DEFAULT 0,
  time TEXT NOT NULL,
  time_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS sources_space ON sources(space, status);
CREATE TABLE IF NOT EXISTS remote_items (
  space TEXT NOT NULL,
  id TEXT NOT NULL,
  revision TEXT NOT NULL,
  kind TEXT NOT NULL,
  time TEXT NOT NULL,
  sources TEXT NOT NULL,
  PRIMARY KEY (space, id)
);
CREATE TABLE IF NOT EXISTS invalid_sources (
  space TEXT NOT NULL,
  source_id TEXT NOT NULL,
  source_revision TEXT NOT NULL,
  PRIMARY KEY (space, source_id)
);
CREATE TABLE IF NOT EXISTS invalid_items (
  space TEXT NOT NULL,
  item_id TEXT NOT NULL,
  PRIMARY KEY (space, item_id)
);
CREATE TABLE IF NOT EXISTS invalid_versions (
  space TEXT NOT NULL,
  item_id TEXT NOT NULL,
  revision TEXT NOT NULL,
  PRIMARY KEY (space, item_id, revision)
);
CREATE TABLE IF NOT EXISTS remote_ops (
  space TEXT NOT NULL,
  kind TEXT NOT NULL,
  target_id TEXT NOT NULL,
  target_revision TEXT NOT NULL,
  metadata TEXT NOT NULL,
  state TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_ms INTEGER NOT NULL DEFAULT 0,
  binding TEXT NOT NULL,
  created_ms INTEGER NOT NULL,
  claim_token TEXT,
  claim_until_ms INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (space, kind, target_id)
);
CREATE INDEX IF NOT EXISTS remote_ops_due ON remote_ops(space, binding, next_ms, created_ms);
`

function asString(row: SqlRow, key: string): string {
  const value = row[key]
  if (typeof value !== 'string') {
    throw new Error(`legend store: expected string column ${key}`)
  }
  return value
}

function asOptionalString(row: SqlRow, key: string): string | null {
  const value = row[key]
  if (value === null || value === undefined) return null
  if (typeof value !== 'string') {
    throw new Error(`legend store: expected nullable string column ${key}`)
  }
  return value
}

function asNumber(row: SqlRow, key: string): number {
  const value = row[key]
  if (typeof value === 'number') return value
  if (typeof value === 'bigint') return Number(value)
  throw new Error(`legend store: expected numeric column ${key}`)
}

function remoteStatus(row: SqlRow, key: string): LegendRemoteStatus {
  const value = asString(row, key)
  for (const status of REMOTE_STATUSES) if (status === value) return status
  throw new Error(`legend store: unknown remote status in ${key}`)
}

function decodeSource(row: SqlRow): SourceRow {
  return {
    id: asString(row, 'id'),
    space: asString(row, 'space'),
    revision: asString(row, 'revision'),
    binding: asString(row, 'binding'),
    node_id: asOptionalString(row, 'node_id'),
    status: remoteStatus(row, 'status'),
    operation_id: asString(row, 'operation_id'),
    delivery_pending: asNumber(row, 'delivery_pending') === 1,
    attempts: asNumber(row, 'attempts'),
    next_ms: asNumber(row, 'next_ms'),
    time: asString(row, 'time'),
    time_ms: asNumber(row, 'time_ms'),
  }
}

function decodeRemoteItem(row: SqlRow): RemoteItemRow {
  const kind = asString(row, 'kind')
  if (kind !== 'fact' && kind !== 'observation') {
    throw new Error('legend store: unknown remote item kind')
  }
  return {
    space: asString(row, 'space'),
    id: asString(row, 'id'),
    revision: asString(row, 'revision'),
    kind,
    time: asString(row, 'time'),
    sources: asString(row, 'sources'),
  }
}

function isRemoteOpKind(kind: string): kind is RemoteOpRow['kind'] {
  return kind === 'delete_source' || kind === 'forget_record'
}

function decodeRemoteOp(row: SqlRow): RemoteOpRow {
  const kind = asString(row, 'kind')
  if (!isRemoteOpKind(kind)) {
    throw new Error('legend store: unknown remote operation kind')
  }
  const state = asString(row, 'state')
  if (
    state !== 'pending' &&
    state !== 'verify' &&
    state !== 'unknown' &&
    state !== 'failed' &&
    state !== 'deleted'
  ) {
    throw new Error('legend store: unknown remote operation state')
  }
  return {
    space: asString(row, 'space'),
    kind,
    target_id: asString(row, 'target_id'),
    target_revision: asString(row, 'target_revision'),
    metadata: asString(row, 'metadata'),
    state,
    attempts: asNumber(row, 'attempts'),
    next_ms: asNumber(row, 'next_ms'),
    binding: asString(row, 'binding'),
    created_ms: asNumber(row, 'created_ms'),
    claim_token: asOptionalString(row, 'claim_token'),
  }
}

function sourceList(value: unknown): SourceVersion[] {
  if (!Array.isArray(value)) return []
  const sources: SourceVersion[] = []
  const entries: readonly unknown[] = value
  for (const entry of entries) {
    if (typeof entry !== 'object' || entry === null) continue
    if (!('id' in entry) || typeof entry.id !== 'string') continue
    if (!('revision' in entry) || typeof entry.revision !== 'string') continue
    const source: SourceVersion = { id: entry.id, revision: entry.revision }
    if ('space' in entry && typeof entry.space === 'string') source.space = entry.space
    if ('externalDocument' in entry && typeof entry.externalDocument === 'string')
      source.externalDocument = entry.externalDocument
    if ('origin' in entry && typeof entry.origin === 'string') source.origin = entry.origin
    if ('writer' in entry && typeof entry.writer === 'string') source.writer = entry.writer
    if ('proof' in entry && typeof entry.proof === 'string') source.proof = entry.proof
    sources.push(source)
  }
  return sources
}

export function decodeSources(raw: string): SourceVersion[] {
  try {
    return sourceList(JSON.parse(raw) as unknown)
  } catch {
    return []
  }
}

export function decodeRemoteOpMetadata(raw: string): RemoteOpMetadata {
  try {
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed !== 'object' || parsed === null) return {}
    const metadata: RemoteOpMetadata = {}
    if ('operationId' in parsed && typeof parsed.operationId === 'string') {
      metadata.operationId = parsed.operationId
    }
    if ('delivery' in parsed && (parsed.delivery === 'cancel' || parsed.delivery === 'purge')) {
      metadata.delivery = parsed.delivery
    }
    if ('ref' in parsed && typeof parsed.ref === 'object' && parsed.ref !== null) {
      const ref = parsed.ref
      if (
        'id' in ref &&
        typeof ref.id === 'string' &&
        'revision' in ref &&
        typeof ref.revision === 'string' &&
        'kind' in ref &&
        (ref.kind === 'fact' || ref.kind === 'observation') &&
        'sources' in ref
      ) {
        metadata.ref = {
          id: ref.id,
          revision: ref.revision,
          kind: ref.kind,
          sources: sourceList(ref.sources),
        }
      }
    }
    return metadata
  } catch {
    return {}
  }
}

/**
 * Open one configuration-domain database with its durable namespace salt.
 * The caller owns the file path (and so the config-domain separation); this
 * function owns WAL durability, schema creation and the random store salt.
 */
export function openLegendDatabase(path: string): { db: DatabaseSync; salt: string } {
  const db = new DatabaseSync(path, { timeout: 50 })
  try {
    chmodSync(path, 0o600)
  } catch {
    // A filesystem that refuses chmod still keeps the directory private; open
    // failures below remain authoritative.
  }
  try {
    db.exec('PRAGMA journal_mode = WAL')
    db.exec('PRAGMA synchronous = FULL')
    db.exec('PRAGMA foreign_keys = ON')
    let salt = ''
    writeTransaction(db, (inner) => {
      inner.exec(SCHEMA)
      if (
        !inner
          .prepare('PRAGMA table_info(sources)')
          .all()
          .some((column) => column.name === 'delivery_pending')
      ) {
        inner.exec(`ALTER TABLE sources ADD COLUMN delivery_pending INTEGER NOT NULL DEFAULT 0
          CHECK (delivery_pending IN (0, 1))`)
      }
      inner.exec("INSERT OR IGNORE INTO meta (key, value) VALUES ('schema_version', '1')")
      inner.exec("INSERT OR IGNORE INTO meta (key, value) VALUES ('generation', '0')")
      inner.exec("INSERT OR IGNORE INTO meta (key, value) VALUES ('mutation', '0')")
      inner.exec("INSERT OR IGNORE INTO meta (key, value) VALUES ('invalidation', '0')")
      inner.exec("INSERT OR IGNORE INTO meta (key, value) VALUES ('seq', '0')")
      const existing = inner.prepare("SELECT value FROM meta WHERE key = 'store_salt'").get()
      if (existing === undefined) {
        salt = randomBytes(16).toString('hex')
        inner.prepare("INSERT INTO meta (key, value) VALUES ('store_salt', ?)").run(salt)
      } else {
        salt = asString(existing, 'value')
      }
    })
    return { db, salt }
  } catch (error) {
    db.close()
    throw error
  }
}

export function readGeneration(
  db: DatabaseSync,
  key: 'generation' | 'mutation' | 'invalidation' = 'generation',
): number {
  const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(key)
  if (row === undefined) throw new Error('legend store: generation metadata is missing')
  return Number(asString(row, 'value'))
}

/** Learning a reference never flushes reads; retaining a new fact never revokes an accepted excerpt. */
export function bumpGeneration(
  db: DatabaseSync,
  reason: 'invalidation' | 'addition' | 'observed' = 'invalidation',
): void {
  db.prepare(
    `UPDATE meta SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT)
     WHERE key = 'generation' OR (key = 'mutation' AND ? <> 'observed') OR (key = 'invalidation' AND ? = 'invalidation')`,
  ).run(reason, reason)
}

export function nextSequence(db: DatabaseSync): number {
  const row = db.prepare("SELECT value FROM meta WHERE key = 'seq'").get()
  const next = row === undefined ? 1 : Number(asString(row, 'value')) + 1
  db.prepare("UPDATE meta SET value = ? WHERE key = 'seq'").run(String(next))
  return next
}

/** One write transaction, bounded by SQLite's short busy timeout. */
export function writeTransaction<T>(db: DatabaseSync, work: (db: DatabaseSync) => T): T {
  db.exec('BEGIN IMMEDIATE')
  try {
    const result = work(db)
    db.exec('COMMIT')
    return result
  } catch (error) {
    try {
      db.exec('ROLLBACK')
    } catch {
      // Preserve the original failure if SQLite already rolled back.
    }
    throw error
  }
}

export function findRecord(
  db: DatabaseSync,
  space: string,
  id: string,
): { revision: string; state: string } | undefined {
  const row = db
    .prepare('SELECT revision, state FROM records WHERE space = ? AND id = ?')
    .get(space, id)
  return row === undefined
    ? undefined
    : { revision: asString(row, 'revision'), state: asString(row, 'state') }
}

/** Whether a recalled local record is still current in one selected tag scope. */
export function localRecordCurrent(
  db: DatabaseSync,
  space: string,
  itemId: string,
  revision: string,
): boolean {
  const tags = [...new Set(memoryTags(space))]
  if (tags.length === 0) return false
  const placeholders = tags.map(() => '?').join(', ')
  const row = db
    .prepare(
      `SELECT 1 AS hit FROM records r
       WHERE r.id = ? AND r.revision = ? AND r.state = 'active'
         AND EXISTS (
           SELECT 1 FROM record_tags rt
           WHERE rt.record_id = r.id AND rt.tag IN (${placeholders})
         )
       LIMIT 1`,
    )
    .get(itemId, revision, ...tags)
  return row !== undefined
}

export function findSource(db: DatabaseSync, space: string, id: string): SourceRow | undefined {
  const row = db.prepare('SELECT * FROM sources WHERE space = ? AND id = ?').get(space, id)
  return row === undefined ? undefined : decodeSource(row)
}

export function findRemoteItem(
  db: DatabaseSync,
  space: string,
  id: string,
): RemoteItemRow | undefined {
  const row = db.prepare('SELECT * FROM remote_items WHERE space = ? AND id = ?').get(space, id)
  return row === undefined ? undefined : decodeRemoteItem(row)
}

/** A Bank's fact id is independent of the tags selected for this read. */
export function recalledRemoteItem(db: DatabaseSync, id: string): RemoteItemRow | undefined {
  const row = db.prepare('SELECT * FROM remote_items WHERE id = ?').get(id)
  return row === undefined ? undefined : decodeRemoteItem(row)
}

export function isSourceInvalid(db: DatabaseSync, space: string, sourceId: string | null): boolean {
  if (sourceId === null) return false
  return (
    db
      .prepare('SELECT 1 AS hit FROM invalid_sources WHERE space = ? AND source_id = ?')
      .get(space, sourceId) !== undefined
  )
}

export function isItemInvalid(
  db: DatabaseSync,
  space: string,
  id: string,
  revision: string | undefined,
  sources: readonly SourceVersion[],
): boolean {
  const invalid = db
    .prepare(
      `SELECT 1 FROM invalid_items WHERE space = $space AND item_id = $id
       UNION ALL SELECT 1 FROM invalid_versions
         WHERE space = $space AND item_id = $id AND revision = $revision
       UNION ALL SELECT 1 FROM fact_edit_dispatches
         WHERE space = $space AND item_id = $id AND ($revision IS NULL OR revision = $revision)
       UNION ALL SELECT 1 FROM fact_receipts
         WHERE $revision IS NULL AND space = $space AND item_id = $id AND status = 'pending_verify'
       UNION ALL SELECT 1 FROM observation_proofs p JOIN fact_edit_dispatches d
         ON d.item_id = p.fact_id AND d.revision = p.fact_revision
         WHERE p.space = $space AND p.observation_id = $id AND p.observation_revision = $revision
       LIMIT 1`,
    )
    .get({ $space: space, $id: id, $revision: revision ?? null })
  return (
    invalid !== undefined ||
    sources.some((source) =>
      isSourceInvalid(db, source.space ?? space, source.externalDocument ?? source.id),
    )
  )
}

export function rememberRemoteItems(db: DatabaseSync, items: Iterable<RemoteItemRow>): boolean {
  let changed = false
  const find = db.prepare('SELECT * FROM remote_items WHERE id = ?')
  const upsert = db.prepare(
    `INSERT INTO remote_items (space, id, revision, kind, time, sources)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT (space, id) DO UPDATE SET
       revision = excluded.revision,
       kind = excluded.kind,
       time = excluded.time,
       sources = excluded.sources`,
  )
  for (const row of items) {
    const existingRaw = find.get(row.id)
    const existing = existingRaw === undefined ? undefined : decodeRemoteItem(existingRaw)
    if (existing !== undefined && existing.space !== row.space) {
      db.prepare('DELETE FROM remote_items WHERE id = ?').run(row.id)
      if (existing.kind === 'observation') {
        db.prepare('DELETE FROM observation_proofs WHERE space = ? AND observation_id = ?').run(
          existing.space,
          row.id,
        )
      }
    } else if (
      existing !== undefined &&
      existing.revision === row.revision &&
      existing.kind === row.kind &&
      existing.time === row.time &&
      existing.sources === row.sources
    ) {
      continue
    }
    upsert.run(row.space, row.id, row.revision, row.kind, row.time, row.sources)
    changed = true
  }
  return changed
}

const UNSETTLED_RECEIPT_STATES = "('sending', 'unknown', 'accepted', 'processing')"

export function nextRecoveryWork(
  db: DatabaseSync,
  space: string,
  binding: string,
  now: number,
  activeSends: ReadonlySet<string>,
): RecoveryWork | undefined {
  // A retry takes its place at the time it becomes due, not at its original age.
  const rows = db
    .prepare(
      `SELECT kind, id, revision FROM (
       SELECT 'verify_source' AS kind, id, revision, time_ms AS created_ms, next_ms FROM sources
       WHERE space = $space AND binding = $binding AND next_ms <= $now
         AND status IN ${UNSETTLED_RECEIPT_STATES}
       UNION ALL
       SELECT kind, target_id, target_revision, created_ms, next_ms FROM remote_ops
       WHERE space = $space AND binding = $binding AND next_ms <= $now
         AND claim_until_ms <= $now
         AND state IN ('pending', 'verify', 'unknown')
         AND json_extract(metadata, '$.delivery') IS NULL
     ) ORDER BY COALESCE(NULLIF(next_ms, 0), created_ms), created_ms, kind, id`,
    )
    .iterate({ $space: space, $binding: binding, $now: now })
  for (const row of rows) {
    const kind = asString(row, 'kind')
    if (kind !== 'verify_source' && !isRemoteOpKind(kind)) {
      throw new Error('legend store: unknown recovery operation')
    }
    const id = asString(row, 'id')
    if (kind === 'verify_source' && activeSends.has(`source:${space}:${id}`)) continue
    return { kind, id, revision: asString(row, 'revision') }
  }
  return undefined
}

export function setSourceStatus(
  db: DatabaseSync,
  space: string,
  source: SourceVersion,
  status: LegendRemoteStatus,
): boolean {
  const result = db
    .prepare(
      'UPDATE sources SET status = ? WHERE space = ? AND id = ? AND revision = ? AND status != ?',
    )
    .run(status, space, source.id, source.revision, status)
  return Number(result.changes) > 0
}

/** Reserve the next receipt check before I/O without advancing submission attempts. */
export function reserveReceiptCheck(
  db: DatabaseSync,
  space: string,
  binding: string,
  id: string,
  revision: string,
  now: number,
  backoffMs: (attempt: number) => number,
): ReceiptCheck | undefined {
  const row = db
    .prepare(
      `SELECT operation_id, verify_attempts FROM sources
       WHERE space = ? AND binding = ? AND id = ? AND revision = ?
         AND status IN ${UNSETTLED_RECEIPT_STATES} AND next_ms <= ?`,
    )
    .get(space, binding, id, revision, now)
  if (row === undefined) return undefined
  const attempt = asNumber(row, 'verify_attempts') + 1
  db.prepare('UPDATE sources SET verify_attempts = ?, next_ms = ? WHERE space = ? AND id = ?').run(
    attempt,
    now + backoffMs(attempt),
    space,
    id,
  )
  return {
    space,
    binding,
    source: { id, revision },
    operationId: asString(row, 'operation_id'),
    attempt,
  }
}

export function settleReceiptCheck(
  db: DatabaseSync,
  check: ReceiptCheck,
  status: LegendRemoteStatus,
): boolean {
  const result = db
    .prepare(
      `UPDATE sources SET status = ?
       WHERE space = ? AND binding = ? AND id = ? AND revision = ? AND verify_attempts = ?
         AND status IN ${UNSETTLED_RECEIPT_STATES} AND operation_id = ? AND status != ?`,
    )
    .run(
      status,
      check.space,
      check.binding,
      check.source.id,
      check.source.revision,
      check.attempt,
      check.operationId,
      status,
    )
  return Number(result.changes) > 0
}

export function findRemoteOp(
  db: DatabaseSync,
  space: string,
  kind: RemoteOpRow['kind'],
  targetId: string,
): RemoteOpRow | undefined {
  const row = db
    .prepare('SELECT * FROM remote_ops WHERE space = ? AND kind = ? AND target_id = ?')
    .get(space, kind, targetId)
  return row === undefined ? undefined : decodeRemoteOp(row)
}

export function saveRemoteOp(
  db: DatabaseSync,
  op: {
    space: string
    kind: RemoteOpRow['kind']
    targetId: string
    targetRevision: string
    metadata: RemoteOpMetadata
    state: RemoteOpRow['state']
    binding: string
    createdMs: number
  },
): void {
  db.prepare(
    `INSERT INTO remote_ops (
       space, kind, target_id, target_revision, metadata, state, attempts, next_ms, binding, created_ms
     ) VALUES (?, ?, ?, ?, ?, ?, 0, 0, ?, ?)
     ON CONFLICT (space, kind, target_id) DO NOTHING`,
  ).run(
    op.space,
    op.kind,
    op.targetId,
    op.targetRevision,
    JSON.stringify(op.metadata),
    op.state,
    op.binding,
    op.createdMs,
  )
}

export const REMOTE_CLAIM_MS = 60_000

export function claimRemoteOp(
  db: DatabaseSync,
  op: RemoteOpRow,
  now: number,
  explicit = false,
): RemoteOpClaim | undefined {
  if (op.state === 'deleted' || decodeRemoteOpMetadata(op.metadata).delivery !== undefined) {
    return undefined
  }
  if (!explicit && (op.state === 'failed' || op.next_ms > now)) return undefined
  const token = randomUUID()
  // A verified explicit retry re-arms terminal work, even if it crashes before dispatch.
  const state = op.state === 'failed' ? 'pending' : op.state
  const attempts = op.state === 'failed' ? 1 : op.attempts + 1
  const result = db
    .prepare(
      `UPDATE remote_ops SET state = ?, attempts = ?, claim_token = ?, claim_until_ms = ?
     WHERE space = ? AND kind = ? AND target_id = ? AND target_revision = ? AND binding = ?
       AND claim_until_ms <= ? AND claim_token IS ?`,
    )
    .run(
      state,
      attempts,
      token,
      now + REMOTE_CLAIM_MS,
      op.space,
      op.kind,
      op.target_id,
      op.target_revision,
      op.binding,
      now,
      op.claim_token,
    )
  if (Number(result.changes) === 0) return undefined
  return { ...op, state, attempts, claim_token: token }
}

const CLAIM_MATCH =
  'space = ? AND kind = ? AND target_id = ? AND target_revision = ? AND binding = ? AND claim_token = ?'

export function markRemoteOpDispatched(
  db: DatabaseSync,
  claim: RemoteOpClaim,
  now: number,
): boolean {
  const state = claim.kind === 'delete_source' ? 'verify' : 'unknown'
  const result = db
    .prepare(
      `UPDATE remote_ops SET attempts = CASE WHEN state IN ('pending', 'failed') THEN 0 ELSE attempts END,
       state = ?, claim_until_ms = ? WHERE ${CLAIM_MATCH} AND claim_until_ms > ?`,
    )
    .run(
      state,
      now + REMOTE_CLAIM_MS,
      claim.space,
      claim.kind,
      claim.target_id,
      claim.target_revision,
      claim.binding,
      claim.claim_token,
      now,
    )
  return Number(result.changes) > 0
}

export function settleRemoteOp(
  db: DatabaseSync,
  claim: RemoteOpClaim,
  retry: RemoteOpRetry | null,
): boolean {
  const key = [
    claim.space,
    claim.kind,
    claim.target_id,
    claim.target_revision,
    claim.binding,
    claim.claim_token,
  ]
  // Keep a terminal receipt for source deletion, not the submission metadata.
  // Explicit retries and status reads can answer without another provider call.
  if (retry === null && claim.kind === 'delete_source') {
    const result = db
      .prepare(
        `UPDATE remote_ops SET state = 'deleted', metadata = '{}', claim_token = NULL, claim_until_ms = 0
         WHERE ${CLAIM_MATCH}`,
      )
      .run(...key)
    return Number(result.changes) > 0
  }
  if (retry === null && claim.kind === 'forget_record') {
    db.prepare(`INSERT OR REPLACE INTO fact_receipts (space,item_id,revision,status)
      SELECT space,target_id,target_revision,'forgotten' FROM remote_ops WHERE ${CLAIM_MATCH}`).run(
      ...key,
    )
  }
  const result =
    retry === null
      ? db.prepare(`DELETE FROM remote_ops WHERE ${CLAIM_MATCH}`).run(...key)
      : db
          .prepare(
            `UPDATE remote_ops SET state = ?, attempts = ?, next_ms = ?, claim_token = NULL, claim_until_ms = 0
       WHERE ${CLAIM_MATCH}`,
          )
          .run(retry.state, retry.attempts, retry.nextMs, ...key)
  return Number(result.changes) > 0
}
