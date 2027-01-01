import {
  SessionId,
  SessionLogOffset,
  SessionSeq,
  buildSessionHeader,
} from '@deepseek-ai/dsh-session'
import PersistedSessionData from '@deepseek-ai/dsh-session-data-persisted'
import {
  SessionAlreadyOwnedError,
  SessionFormatUnsupportedError,
  SessionPersistenceCorruptionError,
  SessionReadOnlyError,
} from '@deepseek-ai/dsh-session-persistence'
import { SessionStore } from '@deepseek-ai/dsh-session-store'
import { expect, test, vi } from 'vitest'

import { commitRelay } from './commit-relay.ts'
import { TestDeployment, admin, host, localUrl, postgresUrl, until } from './support.ts'

import type { Context } from '@deepseek-ai/cordis'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import type { SessionPersistenceCreateOptions } from '@deepseek-ai/dsh-session-persistence'
import type { Client } from 'pg'

function events(start: number, count: number): SessionEvent[] {
  return Array.from({ length: count }, (_, index) => ({
    type: 'turn/start',
    seq: SessionSeq(start + index),
    time: start + index,
    data: { turn: start + index + 1 },
  }))
}

async function liveSession(ctx: Context, id: SessionId) {
  await ctx.plugin(SessionStore).await()
  await ctx.plugin(PersistedSessionData).await()
  const data = await ctx.sessionData.create(id)
  const session = ctx.sessions.prepare(data, { mode: 'create' })
  await data.flush()
  ctx.sessions.enter(session)
  ctx.sessions.announce(session)
  return { session, data }
}

function appendTurn(session: Session, turn: number): readonly SessionEvent[] {
  return session.append([
    ['turn/start', { turn }],
    ['turn/end', { turn, reason: { kind: 'completed' } }],
  ])
}

async function committedEvents(deployment: TestDeployment, id: SessionId): Promise<SessionEvent[]> {
  const { rows } = await deployment.control.query<{ event: SessionEvent }>(
    `SELECT event FROM dsh_scribe.session_chunks c, LATERAL json_array_elements(c.events) AS element(event)
    WHERE deployment = $1 AND session_id = $2 ORDER BY (event->>'seq')::int`,
    [deployment.name, JSON.stringify(id)],
  )
  return rows.map(({ event }) => event)
}

async function lockSession(
  blocker: Client,
  deployment: TestDeployment,
  id: SessionId,
): Promise<void> {
  await blocker.query(
    'SELECT 1 FROM dsh_scribe.sessions WHERE deployment = $1 AND session_id = $2 FOR UPDATE',
    [deployment.name, JSON.stringify(id)],
  )
}

function blockedMutation(
  deployment: TestDeployment,
  operation: 'UPDATE' | 'DELETE',
): Promise<number> {
  const statement = operation === 'DELETE' ? 'DELETE FROM' : operation
  return until(async () => {
    const { rows } = await deployment.control.query<{ pid: number }>(
      `SELECT pid FROM pg_stat_activity WHERE datname = current_database()
      AND application_name = $1 AND wait_event_type = 'Lock' AND query LIKE $2`,
      [`dsh-scribe:${deployment.name}`, `${statement} dsh_scribe.sessions%`],
    )
    return rows[0]?.pid
  }, `Scribe session ${operation} to wait on its row lock`)
}

