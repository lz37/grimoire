import { memoryTags } from '#legendlore/common/spaces'
import { writeTransaction } from '#legendlore/ledger/sqlite'
import { localFtsDocument, localFtsQuery } from '#legendlore/providers/local/search'

import type { DatabaseSync } from 'node:sqlite'

export interface LocalRecordRow {
  id: string
  space: string
  revision: string
  text: string
  time: string
  time_ms: number
  seq: number
  node_id: string | null
}

const LOCAL_SCHEMA_VERSION = '1'
const LOCAL_SCHEMA = `
CREATE TABLE IF NOT EXISTS record_tags (
  record_id TEXT NOT NULL REFERENCES records(id) ON DELETE CASCADE,
  tag TEXT NOT NULL,
  PRIMARY KEY (record_id, tag)
);
CREATE INDEX IF NOT EXISTS record_tags_tag ON record_tags(tag, record_id);
CREATE VIRTUAL TABLE IF NOT EXISTS local_fts USING fts5(
  terms,
  phrase,
  tokenize = 'unicode61'
);
`

function columnString(row: Record<string, unknown>, key: string): string {
  const value = row[key]
  if (typeof value !== 'string') {
    throw new Error(`legend local store: expected string column ${key}`)
  }
  return value
}

function columnNumber(row: Record<string, unknown>, key: string): number {
  const value = row[key]
  if (typeof value === 'number') return value
  if (typeof value === 'bigint') return Number(value)
  throw new Error(`legend local store: expected numeric column ${key}`)
}

function decodeLocalRecord(row: Record<string, unknown>): LocalRecordRow {
  return {
    id: columnString(row, 'id'),
    space: columnString(row, 'space'),
    revision: columnString(row, 'revision'),
    text: columnString(row, 'text'),
    time: columnString(row, 'time'),
    time_ms: columnNumber(row, 'time_ms'),
    seq: columnNumber(row, 'seq'),
    node_id: typeof row.node_id === 'string' ? row.node_id : null,
  }
}

const LEGACY_ESCAPE_PREFIX = '!legacy:'

/**
 * Legacy records always had one literal space key. Keys that look like a
 * canonical JSON tag tuple (or the escape namespace) are isolated into a
 * durable key so exact receipt/mutation lookups cannot collide with them.
 */
function legacyDurableKey(space: string): string {
  if (!space.startsWith('[') && !space.startsWith(LEGACY_ESCAPE_PREFIX)) return space
  return `${LEGACY_ESCAPE_PREFIX}${encodeURIComponent(space)}`
}

/**
 * Local-only schema creation and one-time static upgrade. A remote ledger never
 * calls this; a current local database opens without scanning record bodies.
 */
export function ensureLocalSchema(db: DatabaseSync): void {
  const current = db.prepare("SELECT value FROM meta WHERE key = 'local_schema_version'").get()
  if (current !== undefined && columnString(current, 'value') === LOCAL_SCHEMA_VERSION) return

  writeTransaction(db, (inner) => {
    inner.exec(LOCAL_SCHEMA)
    const version = inner.prepare("SELECT value FROM meta WHERE key = 'local_schema_version'").get()
    if (version !== undefined && columnString(version, 'value') === LOCAL_SCHEMA_VERSION) return

    inner.exec('DELETE FROM record_tags')
    inner.exec('DELETE FROM local_fts')
    const insertTag = inner.prepare(
      'INSERT OR IGNORE INTO record_tags (record_id, tag) VALUES (?, ?)',
    )
    const updateSpace = inner.prepare('UPDATE records SET space = ? WHERE id = ?')
    const insertFts = inner.prepare('INSERT INTO local_fts (rowid, terms, phrase) VALUES (?, ?, ?)')
    const durableUpdates: { id: string; space: string }[] = []
    const rows = inner
      .prepare(
        `SELECT rowid AS rid, id AS id, space AS space, text AS text, state AS state
         FROM records ORDER BY rowid`,
      )
      .iterate()
    for (const row of rows) {
      const id = columnString(row, 'id')
      const legacySpace = columnString(row, 'space')
      const durableSpace = legacyDurableKey(legacySpace)
      if (durableSpace !== legacySpace) durableUpdates.push({ id, space: durableSpace })
      insertTag.run(id, legacySpace)
      if (columnString(row, 'state') === 'active') {
        const document = localFtsDocument(columnString(row, 'text'))
        insertFts.run(columnNumber(row, 'rid'), document.terms, document.phrase)
      }
    }
    for (const update of durableUpdates) updateSpace.run(update.space, update.id)
    inner
      .prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('local_schema_version', ?)")
      .run(LOCAL_SCHEMA_VERSION)
  })
}

