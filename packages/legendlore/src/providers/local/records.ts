import { randomUUID } from 'node:crypto'

import { MemoryError } from '#legendlore/common/errors'
import {
  bumpGeneration,
  findRecord,
  nextSequence,
  selectLocalRecords,
  selectRecentLocalRecords,
  writeTransaction,
} from '#legendlore/ledger/sqlite'
import { rankRecords } from '#legendlore/providers/local/search'

import type { DatabaseSync } from 'node:sqlite'

import type { LegendContext, LegendRemoteStatus } from '#legendlore/common/types'
import type { RecordRow } from '#legendlore/ledger/sqlite'

type OriginalScope = Pick<LegendContext, 'space' | 'binding' | 'nodeId'>
type OriginalSubmission =
  | { status: 'local'; docId?: never; operationId?: never }
  | { status: 'pending'; docId: string; operationId: string }

function assertRevision(row: RecordRow, revision: string): void {
  if (row.revision !== revision) {
    throw new MemoryError('precondition_failed', 'memory revision is stale', {
      reason: 'stale_version',
    })
  }
}

function assertFallback(row: RecordRow, action: 'edited' | 'forgotten'): void {
  if (row.fallback !== 1) {
    throw new MemoryError(
      'precondition_failed',
      `memory source was excluded by an external fact change and cannot be ${action}`,
      { reason: 'source_excluded' },
    )
  }
}

function invalidateSource(db: DatabaseSync, row: RecordRow): void {
  if (row.remote_doc_id === null) return
  db.prepare(
    'INSERT OR IGNORE INTO invalid_sources (space, source_id, source_revision) VALUES (?, ?, ?)',
  ).run(row.space, row.remote_doc_id, row.remote_revision ?? row.revision)
}

/** SQLite originals, including the durable credentials for their source generations. */
export class LocalRecords {
  readonly #db: DatabaseSync

  constructor(db: DatabaseSync) {
    this.#db = db
  }

  *recall(space: string, query: string | undefined, limit: number): IterableIterator<RecordRow> {
    if (query === undefined) {
      yield* selectRecentLocalRecords(this.#db, space, limit)
      return
    }
    const records = selectLocalRecords(this.#db, space).map((row) => ({
      id: row.id,
      text: row.text,
      timeMs: row.time_ms,
      seq: row.seq,
      row,
    }))
    for (const { row } of rankRecords(query, records, limit)) yield row
  }

  retain(
    scope: OriginalScope,
    text: string,
    submission: OriginalSubmission,
  ): { id: string; revision: string } {
    const now = Date.now()
    const id = randomUUID()
    const revision = randomUUID()
    writeTransaction(this.#db, (db) => {
      const seq = nextSequence(db)
      db.prepare(
        `INSERT INTO records (
           id, space, binding, revision, text, time, time_ms, seq, node_id, state, fallback,
           remote_doc_id, remote_revision, remote_status, remote_operation_id,
           remote_attempts, remote_next_ms
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', 1, ?, ?, ?, ?, 0, 0)`,
      ).run(
        id,
        scope.space,
        scope.binding,
        revision,
        text,
        new Date(now).toISOString(),
        now,
        seq,
        scope.nodeId ?? null,
        submission.docId ?? null,
        submission.status === 'pending' ? revision : null,
        submission.status,
        submission.operationId ?? null,
      )
      bumpGeneration(db)
    })
    return { id, revision }
  }

  edit(
    scope: OriginalScope,
    id: string,
    revision: string,
    text: string,
    submission: OriginalSubmission,
  ): string {
    const newRevision = randomUUID()
    const now = Date.now()
    const docId = submission.docId ?? null
    writeTransaction(this.#db, (db) => {
      const current = this.requireActive(db, scope.space, id, revision)
      assertFallback(current, 'edited')
      if (current.remote_doc_id !== null && current.remote_status !== 'pending') {
        // Keep the old receipt for reconciliation and explicit source deletion,
        // without keeping the old body or making it eligible for resubmission.
        invalidateSource(db, current)
        db.prepare(
          `INSERT INTO sources (
             id, space, revision, binding, node_id, status, operation_id,
             attempts, next_ms, verify_attempts, time, time_ms
           ) SELECT remote_doc_id, space, remote_revision, binding, node_id, remote_status,
                    remote_operation_id, remote_attempts, remote_next_ms, verify_attempts, time, time_ms
             FROM records WHERE space = ? AND id = ?`,
        ).run(scope.space, id)
      }
      const seq = nextSequence(db)
      db.prepare(
        `UPDATE records
         SET revision = ?, text = ?, time = ?, time_ms = ?, seq = ?, binding = ?,
             fallback = 1, remote_doc_id = ?, remote_revision = ?, remote_status = ?,
             remote_operation_id = ?, remote_attempts = 0, remote_next_ms = 0,
             verify_attempts = 0
         WHERE space = ? AND id = ?`,
      ).run(
        newRevision,
        text,
        new Date(now).toISOString(),
        now,
        seq,
        scope.binding,
        docId,
        submission.status === 'pending' ? newRevision : null,
        submission.status,
        submission.operationId ?? null,
        scope.space,
        id,
      )
      bumpGeneration(db)
    })
    return newRevision
  }

  forget(
    row: RecordRow,
    revision: string,
    retireStatus: (status: LegendRemoteStatus) => LegendRemoteStatus,
  ): void {
    writeTransaction(this.#db, (db) => {
      const current = this.requireActive(db, row.space, row.id, revision)
      assertRevision(current, row.revision)
      assertFallback(current, 'forgotten')
      invalidateSource(db, current)
      db.prepare(
        `UPDATE records SET state = 'forgotten', fallback = 0, remote_status = ?
         WHERE space = ? AND id = ?`,
      ).run(retireStatus(current.remote_status), row.space, row.id)
      bumpGeneration(db)
    })
  }

  /** Fence an active record in the transaction that will change it. */
  requireActive(db: DatabaseSync, space: string, id: string, revision: string): RecordRow {
    const row = findRecord(db, space, id)
    if (row === undefined || row.state !== 'active') {
      throw new MemoryError('gone', 'memory record was not found', { reason: 'not_found' })
    }
    assertRevision(row, revision)
    return row
  }

  /** Scrub an original in the same transaction as any cleanup intent. */
  delete(db: DatabaseSync, row: RecordRow, hideSource: boolean, status?: LegendRemoteStatus): void {
    if (hideSource) invalidateSource(db, row)
    db.prepare(
      `UPDATE records SET state = 'deleted', fallback = 0, text = '',
         remote_status = COALESCE(?, remote_status)
       WHERE space = ? AND id = ?`,
    ).run(status ?? null, row.space, row.id)
    bumpGeneration(db)
  }
}
