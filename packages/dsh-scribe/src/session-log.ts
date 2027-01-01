import { randomUUID } from 'node:crypto'

import { HarnessError } from '@deepseek-ai/dsh-error'
import { SessionId, SessionLogOffset, checkSessionLog } from '@deepseek-ai/dsh-session'
import {
  SESSION_FORK_INHERITED_COUNT_MISMATCH,
  SessionAlreadyExistsError,
  SessionFormatUnsupportedError,
  SessionPersistenceCorruptionError,
  SessionPersistenceNotFoundError,
  SessionPersistenceRevision,
  assertContiguous,
  assertVersion,
  checkForkSource,
  materializeAppendBatch,
  materializeCreateHeader,
  validateStoredEvents,
} from '@deepseek-ai/dsh-session-persistence'

import { chunkDigest } from '#scribe/cache'
import { EVENTS_PER_CHUNK } from '#scribe/schema'

import type { SessionEvent, SessionHeader } from '@deepseek-ai/dsh-session'
import type {
  SessionPersistenceCreateOptions,
  SessionPersistenceSnapshot,
} from '@deepseek-ai/dsh-session-persistence'

import type { ChunkReference, HistoryCache } from '#scribe/cache'
import type { ScribeDatabase, ScribeSql } from '#scribe/database'

interface SessionRow {
  readonly session_id: string
  readonly header: unknown
  readonly generation: string
  readonly revision: string
  readonly inherited_count: string
  readonly event_count: string
}

export interface StoredSession {
  readonly header: SessionHeader
  readonly inheritedEventCount: SessionLogOffset
  readonly eventCount: SessionLogOffset
  readonly generation: string
  readonly revision: SessionPersistenceRevision
}

interface ChunkRow {
  readonly first_seq: string
  readonly event_count: number
  readonly digest: string
}

interface ChunkBody extends ChunkRow {
  readonly document: string
}

interface HistoryRange<Row extends ChunkRow = ChunkRow> {
  readonly end: number
  readonly chunks: readonly Row[]
}

const SESSION_COLUMNS =
  'session_id, header, generation, revision, inherited_count::text, event_count::text'
const CHUNK_COLUMNS = 'first_seq::text, event_count, digest'
const ZERO = SessionLogOffset(0)

function headerOf(id: SessionId, value: unknown): SessionHeader {
  if (
    typeof value !== 'object' ||
    value === null ||
    !('version' in value) ||
    typeof value.version !== 'number' ||
    !Number.isSafeInteger(value.version)
  ) {
    throw new SessionPersistenceCorruptionError(`Session '${id}' has an invalid header version`, {})
  }
  assertVersion({ id, version: value.version })
  try {
    // The public log validator owns the header grammar. Its empty synthetic
    // slice validates the header only; the real inherited cut is in PostgreSQL.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- checkSessionLog validates the decoded header grammar at runtime.
    return checkSessionLog(id, value as SessionHeader, [], ZERO, 'detached').header
  } catch (cause) {
    throw new SessionPersistenceCorruptionError(`Session '${id}' has an invalid stored header`, {
      cause,
    })
  }
}

function decodeSessionId(stored: string): SessionId {
  try {
    const id: unknown = JSON.parse(stored)
    if (typeof id !== 'string') throw new Error('Expected a JSON string')
    return SessionId(id)
  } catch (cause) {
    throw new SessionPersistenceCorruptionError('Invalid stored Session id', { cause })
  }
}

function decodeSession(row: SessionRow): StoredSession {
  const id = decodeSessionId(row.session_id)
  const header = headerOf(id, row.header)
  try {
    const inheritedEventCount = SessionLogOffset(Number(row.inherited_count))
    const eventCount = SessionLogOffset(Number(row.event_count))
    if (inheritedEventCount > eventCount || (!header.isSeeded && inheritedEventCount !== 0)) {
      throw new Error('Invalid inherited event count')
    }
    return {
      header,
      inheritedEventCount,
      eventCount,
      generation: row.generation,
      revision: SessionPersistenceRevision(row.revision),
    }
  } catch (cause) {
    throw new SessionPersistenceCorruptionError(`Session '${id}' has invalid log coordinates`, {
      cause,
    })
  }
}

function decodeChunk(header: SessionHeader, row: ChunkRow, document: string): SessionEvent[] {
  try {
    const events: unknown = JSON.parse(document)
    if (!Array.isArray(events) || events.length !== row.event_count)
      throw new Error('Invalid chunk length')
    const checked = validateStoredEvents(header, events)
    assertContiguous(header.id, checked, Number(row.first_seq))
    return checked
  } catch (cause) {
    if (
      cause instanceof SessionFormatUnsupportedError ||
      cause instanceof SessionPersistenceCorruptionError
    )
      throw cause
    throw new SessionPersistenceCorruptionError(
      `Session '${header.id}' has an invalid stored history chunk`,
      { cause },
    )
  }
}

