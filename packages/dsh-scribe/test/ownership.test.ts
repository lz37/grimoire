import { SessionId, SessionSeq, buildSessionHeader } from '@deepseek-ai/dsh-session'
import { defineDomain, domainTable } from '@deepseek-ai/dsh-storage-domain'
import { expect, test, vi } from 'vitest'
import { z } from 'zod'

import { commitRelay } from './commit-relay.ts'
import { TestDeployment, admin, host, localUrl, postgresUrl, until, writerPid } from './support.ts'

import type { SessionEvent } from '@deepseek-ai/dsh-session'

const spec = defineDomain({
  name: 'test_fence',
  version: 1,
  tables: { rows: domainTable(z.string()) },
})

const event: SessionEvent = { type: 'turn/start', seq: SessionSeq(0), time: 1, data: { turn: 1 } }

test.runIf(postgresUrl !== undefined)(
  'a disconnected holder cannot commit after another host takes over',
  async () => {
    await using control = await admin()
    await using same = new TestDeployment(control)
    await using other = new TestDeployment(control)
    await using original = await host(same.name, { kv: true, sessions: true })
    const first = await original.ctx.storageDomain.open(spec)
    const writer = await original.ctx.sessionPersistence.create(
      buildSessionHeader(SessionId('owned')),
    )
    await writer.append([event])
    await first.table('rows').put('keeper', 'original')
    await expect(host(same.name, { kv: true })).rejects.toThrow(/already has a writer/)
    await using distinct = await host(other.name, { kv: true })
    const isolation = await distinct.ctx.storageDomain.open(spec)
    expect(isolation.table('rows').get('keeper')).toBeUndefined()
    await isolation.table('rows').put('keeper', 'other deployment')
    const pid = await until(() => writerPid(control, same.name), 'original PostgreSQL writer')
    await control.query('SELECT pg_terminate_backend($1, 2000)', [pid])
    await using replacement = await host(same.name, { kv: true, sessions: true })
    await expect(first.table('rows').put('stale', 'forbidden')).rejects.toMatchObject({
      code: 'SCRIBE_WRITER_LOST',
    })
    await expect(writer.append([{ ...event, seq: SessionSeq(1) }])).rejects.toThrow(/ownership/i)
    await expect(writer.flush()).rejects.toThrow(/ownership/i)
    await expect(writer.close()).rejects.toThrow(/ownership/i)
    const second = await replacement.ctx.storageDomain.open(spec)
    expect(second.table('rows').get('stale')).toBeUndefined()
    expect(second.table('rows').get('keeper')).toBe('original')
    const newWriter = await replacement.ctx.sessionPersistence.open(writer.id, 'write')
    await newWriter.append([{ ...event, seq: SessionSeq(1), data: { turn: 2 } }])
    expect((await newWriter.read()).events.map(({ data }) => data)).toEqual([
      { turn: 1 },
      { turn: 2 },
    ])
    await first.close()
    await second.close()
    await isolation.close()
  },
)

test.runIf(postgresUrl !== undefined)(
  'losing a committed batch receipt quarantines the Domain and never replays it',
  async () => {
    await using control = await admin()
    await using deployment = new TestDeployment(control)
    await using relay = await commitRelay(localUrl(postgresUrl))
    const env = 'SCRIBE_TEST_RELAY_POSTGRES_URL'
    vi.stubEnv(env, relay.url.href)
    try {
      await using first = await host(deployment.name, { kv: true }, env)
      const storage = await first.ctx.storageDomain.open(spec)
      const table = storage.table('rows')
      await table.put('a', 'a')
      await table.put('b', 'b')
      let notifications = 0
      first.ctx.on('domain/changed', (change) => {
        if (change.operation === 'deleted') notifications++
      })
      relay.arm()
      await expect(table.deleteMany(['a', 'b'])).rejects.toMatchObject({ code: 'unknown-state' })
      expect(relay.dropped).toBe(true)
      expect(notifications).toBe(0)
      expect(() => table.get('a')).toThrow(/commit result/)
      await expect(table.put('retry', 'not admitted')).rejects.toMatchObject({
        code: 'unknown-state',
      })
      await storage.close()
      await until(
        async () => ((await writerPid(control, deployment.name)) === undefined ? true : undefined),
        'disconnected PostgreSQL writer to exit',
      )
      await using replacement = await host(deployment.name, { kv: true })
      const recovered = await replacement.ctx.storageDomain.open(spec)
      expect([...recovered.table('rows').entries()]).toEqual([])
      await recovered.close()
    } finally {
      vi.unstubAllEnvs()
    }
  },
)
