import { SessionId, SessionSeq, buildSessionHeader } from '@deepseek-ai/dsh-session'
import { Redis } from 'ioredis'
import { expect, test, vi } from 'vitest'

import {
  TestDeployment,
  admin,
  host,
  localUrl,
  postgresUrl,
  redisUrl,
  until,
  writerPid,
} from './support.ts'

import type { SessionEvent } from '@deepseek-ai/dsh-session'

async function historyKey(deployment: TestDeployment, id: SessionId): Promise<string> {
  const { rows } = await deployment.control.query<{
    store_id: string
    generation: string
    digest: string
  }>(
    `SELECT v.store_id, s.generation, c.digest FROM dsh_scribe.session_chunks c
    JOIN dsh_scribe.sessions s USING (deployment, session_id) CROSS JOIN dsh_scribe.schema_version v
    WHERE c.deployment = $1 AND c.session_id = $2 AND c.first_seq = 0`,
    [deployment.name, JSON.stringify(id)],
  )
  expect(rows).toHaveLength(1)
  const [{ store_id, generation, digest }] = rows
  return `dsh-scribe:history:1:${JSON.stringify([store_id, deployment.name, id, generation, 0, digest])}`
}

test.runIf(postgresUrl !== undefined && redisUrl !== undefined)(
  'authorized history gets cold misses, real Redis hits, and PostgreSQL fallback',
  async () => {
    await using control = await admin()
    await using deployment = new TestDeployment(control)
    const url = localUrl(redisUrl)
    const redis = new Redis(url.href, {
      lazyConnect: true,
      retryStrategy: null,
      connectTimeout: 1_000,
      commandTimeout: 1_000,
    })
    // oxlint-disable-next-line no-underscore-dangle -- A using binding is consumed only at scope disposal, so no-unused-vars requires the underscore.
    using _redisCleanup = { [Symbol.dispose]: () => redis.disconnect() }
    await redis.connect()
    await using scribe = await host(deployment.name, {
      sessions: true,
      redisUrlEnv: 'SCRIBE_TEST_REDIS_URL',
    })
    const { sessionPersistence: persistence, scribeReady } = scribe.ctx
    const id = SessionId('cache-session')
    const event: SessionEvent = {
      type: 'turn/start',
      seq: SessionSeq(0),
      time: 1,
      data: { turn: 1 },
    }
    const writer = await persistence.create(buildSessionHeader(id))
    await writer.append([event])
    await writer.close()
    const key = await historyKey(deployment, id)
    await using reader = await persistence.open(id, 'read')
    try {
      expect((await reader.read()).events).toEqual([event])
      expect(scribeReady.cacheStats()).toMatchObject({ hits: 0, misses: 1, postgresChunks: 1 })
      expect(await redis.get(key)).toBe(JSON.stringify([event]))
      expect(await redis.ttl(key)).toBeGreaterThan(0)
      expect((await reader.read()).events).toEqual([event])
      expect(scribeReady.cacheStats()).toMatchObject({ hits: 1, misses: 1, postgresChunks: 1 })
      // A structurally valid replacement with the same sequence is not authority.
      await redis.set(key, JSON.stringify([{ ...event, data: { turn: 2 } }]))
      expect((await reader.read()).events).toEqual([event])
      expect(scribeReady.cacheStats()).toMatchObject({ rejected: 1, postgresChunks: 2 })
      expect(await redis.del(key)).toBe(1)
      expect((await reader.read()).events).toEqual([event])
      expect(scribeReady.cacheStats()).toMatchObject({ misses: 2, postgresChunks: 3 })

      const clients = await redis.call('CLIENT', 'LIST')
      if (typeof clients !== 'string') throw new Error('Redis did not return a client listing')
      const connection = clients
        .split('\n')
        .find((line) => line.includes(` name=dsh-scribe:${deployment.name} `))
      const clientId = /^id=(\d+) /u.exec(connection ?? '')?.[1]
      if (clientId === undefined) throw new Error('Scribe Redis connection was not found')
      expect(await redis.call('CLIENT', 'KILL', 'ID', clientId)).toBe(1)
      expect((await reader.read()).events).toEqual([event])
      expect(scribeReady.cacheStats()).toMatchObject({ unavailable: 1, postgresChunks: 4 })
      const pid = await until(() => writerPid(control, deployment.name), 'Scribe PostgreSQL writer')
      await control.query('SELECT pg_terminate_backend($1, 2000)', [pid])
      await expect(reader.read()).rejects.toMatchObject({ code: 'SCRIBE_WRITER_LOST' })
      expect(await redis.get(key)).toBe(JSON.stringify([event]))
    } finally {
      await redis.del(key)
    }
  },
)

test.runIf(postgresUrl !== undefined && redisUrl !== undefined)(
  'an invalid Redis database cannot read or populate database zero',
  async () => {
    await using control = await admin()
    await using deployment = new TestDeployment(control)
    const zero = localUrl(redisUrl)
    zero.pathname = '/0'
    const invalid = new URL(zero)
    invalid.pathname = '/2147483647'
    const redis = new Redis(zero.href, {
      lazyConnect: true,
      retryStrategy: null,
      connectTimeout: 1_000,
      commandTimeout: 1_000,
    })
    // oxlint-disable-next-line no-underscore-dangle -- A using binding is consumed only at scope disposal, so no-unused-vars requires the underscore.
    using _redisCleanup = { [Symbol.dispose]: () => redis.disconnect() }
    await redis.connect()
    const env = 'SCRIBE_TEST_INVALID_DATABASE_REDIS_URL'
    vi.stubEnv(env, invalid.href)
    try {
      await using scribe = await host(deployment.name, { sessions: true, redisUrlEnv: env })
      const { sessionPersistence: persistence, scribeReady } = scribe.ctx
      const id = SessionId('cache-invalid-db')
      const event: SessionEvent = {
        type: 'turn/start',
        seq: SessionSeq(0),
        time: 1,
        data: { turn: 1 },
      }
      {
        await using writer = await persistence.create(buildSessionHeader(id))
        await writer.append([event])
      }
      const key = await historyKey(deployment, id)
      await using reader = await persistence.open(id, 'read')
      try {
        expect((await reader.read()).events).toEqual([event])
        expect(await redis.get(key)).toBeNull()
        await redis.set(key, JSON.stringify([event]))
        expect((await reader.read()).events).toEqual([event])
        expect(scribeReady.cacheStats()).toMatchObject({
          hits: 0,
          unavailable: 2,
          postgresChunks: 2,
        })
      } finally {
        await redis.del(key)
      }
    } finally {
      vi.unstubAllEnvs()
    }
  },
)