function missingHistory(id: SessionId): SessionPersistenceCorruptionError {
  return new SessionPersistenceCorruptionError(
    `Session '${id}' has missing or out-of-order history`,
    {},
  )
}

export function snapshotOf({
  header,
  eventCount,
  revision,
}: StoredSession): SessionPersistenceSnapshot {
  return { header, eventCount, revision, formatStatus: 'current' }
}

export class ScribeSessionLog {
  constructor(
    readonly db: ScribeDatabase,
    private readonly cache?: HistoryCache,
  ) {}

  private async lookup(sql: ScribeSql, id: SessionId): Promise<StoredSession | undefined> {
    const { rows } = await sql.query<SessionRow>(
      `SELECT ${SESSION_COLUMNS} FROM dsh_scribe.sessions WHERE deployment = $1 AND session_id = $2`,
      [this.db.deployment, JSON.stringify(id)],
    )
    const row = rows[0]
    return row === undefined ? undefined : decodeSession(row)
  }

  stat(id: SessionId, signal?: AbortSignal): Promise<StoredSession | undefined> {
    return this.db.read((sql) => this.lookup(sql, id), signal)
  }

  barrier(signal?: AbortSignal): Promise<void> {
    return this.db.barrier(signal)
  }

  list(signal?: AbortSignal): Promise<readonly SessionPersistenceSnapshot[]> {
    return this.db.read(async (sql) => {
      const { rows } = await sql.query<SessionRow>(
        `SELECT ${SESSION_COLUMNS} FROM dsh_scribe.sessions WHERE deployment = $1`,
        [this.db.deployment],
      )
      const snapshots: SessionPersistenceSnapshot[] = []
      for (const row of rows) {
        try {
          snapshots.push(snapshotOf(decodeSession(row)))
        } catch (error) {
          if (
            !(error instanceof SessionPersistenceCorruptionError) &&
            !(error instanceof SessionFormatUnsupportedError)
          ) {
            throw error
          }
        }
      }
      return snapshots
    }, signal)
  }

  prepare(header: SessionHeader, options?: SessionPersistenceCreateOptions): StoredSession {
    const { id } = header
    const meta = headerOf(id, materializeCreateHeader(header))
    const inheritedEventCount = SessionLogOffset(options?.inheritedEventCount ?? 0)
    if (
      (meta.isSeeded && options?.inheritedEventCount === undefined) ||
      (!meta.isSeeded && inheritedEventCount !== 0)
    ) {
      throw new HarnessError(
        `Session '${id}' has an inconsistent inherited count`,
        SESSION_FORK_INHERITED_COUNT_MISMATCH,
      )
    }
    const generation = randomUUID()
    return {
      header: meta,
      inheritedEventCount,
      eventCount: ZERO,
      generation,
      revision: SessionPersistenceRevision(generation),
    }
  }