test.runIf(postgresUrl !== undefined)(
  'stored slices cross chunk boundaries, fork exact prefixes, and continue across a host restart',
  async () => {
    await using control = await admin()
    await using deployment = new TestDeployment(control)
    const parent = buildSessionHeader(SessionId('parent'))
    const child = buildSessionHeader(SessionId('child'), {
      origin: 'subagent',
      parentSession: parent.id,
      isSeeded: true,
      delegationDepth: 1,
    })
    const original = events(0, 705)
    const marker: SessionEvent = {
      type: 'session/end-seed',
      seq: SessionSeq(310),
      time: 900,
      data: { inherited: true },
    }
    {
      await using scribe = await host(deployment.name, { sessions: true })
      const persistence = scribe.ctx.sessionPersistence
      const writer = await persistence.create(parent)
      await expect(persistence.open(parent.id, 'write')).rejects.toMatchObject({
        sessionId: parent.id,
      })
      await expect(persistence.create(parent)).rejects.toMatchObject({ sessionId: parent.id })
      const reader = await persistence.open(parent.id, 'read')
      const pending = await persistence.stat(parent.id)
      expect(pending).toMatchObject({ header: parent, eventCount: 0 })
      expect(await persistence.list()).toContainEqual(pending)
      await writer.append(original.slice(0, 5))
      const durable = await persistence.stat(parent.id)
      expect(durable).toMatchObject({ header: parent, eventCount: 5 })
      expect(durable?.revision).not.toBe(pending?.revision)
      expect(await persistence.list()).toContainEqual(durable)
      await writer.append(original.slice(5))
      await expect(writer.append(original.slice(0, 1))).rejects.toThrow(/expected 705/)
      await expect(writer.append(events(706, 1))).rejects.toThrow(/expected 705/)
      await expect(reader.append(events(705, 1))).rejects.toBeInstanceOf(SessionReadOnlyError)
      expect((await reader.read(121, 156)).events).toEqual(original.slice(121, 277))
      await persistence.flush()
      await expect(
        persistence.create(child, {
          inheritedEventCount: SessionLogOffset(309),
          parentSource: {
            sessionId: parent.id,
            endSeq: SessionLogOffset(310),
            continuation: [marker],
          },
        }),
      ).rejects.toMatchObject({ code: 'SESSION_FORK_INHERITED_COUNT_MISMATCH' })
      const fork = await persistence.create(child, {
        inheritedEventCount: SessionLogOffset(310),
        parentSource: {
          sessionId: parent.id,
          endSeq: SessionLogOffset(310),
          continuation: [marker],
        },
      })
      expect((await fork.read(307)).events).toEqual([...original.slice(307, 310), marker])
      await fork.close()
      await reader.close()
      await writer.close()
    }
    {
      await using scribe = await host(deployment.name, { sessions: true })
      const persistence = scribe.ctx.sessionPersistence
      const writer = await persistence.open(parent.id, 'write')
      await writer.append(events(705, 1))
      await writer.flush()
      const snapshot = await persistence.stat(child.id)
      expect(snapshot?.header).toEqual(child)
      expect(snapshot?.eventCount).toBe(311)
      const reader = await persistence.open(child.id, 'read')
      expect(reader.inheritedEventCount).toBe(310)
      expect((await reader.read()).events).toEqual([...original.slice(0, 310), marker])
      const stored = await control.query<{ seq: number }>(
        `SELECT (event->>'seq')::int AS seq
        FROM dsh_scribe.session_chunks, LATERAL json_array_elements(events) AS element(event)
        WHERE deployment = $1 AND session_id = $2 ORDER BY seq`,
        [deployment.name, JSON.stringify(parent.id)],
      )
      expect(stored.rows.map(({ seq }) => seq)).toEqual(
        Array.from({ length: 706 }, (_, index) => index),
      )
      await writer.close()
      const deletion = await persistence.reserveDeletion(parent.id)
      await deletion.delete()
      expect(await persistence.stat(parent.id)).toBeUndefined()
      expect((await reader.read(310)).events).toEqual([marker])
      await reader.close()
    }
  },
)

test.runIf(postgresUrl !== undefined)(
  'real SessionStore live events reach its checkpoint and provider shutdown drain once',
  async () => {
    await using control = await admin()
    await using deployment = new TestDeployment(control)
    const id = SessionId('live')
    await using scribe = await host(deployment.name, { sessions: true })
    const { ctx } = scribe
    const { session } = await liveSession(ctx, id)
    const before = appendTurn(session, 1)
    const flushed: string[] = []
    ctx.on('session-persistence/flush', (ids) => {
      flushed.push(...ids)
    })
    expect(await ctx.sessions.flush(session)).toBe(true)
    ctx.sessionPersistence.drainFlushed()
    expect(flushed).toEqual([id])
    expect((await committedEvents(deployment, id)).slice(-before.length)).toEqual(before)
    const after = appendTurn(session, 2)
    await scribe[Symbol.asyncDispose]()
    const committed = await committedEvents(deployment, id)
    expect(committed.slice(-before.length - after.length)).toEqual([...before, ...after])
    expect(committed.map(({ seq }) => seq)).toEqual(committed.map((_, seq) => seq))
  },
)

