import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { Pool } from 'pg'
import { expect, test, vi } from 'vitest'

import { openSending } from '#sending/index'

import type { Sending, SendingBackend } from '#sending/index'

const postgresUrl = process.env.SENDING_TEST_POSTGRES_URL
const local = { kind: 'pglite' } as const

function isolatedUrl(value: string | undefined) {
  const url = URL.parse(value ?? '')
  if (
    !url ||
    !['postgres:', 'postgresql:'].includes(url.protocol) ||
    !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) ||
    [...url.searchParams.keys()].some((key) => ['host', 'hostaddr', 'service'].includes(key))
  ) {
    throw new Error('Sending integration tests require an isolated loopback database URL')
  }
  return url.href
}

test.skipIf(!postgresUrl)(
  'PostgreSQL isolates deployments and refuses unsafe backend switches',
  async () => {
    const connectionString = isolatedUrl(postgresUrl)
    const deployment = `Test-${randomUUID()}`
    const alternate = deployment.toLowerCase()
    const control = new Pool({ connectionString, connectionTimeoutMillis: 2_000 })
    const pools: Pool[] = []
    const active: Sending[] = []
    const directory = await mkdtemp(join(tmpdir(), 'grimoire-sending-postgres-'))
    const marker = join(directory, 'controller')
    function backend(application_name: string, signal?: AbortSignal): SendingBackend {
      return {
        kind: 'postgres',
        identity: 'test-database',
        ...(signal ? { signal } : {}),
        openPool() {
          const pool = new Pool({
            connectionString,
            connectionTimeoutMillis: 2_000,
            statement_timeout: 5_000,
            query_timeout: 6_000,
            application_name,
          })
          pools.push(pool)
          return pool
        },
      }
    }
    async function open(target: SendingBackend, name = deployment, path = marker) {
      const sending = await openSending({ directory: path, deployment: name, backend: target })
      active.push(sending)
      return sending
    }
    try {
      const job = {
        id: randomUUID(),
        partition: 'synthetic scope',
        text: 'temporary synthetic body',
      }
      const embedded = await open(local)
      await embedded.enqueue(job)
      await embedded.stop()
      await expect(open(backend('must-not-open'))).rejects.toMatchObject({ code: 'switch_blocked' })
      expect(pools).toHaveLength(0)

      const drained = await open(local)
      expect(await drained.cancel(job.partition, job.id)).toBe(true)
      await expect(drained.prepareSwitch(() => false)).rejects.toMatchObject({
        code: 'switch_blocked',
      })
      await drained.prepareSwitch(() => true)

      const writer = new AbortController()
      const postgres = await open(backend('sending-original-credential', writer.signal))
      const [original] = pools
      if (!original) throw new Error('PostgreSQL pool not opened')
      expect(await postgres.enqueue(job)).toBe(true)
      await expect(
        open(backend('contender'), deployment, join(directory, 'contender')),
      ).rejects.toMatchObject({
        code: 'in_use',
      })
      const other = await open(
        backend('sending-alternate'),
        alternate,
        join(directory, 'alternate'),
      )
      expect(await other.inspect(job.partition, job.id)).toBeUndefined()
      expect(await other.enqueue({ ...job, text: 'other deployment' })).toBe(true)
      const stale = await other.take(job.partition)
      if (!stale) throw new Error('Missing lease before expiry')
      await control.query(
        `UPDATE "gq${alternate}".job SET started_on = now() - interval '2 minutes' WHERE id = $1`,
        [job.id],
      )
      expect(await other.inspect(job.partition, job.id)).toBe('expired')
      expect(await other.recoverUnsent(job.partition, job.id)).toBe(true)
      const replacement = await vi.waitFor(
        async () => {
          const next = await other.take(job.partition)
          if (!next) throw new Error('Abandoned retry not available yet')
          return next
        },
        { interval: 40, timeout: 2_500 },
      )
      expect(await stale.ack()).toBe(false)
      expect(await replacement.ack()).toBe(true)

      const lease = await postgres.take(job.partition)
      expect(lease?.job).toEqual(job)
      // The capability may start closing the pool while Sending still owns its checked-out client.
      const ending = original.end()
      writer.abort(new Error('postgres://synthetic-credential'))
      expect(lease?.signal.aborted).toBe(true)
      await expect(postgres.inspect(job.partition, job.id)).rejects.toMatchObject({
        code: 'unavailable',
      })
      await postgres.stop()
      await ending

      const disconnected: SendingBackend = {
        kind: 'postgres',
        identity: 'test-database',
        openPool() {
          throw new Error('postgres://synthetic-credential')
        },
      }
      await expect(open(disconnected)).rejects.toThrow('The delivery queue is unavailable')
      await expect(open(local)).rejects.toMatchObject({ code: 'switch_blocked' })
      const rotated = await open(backend('sending-replacement-credential'))
      expect(await rotated.inspect(job.partition, job.id)).toBe('expired')
      expect(await rotated.take(job.partition)).toBeUndefined()
      expect(await rotated.cancel(job.partition, job.id)).toBe(true)
      expect((await control.query(`SELECT data, output FROM "gq${deployment}".job`)).rows).toEqual(
        [],
      )
      expect((await control.query(`SELECT data, output FROM "gq${alternate}".job`)).rows).toEqual(
        [],
      )
      await rotated.prepareSwitch(() => true)
      const back = await open(local)
      expect(await back.inspect(job.partition, job.id)).toBeUndefined()
    } finally {
      try {
        await Promise.allSettled(active.map((sending) => sending.stop()))
        await control.query(`DROP SCHEMA IF EXISTS "gq${deployment}" CASCADE`)
        await control.query(`DROP SCHEMA IF EXISTS "gq${alternate}" CASCADE`)
      } finally {
        await control.end()
        await rm(directory, { recursive: true, force: true })
      }
    }
  },
  20_000,
)