  async fork(
    child: StoredSession,
    source: NonNullable<SessionPersistenceCreateOptions['parentSource']>,
    checkpointParent: (parentId: SessionId) => Promise<void> | undefined,
    signal?: AbortSignal,
  ): Promise<void> {
    const parentId = source.sessionId
    const cap = SessionLogOffset(source.endSeq)
    const continuation = materializeAppendBatch(source.continuation)
    const { header, inheritedEventCount } = child
    const mismatch = checkForkSource(header.id, header, inheritedEventCount, {
      endSeq: cap,
      continuation,
    })
    if (mismatch !== undefined)
      throw new HarnessError(mismatch, SESSION_FORK_INHERITED_COUNT_MISMATCH)
    if (header.isSeeded) {
      const marker = continuation[0]
      if (marker?.type !== 'session/end-seed' || marker.data.inherited !== true) {
        throw new HarnessError(
          `Fork '${header.id}' is missing its inherited seed marker`,
          SESSION_FORK_INHERITED_COUNT_MISMATCH,
        )
      }
    }
    const childKey = JSON.stringify(header.id)
    const parentKey = JSON.stringify(parentId)
    // Validate the child before any parent work, then drain its live prefix.
    await checkpointParent(parentId)
    await this.db.write(async (sql) => {
      const parent = await this.lookup(sql, parentId)
      if (parent === undefined) throw new SessionPersistenceNotFoundError(parentId)
      if (cap > parent.eventCount) {
        throw new HarnessError(
          `Parent Session '${parentId}' is not persisted through ${cap} events`,
          'SESSION_FORK_PREFIX_NOT_PERSISTED',
        )
      }
      const count = SessionLogOffset(cap + continuation.length)
      await this.insert(sql, child, count)
      if (cap > 0) {
        // Validate the exact bytes copied by this statement, and the partial chunk
        // from the same snapshot. Any unreadable or incomplete prefix rolls back.
        const { rows } = await sql.query<ChunkBody>(
          `WITH copied AS (
            INSERT INTO dsh_scribe.session_chunks (deployment, session_id, first_seq, event_count, digest, events)
            SELECT deployment, $3, first_seq, event_count, digest, events FROM dsh_scribe.session_chunks
            WHERE deployment = $1 AND session_id = $2 AND first_seq < $4 AND first_seq + event_count <= $4
            RETURNING first_seq, event_count, digest, events
          )
          SELECT ${CHUNK_COLUMNS}, events::text AS document FROM (
            SELECT first_seq, event_count, digest, events FROM copied
            UNION ALL
            SELECT first_seq, event_count, digest, events FROM dsh_scribe.session_chunks
            WHERE deployment = $1 AND session_id = $2 AND first_seq < $4 AND first_seq + event_count > $4
          ) c ORDER BY c.first_seq`,
          [this.db.deployment, parentKey, childKey, cap],
        )
        let next = 0
        for (const row of rows) {
          const first = Number(row.first_seq)
          if (first !== next) throw missingHistory(parentId)
          const events = decodeChunk(parent.header, row, row.document)
          next = Math.min(cap, first + events.length)
          if (next - first < events.length) {
            events.length = next - first
            // oxlint-disable-next-line no-await-in-loop -- Contiguous rows allow only the single chunk crossing the fork cut to be inserted here.
            await this.insertChunks(sql, childKey, first, events)
          }
        }
        if (next !== cap) throw missingHistory(parentId)
      }
      await this.insertChunks(sql, childKey, cap, continuation)
    }, signal)
  }

  async append(
    session: StoredSession,
    events: readonly SessionEvent[],
    materialize: boolean,
    signal?: AbortSignal,
  ): Promise<void> {
    const id = session.header.id
    const key = JSON.stringify(id)
    await this.db.write(async (sql) => {
      const first = materialize ? 0 : await this.cursor(sql, session)
      assertContiguous(id, events, first)
      const count = SessionLogOffset(first + events.length)
      if (materialize) {
        if (count < session.inheritedEventCount)
          throw new Error(`Session '${id}' has an incomplete inherited prefix`)
        await this.insert(sql, session, count)
      } else {
        await sql.query(
          `UPDATE dsh_scribe.sessions SET event_count = $3, revision = $4
          WHERE deployment = $1 AND session_id = $2`,
          [this.db.deployment, key, count, randomUUID()],
        )
      }
      await this.insertChunks(sql, key, first, events)
    }, signal)
  }

  private async insert(
    sql: ScribeSql,
    session: StoredSession,
    count: SessionLogOffset,
  ): Promise<void> {
    const { header, generation, inheritedEventCount } = session
    const { rowCount } = await sql.query(
      `INSERT INTO dsh_scribe.sessions (deployment, session_id, generation, revision, header, inherited_count, event_count)
      VALUES ($1, $2, $3, $4, $5::json, $6, $7) ON CONFLICT DO NOTHING`,
      [
        this.db.deployment,
        JSON.stringify(header.id),
        generation,
        randomUUID(),
        JSON.stringify(header),
        inheritedEventCount,
        count,
      ],
    )
    if (rowCount === 0) throw new SessionAlreadyExistsError(header.id)
  }

  private async insertChunks(
    sql: ScribeSql,
    key: string,
    first: number,
    events: readonly SessionEvent[],
  ): Promise<void> {
    if (events.length === 0) return
    const starts: number[] = []
    const lengths: number[] = []
    const documents: string[] = []
    const digests: string[] = []
    for (let i = 0; i < events.length; i += EVENTS_PER_CHUNK) {
      const chunk =
        events.length <= EVENTS_PER_CHUNK ? events : events.slice(i, i + EVENTS_PER_CHUNK)
      const document = JSON.stringify(chunk)
      starts.push(first + i)
      lengths.push(chunk.length)
      documents.push(document)
      digests.push(chunkDigest(document))
    }
    await sql.query(
      `INSERT INTO dsh_scribe.session_chunks (deployment, session_id, first_seq, event_count, digest, events)
      SELECT $1, $2, first_seq, event_count, digest, document::json
      FROM unnest($3::bigint[], $4::integer[], $5::text[], $6::text[]) AS c(first_seq, event_count, digest, document)`,
      [this.db.deployment, key, starts, lengths, digests, documents],
    )
  }