test.runIf(postgresUrl !== undefined)(
  'fork refuses an unknown required event in a fully inherited chunk or a missing chunk',
  async () => {
    await using control = await admin()
    await using deployment = new TestDeployment(control)
    await using scribe = await host(deployment.name, { sessions: true })
    const persistence = scribe.ctx.sessionPersistence
    const id = SessionId('future-event')
    const writer = await persistence.create(buildSessionHeader(id))
    const first = events(0, 3)
    await writer.append(first)
    await writer.append(events(3, 2))
    await writer.append(events(5, 1))
    await writer.close()
    const child = buildSessionHeader(SessionId('fork'), {
      origin: 'subagent',
      parentSession: id,
      isSeeded: true,
      delegationDepth: 1,
    })
    const options: SessionPersistenceCreateOptions = {
      inheritedEventCount: SessionLogOffset(5),
      parentSource: {
        sessionId: id,
        endSeq: SessionLogOffset(5),
        continuation: [
          { type: 'session/end-seed', seq: SessionSeq(5), time: 6, data: { inherited: true } },
        ],
      },
    }
    const replaceFirst = `UPDATE dsh_scribe.session_chunks SET events = $3::json
      WHERE deployment = $1 AND session_id = $2 AND first_seq = 0`
    const future = first.map((event) => ({ ...event, type: 'future/required' }))
    const key = [deployment.name, JSON.stringify(id)]
    await control.query(replaceFirst, [...key, JSON.stringify(future)])
    await expect(persistence.create(child, options)).rejects.toBeInstanceOf(
      SessionFormatUnsupportedError,
    )
    expect(await persistence.stat(child.id)).toBeUndefined()
    await expect(persistence.open(id, 'write')).rejects.toThrow(/future\/required/)
    await expect(persistence.open(id, 'write')).rejects.toThrow(/future\/required/)
    await using reader = await persistence.open(id, 'read')
    await expect(reader.read()).rejects.toThrow(/future\/required/)

    await control.query(replaceFirst, [...key, JSON.stringify(first)])
    await control.query(
      'DELETE FROM dsh_scribe.session_chunks WHERE deployment = $1 AND session_id = $2 AND first_seq = 3',
      key,
    )
    await expect(persistence.create(child, options)).rejects.toBeInstanceOf(
      SessionPersistenceCorruptionError,
    )
    expect(await persistence.stat(child.id)).toBeUndefined()
  },
)

test.runIf(postgresUrl !== undefined)(
  'a canceled live write retains its batch ahead of events published during and after rollback',
  async () => {
    await using control = await admin()
    await using blocker = await admin()
    await using deployment = new TestDeployment(control)
    await using scribe = await host(deployment.name, { sessions: true })
    const { ctx } = scribe
    const id = SessionId('live-retry')
    const { session } = await liveSession(ctx, id)
    await ctx.sessions.flush(session)
    const baseline = await committedEvents(deployment, id)
    ctx.sessionPersistence.drainFlushed()
    const changed: SessionId[] = []
    ctx.on('session-persistence/flush', (ids) => {
      changed.push(...ids)
    })

    await blocker.query('BEGIN')
    const late: SessionEvent[] = []
    try {
      await lockSession(blocker, deployment, id)
      late.push(...appendTurn(session, 1))
      const attempt = Promise.allSettled([ctx.sessions.flush(session)])
      const pid = await blockedMutation(deployment, 'UPDATE')
      late.push(...appendTurn(session, 2))
      const cancellation = await control.query<{ canceled: boolean }>(
        'SELECT pg_cancel_backend($1) AS canceled',
        [pid],
      )
      expect(cancellation.rows[0]?.canceled).toBe(true)
      expect(await attempt).toMatchObject([{ status: 'rejected', reason: { code: '57014' } }])
      expect(await committedEvents(deployment, id)).toEqual(baseline)
      ctx.sessionPersistence.drainFlushed()
      expect(changed).toEqual([])
    } finally {
      await blocker.query('ROLLBACK')
    }
    late.push(...appendTurn(session, 3))
    expect(await ctx.sessions.flush(session)).toBe(true)
    expect(await committedEvents(deployment, id)).toEqual([...baseline, ...late])
    ctx.sessionPersistence.drainFlushed()
    expect(changed).toEqual([id])
  },
)

