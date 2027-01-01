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

import type { LegendContext } from '#legendlore/common/types'
import type { RecordRow } from '#legendlore/ledger/sqlite'

type LocalScope = Pick<LegendContext, 'space' | 'binding' | 'nodeId'>

function requireRecord(
  db: DatabaseSync,
  space: string,
  id: string,
  revision: string,
  allowForgotten = false,
): void {
  const row = findRecord(db, space, id)
  if (
    row === undefined ||
    (row.state !== 'active' && !(allowForgotten && row.state === 'forgotten'))
  ) {
    throw new MemoryError('gone', 'memory record was not found', { reason: 'not_found' })
  }
  if (row.revision !== revision) {
    throw new MemoryError('precondition_failed', 'memory revision is stale', {
      reason: 'stale_version',
    })
  }
}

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

  retain(scope: LocalScope, text: string): { id: string; revision: string } {
    const now = Date.now()
    const id = randomUUID()
    const revision = randomUUID()
    writeTransaction(this.#db, (db) => {
      const seq = nextSequence(db)
      db.prepare(
        `INSERT INTO records (
           id, space, binding, revision, text, time, time_ms, seq, node_id, state, fallback, remote_status
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', 1, 'local')`,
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
      )
      bumpGeneration(db)
    })
    return { id, revision }
  }

  edit(scope: LocalScope, id: string, revision: string, text: string): string {
    const newRevision = randomUUID()
    const now = Date.now()
    writeTransaction(this.#db, (db) => {
      requireRecord(db, scope.space, id, revision)
      const seq = nextSequence(db)
      db.prepare(
        `UPDATE records SET revision = ?, text = ?, time = ?, time_ms = ?, seq = ?, binding = ?
         WHERE space = ? AND id = ?`,
      ).run(
        newRevision,
        text,
        new Date(now).toISOString(),
        now,
        seq,
        scope.binding,
        scope.space,
        id,
      )
      bumpGeneration(db)
    })
    return newRevision
  }

  forget(space: string, id: string, revision: string): void {
    writeTransaction(this.#db, (db) => {
      requireRecord(db, space, id, revision)
      db.prepare(
        "UPDATE records SET state = 'forgotten', fallback = 0 WHERE space = ? AND id = ?",
      ).run(space, id)
      bumpGeneration(db)
    })
  }

  delete(space: string, id: string, revision: string): void {
    writeTransaction(this.#db, (db) => {
      requireRecord(db, space, id, revision, true)
      db.prepare(
        "UPDATE records SET state = 'deleted', fallback = 0, text = '' WHERE space = ? AND id = ?",
      ).run(space, id)
      bumpGeneration(db)
    })
  }
}