  private async cursor(
    sql: ScribeSql,
    { header, generation }: StoredSession,
  ): Promise<SessionLogOffset> {
    const { rows } = await sql.query<{ event_count: string }>(
      `SELECT event_count::text FROM dsh_scribe.sessions
      WHERE deployment = $1 AND session_id = $2 AND generation = $3`,
      [this.db.deployment, JSON.stringify(header.id), generation],
    )
    const row = rows[0]
    if (row === undefined) throw new SessionPersistenceNotFoundError(header.id)
    return SessionLogOffset(Number(row.event_count))
  }

  private async range<Row extends ChunkRow>(
    session: StoredSession,
    offset: number,
    length: number,
    selection: string,
    signal?: AbortSignal,
  ): Promise<HistoryRange<Row>> {
    return this.db.read(async (sql) => {
      const count = await this.cursor(sql, session)
      const end = offset >= count ? offset : offset + Math.min(length, count - offset)
      if (end === offset) return { end, chunks: [] }
      const { rows: chunks } = await sql.query<Row>(
        `SELECT ${selection} FROM dsh_scribe.session_chunks c
        WHERE deployment = $1 AND session_id = $2 AND first_seq >= $3 AND first_seq < $4
          AND first_seq + event_count > $5 ORDER BY c.first_seq`,
        [
          this.db.deployment,
          JSON.stringify(session.header.id),
          Math.max(0, offset - EVENTS_PER_CHUNK + 1),
          end,
          offset,
        ],
      )
      return { end, chunks }
    }, signal)
  }

  private async fetch(
    session: StoredSession,
    needed: readonly ChunkReference[],
    signal?: AbortSignal,
  ): Promise<ReadonlyMap<number, string>> {
    return this.db.read(async (sql) => {
      const { rows } = await sql.query<ChunkBody>(
        `SELECT c.first_seq::text, c.events::text AS document
        FROM dsh_scribe.session_chunks c
        JOIN dsh_scribe.sessions s USING (deployment, session_id)
        WHERE c.deployment = $1 AND c.session_id = $2 AND s.generation = $3
          AND c.first_seq = ANY($4::bigint[])`,
        [
          this.db.deployment,
          JSON.stringify(session.header.id),
          session.generation,
          needed.map(({ first }) => first),
        ],
      )
      if (rows.length !== needed.length)
        throw new SessionPersistenceNotFoundError(session.header.id)
      return new Map(rows.map((row) => [Number(row.first_seq), row.document]))
    }, signal)
  }

  async read(
    session: StoredSession,
    offset: number,
    length: number,
    cached: boolean,
    signal?: AbortSignal,
  ): Promise<SessionEvent[]> {
    let range: HistoryRange
    let documents: readonly string[]
    const cache = cached ? this.cache : undefined
    if (cache === undefined) {
      const loaded = await this.range<ChunkBody>(
        session,
        offset,
        length,
        `${CHUNK_COLUMNS}, events::text AS document`,
        signal,
      )
      range = loaded
      documents = loaded.chunks.map((row) => row.document)
    } else {
      range = await this.range<ChunkRow>(session, offset, length, CHUNK_COLUMNS, signal)
      signal?.throwIfAborted()
      documents = await cache.read(
        session.header.id,
        session.generation,
        range.chunks.map((row) => ({ first: Number(row.first_seq), digest: row.digest })),
        (missing) => this.fetch(session, missing, signal),
        signal,
      )
    }
    signal?.throwIfAborted()
    const result: SessionEvent[] = []
    let next = offset
    for (const [index, row] of range.chunks.entries()) {
      const start = Number(row.first_seq)
      if ((index === 0 ? start > offset : start !== next) || start + row.event_count <= next) break
      const events = decodeChunk(session.header, row, documents[index])
      const end = Math.min(range.end, start + events.length)
      for (; next < end; next++) result.push(events[next - start])
    }
    if (next !== range.end) throw missingHistory(session.header.id)
    return result
  }

  async delete(id: SessionId, signal?: AbortSignal): Promise<boolean> {
    return this.db.write(async (sql) => {
      const { rowCount } = await sql.query(
        'DELETE FROM dsh_scribe.sessions WHERE deployment = $1 AND session_id = $2',
        [this.db.deployment, JSON.stringify(id)],
      )
      return rowCount !== 0
    }, signal)
  }
}