function localScopeClause(
  space: string,
  match: 'any' | 'all' | undefined,
): { sql: string; params: (string | number)[] } {
  const tags = [...new Set(memoryTags(space))]
  if (tags.length === 0) return { sql: '0', params: [] }
  const placeholders = tags.map(() => '?').join(', ')
  if (match === 'all') {
    return {
      sql: `(SELECT COUNT(*) FROM record_tags rt WHERE rt.record_id = r.id AND rt.tag IN (${placeholders})) = ?`,
      params: [...tags, tags.length],
    }
  }
  return {
    sql: `EXISTS (SELECT 1 FROM record_tags rt WHERE rt.record_id = r.id AND rt.tag IN (${placeholders}))`,
    params: tags,
  }
}

export function selectRecentLocalRecords(
  db: DatabaseSync,
  space: string,
  match: 'any' | 'all' | undefined,
  limit: number,
): LocalRecordRow[] {
  const tags = [...new Set(memoryTags(space))]
  if (tags.length === 0) return []
  const placeholders = tags.map(() => '?').join(', ')
  const having = match === 'all' ? 'HAVING COUNT(DISTINCT rt.tag) = ?' : ''
  const params = match === 'all' ? [...tags, tags.length, limit] : [...tags, limit]
  return db
    .prepare(
      `SELECT r.id, r.space, r.revision, r.text, r.time, r.time_ms, r.seq, r.node_id
       FROM record_tags rt
       JOIN records r ON r.id = rt.record_id
       WHERE r.state = 'active' AND rt.tag IN (${placeholders})
       GROUP BY r.id
       ${having}
       ORDER BY r.time_ms DESC, r.seq DESC, r.id ASC
       LIMIT ?`,
    )
    .all(...params)
    .map(decodeLocalRecord)
}

export function searchLocalRecords(
  db: DatabaseSync,
  space: string,
  match: 'any' | 'all' | undefined,
  query: string,
  limit: number,
): LocalRecordRow[] {
  const plan = localFtsQuery(query)
  if (plan === undefined) return []
  const scope = localScopeClause(space, match)
  const columns = 'r.id, r.space, r.revision, r.text, r.time, r.time_ms, r.seq, r.node_id'
  const clauseCount = plan.clauses.length
  const minimumCoverage = clauseCount >= 4 ? 2 : 1
  return db
    .prepare(
      `WITH clause_hits AS (
         SELECT CAST(q.key AS INTEGER) AS clause_idx, local_fts.rowid AS fts_rowid
         FROM json_each(?) AS q
         CROSS JOIN local_fts
         WHERE local_fts MATCH q.value
       ),
       coverage AS (
         SELECT fts_rowid,
           COUNT(DISTINCT CASE WHEN clause_idx < ? THEN clause_idx END) AS matched,
           MAX(CASE WHEN clause_idx >= ? THEN 1 ELSE 0 END) AS exact_phrase
         FROM clause_hits
         GROUP BY fts_rowid
       )
       SELECT ${columns}, cov.exact_phrase AS exact_phrase,
         cov.matched AS matched_coverage
       FROM local_fts
       JOIN coverage cov ON cov.fts_rowid = local_fts.rowid
       JOIN records r ON r.rowid = local_fts.rowid
       WHERE local_fts MATCH ? AND r.state = 'active' AND cov.matched >= ? AND ${scope.sql}
       ORDER BY exact_phrase DESC, matched_coverage DESC, bm25(local_fts, 1.0, 10.0) ASC,
         r.time_ms DESC, r.seq DESC, r.id ASC LIMIT ?`,
    )
    .all(
      JSON.stringify([...plan.clauses, plan.phrase]),
      clauseCount,
      clauseCount,
      plan.match,
      minimumCoverage,
      ...scope.params,
      limit,
    )
    .map(decodeLocalRecord)
}
