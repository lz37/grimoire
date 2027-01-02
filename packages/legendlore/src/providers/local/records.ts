import { randomUUID } from 'node:crypto'

import { MemoryError } from '#legendlore/common/errors'
import { memorySpace, memoryTags } from '#legendlore/common/spaces'
import { bumpGeneration, nextSequence, writeTransaction } from '#legendlore/ledger/sqlite'
import { localFtsDocument } from '#legendlore/providers/local/search'
import {
  ensureLocalSchema,
  searchLocalRecords,
  selectRecentLocalRecords,
} from '#legendlore/providers/local/store'

import type { DatabaseSync } from 'node:sqlite'

import type { LegendContext } from '#legendlore/common/types'
import type { LocalRecordRow } from '#legendlore/providers/local/store'

type LocalScope = Pick<LegendContext, 'space' | 'binding' | 'nodeId'>

function requireRecord(
  db: DatabaseSync,
  space: string,
  id: string,
  revision: string,
  allowForgotten = false,
): number {
  const row = db
    .prepare('SELECT rowid AS rid, revision, state, space FROM records WHERE id = ?')
    .get(id)
  if (
    row === undefined ||
    typeof row.space !== 'string' ||
    row.space !== space ||
    typeof row.revision !== 'string' ||
    typeof row.state !== 'string' ||
    (row.state !== 'active' && !(allowForgotten && row.state === 'forgotten'))
  ) {
    throw new MemoryError('gone', 'memory record was not found', { reason: 'not_found' })
  }
  if (row.revision !== revision) {
    throw new MemoryError('precondition_failed', 'memory revision is stale', {
      reason: 'stale_version',
    })
  }
  return Number(row.rid)
}

export class LocalRecords {
  readonly #db: DatabaseSync

  constructor(db: DatabaseSync) {
    ensureLocalSchema(db)
    this.#db = db
  }

  *recall(
    space: string,
    match: 'any' | 'all' | undefined,
    query: string | undefined,
    limit: number,
  ): IterableIterator<LocalRecordRow> {
    if (query === undefined) {
      yield* selectRecentLocalRecords(this.#db, space, match, limit)
      return
    }
    yield* searchLocalRecords(this.#db, space, match, query, limit)
  }

  retain(scope: LocalScope, text: string): { id: string; revision: string } {
    const space = memorySpace(memoryTags(scope.space))
    const now = Date.now()
    const id = randomUUID()
    const revision = randomUUID()
    writeTransaction(this.#db, (db) => {
      const seq = nextSequence(db)
      const inserted = db
        .prepare(
          `INSERT INTO records (
           id, space, binding, revision, text, time, time_ms, seq, node_id, state, fallback, remote_status
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', 1, 'local')`,
        )
        .run(
          id,
          space,
          scope.binding,
          revision,
          text,
          new Date(now).toISOString(),
          now,
          seq,
          scope.nodeId ?? null,
        )
      const tagInsert = db.prepare(
        'INSERT OR IGNORE INTO record_tags (record_id, tag) VALUES (?, ?)',
      )
      for (const tag of memoryTags(space)) tagInsert.run(id, tag)
      const document = localFtsDocument(text)
      db.prepare('INSERT INTO local_fts (rowid, terms, phrase) VALUES (?, ?, ?)').run(
        inserted.lastInsertRowid,
        document.terms,
        document.phrase,
      )
      bumpGeneration(db, 'addition')
    })
    return { id, revision }
  }

  edit(scope: LocalScope, id: string, revision: string, text: string): string {
    const space = memorySpace(memoryTags(scope.space))
    const newRevision = randomUUID()
    const now = Date.now()
    writeTransaction(this.#db, (db) => {
      const rowid = requireRecord(db, space, id, revision)
      const seq = nextSequence(db)
      db.prepare(
        `UPDATE records SET revision = ?, text = ?, time = ?, time_ms = ?, seq = ?, binding = ?
         WHERE space = ? AND id = ?`,
      ).run(newRevision, text, new Date(now).toISOString(), now, seq, scope.binding, space, id)
      db.prepare('DELETE FROM local_fts WHERE rowid = ?').run(rowid)
      const document = localFtsDocument(text)
      db.prepare('INSERT INTO local_fts (rowid, terms, phrase) VALUES (?, ?, ?)').run(
        rowid,
        document.terms,
        document.phrase,
      )
      bumpGeneration(db)
    })
    return newRevision
  }

  forget(scope: LocalScope, id: string, revision: string): void {
    const space = memorySpace(memoryTags(scope.space))
    writeTransaction(this.#db, (db) => {
      const rowid = requireRecord(db, space, id, revision)
      db.prepare(
        "UPDATE records SET state = 'forgotten', fallback = 0 WHERE space = ? AND id = ?",
      ).run(space, id)
      db.prepare('DELETE FROM local_fts WHERE rowid = ?').run(rowid)
      bumpGeneration(db)
    })
  }

  delete(scope: LocalScope, id: string, revision: string): void {
    const space = memorySpace(memoryTags(scope.space))
    writeTransaction(this.#db, (db) => {
      const rowid = requireRecord(db, space, id, revision, true)
      db.prepare(
        "UPDATE records SET state = 'deleted', fallback = 0, text = '' WHERE space = ? AND id = ?",
      ).run(space, id)
      db.prepare('DELETE FROM local_fts WHERE rowid = ?').run(rowid)
      bumpGeneration(db)
    })
  }
}