for (const operation of ['flush', 'close'] as const) {
  test.runIf(postgresUrl !== undefined)(
    `live ${operation} waits for events published during its in-flight write`,
    async () => {
      await using control = await admin()
      await using blocker = await admin()
      await using nextBlocker = await admin()
      await using deployment = new TestDeployment(control)
      await using scribe = await host(deployment.name, { sessions: true })
      const { ctx } = scribe
      const id = SessionId('live-quiescence')
      const { session, data } = await liveSession(ctx, id)
      await ctx.sessions.flush(session)
      const baseline = await committedEvents(deployment, id)
      const next = await nextBlocker.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')
      const nextPid = next.rows[0].pid
      let firstLock = false
      let nextLock = false
      try {
        await blocker.query('BEGIN')
        firstLock = true
        await lockSession(blocker, deployment, id)
        const first = appendTurn(session, 1)
        let settled = false
        const barrier = operation === 'flush' ? ctx.sessions.flush(session) : data.close()
        const completion = Promise.allSettled([
          barrier.finally(() => {
            settled = true
          }),
        ])
        const pid = await blockedMutation(deployment, 'UPDATE')
        const second = appendTurn(session, 2)

        // Queue behind the first write so the second write cannot race the
        // independent read that checks what calling the barrier guarantees.
        await nextBlocker.query('BEGIN')
        nextLock = true
        const waiting = Promise.allSettled([lockSession(nextBlocker, deployment, id)])
        await until(async () => {
          const { rows } = await control.query<{ blocked: boolean }>(
            'SELECT $2::integer = ANY(pg_blocking_pids($1)) AS blocked',
            [nextPid, pid],
          )
          return rows[0]?.blocked ? true : undefined
        }, 'next row lock to queue behind the Scribe write')
        await blocker.query('ROLLBACK')
        firstLock = false
        expect(await waiting).toMatchObject([{ status: 'fulfilled' }])
        await blockedMutation(deployment, 'UPDATE')
        expect(settled).toBe(false)
        expect(await committedEvents(deployment, id)).toEqual([...baseline, ...first])
        await nextBlocker.query('ROLLBACK')
        nextLock = false
        expect(await completion).toMatchObject([{ status: 'fulfilled' }])
        expect(await committedEvents(deployment, id)).toEqual([...baseline, ...first, ...second])
      } finally {
        if (firstLock) await blocker.query('ROLLBACK')
        if (nextLock) await nextBlocker.query('ROLLBACK')
      }
    },
  )
}

test.runIf(postgresUrl !== undefined)(
  'an unobserved live commit fences the handle without replaying the committed events',
  async () => {
    await using control = await admin()
    await using deployment = new TestDeployment(control)
    await using relay = await commitRelay(localUrl(postgresUrl))
    const env = 'SCRIBE_TEST_LIVE_RELAY_POSTGRES_URL'
    vi.stubEnv(env, relay.url.href)
    try {
      await using scribe = await host(deployment.name, { sessions: true }, env)
      const { ctx } = scribe
      const id = SessionId('live-commit-unknown')
      const { data, session } = await liveSession(ctx, id)
      await ctx.sessions.flush(session)
      const baseline = await committedEvents(deployment, id)
      relay.arm()
      const first = appendTurn(session, 1)
      await expect(ctx.sessions.flush(session)).rejects.toMatchObject({
        code: 'SCRIBE_COMMIT_UNKNOWN',
      })
      appendTurn(session, 2)
      await expect(ctx.sessions.flush(session)).rejects.toMatchObject({
        code: 'SCRIBE_COMMIT_UNKNOWN',
      })
      await expect(data.close()).rejects.toMatchObject({ code: 'SCRIBE_COMMIT_UNKNOWN' })
      expect(await committedEvents(deployment, id)).toEqual([...baseline, ...first])
    } finally {
      vi.unstubAllEnvs()
    }
  },
)

test.runIf(postgresUrl !== undefined)(
  'listing omits only unreadable stored headers while healthy history remains readable',
  async () => {
    await using control = await admin()
    await using deployment = new TestDeployment(control)
    await using scribe = await host(deployment.name, { sessions: true })
    const persistence = scribe.ctx.sessionPersistence
    const healthy = buildSessionHeader(SessionId('healthy'))
    const corrupt = buildSessionHeader(SessionId('corrupt'))
    const future = buildSessionHeader(SessionId('future'))
    const invalidId = buildSessionHeader(SessionId('invalid-id'))
    const original = events(0, 2)
    for (const header of [healthy, corrupt, future, invalidId]) {
      // oxlint-disable-next-line no-await-in-loop -- Each stored header fixture is materialized and disposed before the next.
      await using writer = await persistence.create(header)
      if (header === healthy) {
        // oxlint-disable-next-line no-await-in-loop -- The healthy fixture records events before the remaining headers are flushed.
        await writer.append(original)
      } else {
        // oxlint-disable-next-line no-await-in-loop -- Flush materializes an empty stored session before the next fixture is created.
        await writer.flush()
      }
    }
    const replaceHeader =
      'UPDATE dsh_scribe.sessions SET header = $3::json WHERE deployment = $1 AND session_id = $2'
    await control.query(replaceHeader, [
      deployment.name,
      JSON.stringify(corrupt.id),
      JSON.stringify({ ...corrupt, createdAt: -1 }),
    ])
    await control.query(replaceHeader, [
      deployment.name,
      JSON.stringify(future.id),
      JSON.stringify({ ...future, version: future.version + 1 }),
    ])
    await control.query(
      'UPDATE dsh_scribe.sessions SET session_id = $3 WHERE deployment = $1 AND session_id = $2',
      [deployment.name, JSON.stringify(invalidId.id), 'malformed stored key'],
    )

    expect(await persistence.list()).toMatchObject([{ header: healthy, eventCount: 2 }])
    await expect(persistence.stat(corrupt.id)).rejects.toBeInstanceOf(
      SessionPersistenceCorruptionError,
    )
    await expect(persistence.open(future.id, 'read')).rejects.toBeInstanceOf(
      SessionFormatUnsupportedError,
    )
    await using reader = await persistence.open(healthy.id, 'read')
    expect((await reader.read()).events).toEqual(original)
  },
)

test.runIf(postgresUrl !== undefined)(
  'releasing a canceled deletion joins the claim release without replacing the original error',
  async () => {
    await using control = await admin()
    await using blocker = await admin()
    await using deployment = new TestDeployment(control)
    await using scribe = await host(deployment.name, { sessions: true })
    const persistence = scribe.ctx.sessionPersistence
    const id = SessionId('delete-rollback')
    const original = events(0, 2)
    {
      await using writer = await persistence.create(buildSessionHeader(id))
      await writer.append(original)
    }
    await using deletion = await persistence.reserveDeletion(id)
    await blocker.query('BEGIN')
    try {
      await lockSession(blocker, deployment, id)
      const remove = async () => {
        await using reservation = deletion
        await reservation.delete()
      }
      const result = Promise.allSettled([remove()])
      const pid = await blockedMutation(deployment, 'DELETE')
      let releaseSettled = false
      const released = Promise.allSettled([
        deletion.release().finally(() => {
          releaseSettled = true
        }),
      ])
      await expect(persistence.open(id, 'write')).rejects.toBeInstanceOf(SessionAlreadyOwnedError)
      expect(releaseSettled).toBe(false)
      const cancellation = await control.query<{ canceled: boolean }>(
        'SELECT pg_cancel_backend($1) AS canceled',
        [pid],
      )
      expect(cancellation.rows[0]?.canceled).toBe(true)
      expect(await result).toMatchObject([{ status: 'rejected', reason: { code: '57014' } }])
      expect(await released).toMatchObject([{ status: 'fulfilled' }])
    } finally {
      await blocker.query('ROLLBACK')
    }
    await using writer = await persistence.open(id, 'write')
    expect((await writer.read()).events).toEqual(original)
  },
)
