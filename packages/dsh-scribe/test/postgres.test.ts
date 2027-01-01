import { Context } from '@deepseek-ai/cordis'
import { Storage } from '@deepseek-ai/dsh-storage'
import { Pool } from 'pg'
import { expect, test, vi } from 'vitest'

import * as scribe from '#scribe/index'

import { TestDeployment, admin, host, localUrl, postgresUrl, until, writerPid } from './support.ts'

import type * as scribeIndex from '#scribe/index'

async function applyConfig(config: Partial<scribeIndex.Config>): Promise<void> {
  const ctx = new Context()
  try {
    await ctx.plugin(Storage).await()
    await ctx.plugin(scribe, { deployment: 'facet-check', ...config }).await()
  } finally {
    await ctx.fiber.dispose()
  }
}

function exposedUrl(marker: string): string {
  const url = localUrl(postgresUrl)
  url.searchParams.set('application_name', 'scribe-exposed-probe')
  url.hash = marker
  return url.href
}

test('exposePostgres is a facet and Redis still requires sessions', async () => {
  await expect(applyConfig({})).rejects.toThrow(
    'Enable at least one Scribe facet: kv, sessions, or exposePostgres',
  )
  await expect(applyConfig({ exposePostgres: false })).rejects.toThrow(
    'Enable at least one Scribe facet: kv, sessions, or exposePostgres',
  )
  await expect(
    applyConfig({ exposePostgres: true, redisUrlEnv: 'SCRIBE_TEST_REDIS_URL' }),
  ).rejects.toThrow('Scribe Redis cache requires the sessions facet')
})

test.runIf(postgresUrl !== undefined)(
  'exposePostgres is opt-in and leaves the sessions cache statistics unchanged',
  async () => {
    await using control = await admin()
    await using first = new TestDeployment(control)
    await using second = new TestDeployment(control)
    await using defaultHost = await host(first.name, { kv: true })
    expect(defaultHost.ctx.scribeReady.cacheStats()).toBeUndefined()
    expect(defaultHost.ctx.scribeReady.postgres).toBeUndefined()
    expect('postgres' in defaultHost.ctx.scribeReady).toBe(false)

    await using explicitOff = await host(second.name, {
      exposePostgres: false,
      sessions: true,
    })
    expect(explicitOff.ctx.scribeReady.cacheStats()).toBeUndefined()
    expect(explicitOff.ctx.scribeReady.postgres).toBeUndefined()
  },
)

test.runIf(postgresUrl !== undefined)(
  'exposePostgres alone exposes a stable identity and independent pools with the startup credential',
  async () => {
    await using control = await admin()
    await using deployment = new TestDeployment(control)
    const env = 'SCRIBE_TEST_EXPOSE_POSTGRES_URL'
    const marker = `scribe-exposed-secret-${deployment.name}`
    const startupUrl = exposedUrl(marker)
    vi.stubEnv(env, startupUrl)
    const scribeHost = await host(deployment.name, { exposePostgres: true }, env)
    try {
      const ready = scribeHost.ctx.scribeReady
      expect(ready.cacheStats()).toBeUndefined()
      const postgres = ready.postgres
      expect(postgres).toBeDefined()
      if (postgres === undefined) throw new Error('Scribe did not expose PostgreSQL')
      expect(postgres.deployment).toBe(deployment.name)
      expect(postgres.identity).toMatch(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/u)
      const schema = await control.query<{ store_id: string }>(
        'SELECT store_id FROM dsh_scribe.schema_version WHERE singleton',
      )
      expect(postgres.identity).toBe(schema.rows[0]?.store_id)
      expect(postgres.signal.aborted).toBe(false)
      expect(JSON.stringify(postgres)).not.toContain(marker)
      expect(JSON.stringify(postgres)).not.toContain(startupUrl)

      // The credential is resolved once; later environment changes do not alter it.
      vi.stubEnv(env, 'postgresql://127.0.0.1/')
      const first = await postgres.openPool()
      const second = await postgres.openPool()
      expect(first).not.toBe(second)
      expect(first).toBeInstanceOf(Pool)
      expect(first.options.connectionTimeoutMillis).toBeGreaterThan(0)
      expect(first.options.query_timeout).toBeGreaterThan(0)
      expect(JSON.stringify(first.options)).not.toContain(marker)
      expect(Object.keys(first.options)).not.toContain('connectionString')
      const clientA = await first.connect()
      const clientB = await second.connect()
      try {
        const a = await clientA.query<{
          pid: number
          name: string
          locks: number
          store: string
        }>(
          `SELECT pg_backend_pid() AS pid, current_setting('application_name') AS name,
            (SELECT count(*)::int FROM pg_locks
              WHERE locktype = 'advisory' AND pid = pg_backend_pid()) AS locks,
            (SELECT store_id FROM dsh_scribe.schema_version WHERE singleton) AS store`,
        )
        const b = await clientB.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')
        expect(a.rows[0]?.pid).not.toBe(b.rows[0]?.pid)
        expect(a.rows[0]?.name).toBe('scribe-exposed-probe')
        expect(a.rows[0]?.locks).toBe(0)
        expect(a.rows[0]?.store).toBe(postgres.identity)
        const writer = await until(() => writerPid(control, deployment.name), 'Scribe writer')
        expect(a.rows[0]?.pid).not.toBe(writer)
        expect(b.rows[0]?.pid).not.toBe(writer)
      } finally {
        clientA.release()
        clientB.release()
      }
      await first.end()
      await second.end()

      vi.stubEnv(env, startupUrl)
      await expect(host(deployment.name, { exposePostgres: true }, env)).rejects.toThrow(
        /already has a writer/,
      )
      // The same database keeps its identity for another deployment.
      const other = new TestDeployment(control)
      try {
        await using otherHost = await host(other.name, { exposePostgres: true })
        expect(otherHost.ctx.scribeReady.postgres?.identity).toBe(postgres.identity)
      } finally {
        await other[Symbol.asyncDispose]()
      }
    } finally {
      vi.unstubAllEnvs()
      await scribeHost[Symbol.asyncDispose]()
    }
  },
)

test.runIf(postgresUrl !== undefined)(
  'a mounted credentials provider is authoritative and resolved once',
  async () => {
    await using control = await admin()
    await using deployment = new TestDeployment(control)
    const env = 'SCRIBE_TEST_PROVIDER_POSTGRES_URL'
    vi.stubEnv(env, 'postgresql://127.0.0.1/')
    const marker = `scribe-provider-secret-${deployment.name}`
    let current: string | undefined = exposedUrl(marker)
    let calls = 0
    const ctx = new Context()
    try {
      await ctx.plugin(Storage).await()
      ctx.reflect.provide('credentials', {
        resolve: async () => {
          calls++
          return current === undefined ? undefined : { value: current, source: 'test' }
        },
      })
      await ctx
        .plugin(scribe, {
          deployment: deployment.name,
          exposePostgres: true,
          postgresUrlEnv: env,
        })
        .await()
      const postgres = ctx.scribeReady.postgres
      if (postgres === undefined) throw new Error('Scribe did not expose PostgreSQL')
      expect(calls).toBe(1)
      current = 'postgresql://127.0.0.1/'
      const pool = await postgres.openPool()
      try {
        const { rows } = await pool.query<{ store: string; name: string }>(
          `SELECT (SELECT store_id FROM dsh_scribe.schema_version WHERE singleton) AS store,
            current_setting('application_name') AS name`,
        )
        expect(rows[0]).toEqual({ store: postgres.identity, name: 'scribe-exposed-probe' })
        expect(calls).toBe(1)
      } finally {
        await pool.end()
      }
      expect(calls).toBe(1)
    } finally {
      await ctx.fiber.dispose()
      vi.unstubAllEnvs()
    }
  },
)

test.runIf(postgresUrl !== undefined)(
  'exposePostgres fails startup when the authoritative credential is missing or fails',
  async () => {
    await using control = await admin()
    await using deployment = new TestDeployment(control)
    const env = 'SCRIBE_TEST_FAILING_POSTGRES_URL'
    vi.stubEnv(env, localUrl(postgresUrl).href)
    const failures = [
      {
        resolve: async () => undefined,
        message: `Missing Scribe connection credential ${env}`,
      },
      {
        resolve: async () => {
          throw new Error('credential provider failed')
        },
        message: 'credential provider failed',
      },
    ]
    try {
      for (const failure of failures) {
        const ctx = new Context()
        try {
          // oxlint-disable-next-line no-await-in-loop -- Each failure case uses a fresh context disposed before the next.
          await ctx.plugin(Storage).await()
          ctx.reflect.provide('credentials', { resolve: failure.resolve })
          // oxlint-disable-next-line no-await-in-loop -- The rejected plugin startup settles before readiness is checked and this context is disposed.
          await expect(
            ctx
              .plugin(scribe, {
                deployment: deployment.name,
                exposePostgres: true,
                postgresUrlEnv: env,
              })
              .await(),
          ).rejects.toThrow(failure.message)
          expect(ctx.get('scribeReady')).toBeUndefined()
        } finally {
          // oxlint-disable-next-line no-await-in-loop -- Dispose this failure case's context before starting the next one.
          await ctx.fiber.dispose()
        }
      }
    } finally {
      vi.unstubAllEnvs()
    }
  },
)

test.runIf(postgresUrl !== undefined)(
  'losing the writer lock revokes the capability and ends issued pools',
  async () => {
    await using control = await admin()
    await using deployment = new TestDeployment(control)
    const scribeHost = await host(deployment.name, { exposePostgres: true })
    try {
      const postgres = scribeHost.ctx.scribeReady.postgres
      if (postgres === undefined) throw new Error('Scribe did not expose PostgreSQL')
      const pool = await postgres.openPool()
      pool.on('error', () => {})
      await pool.query('SELECT 1')
      const pid = await until(() => writerPid(control, deployment.name), 'Scribe writer')
      await control.query('SELECT pg_terminate_backend($1, 2000)', [pid])
      const rejection = await until(async () => {
        try {
          const probePool = await postgres.openPool()
          await probePool.end()
          return undefined
        } catch (error) {
          return error instanceof Error ? error : new Error(String(error))
        }
      }, 'capability revocation after writer loss')
      expect(rejection).toMatchObject({ code: 'SCRIBE_WRITER_LOST' })
      expect(rejection.message).not.toMatch(/postgresql:|secret/iu)
      await expect(postgres.openPool()).rejects.toMatchObject({ code: 'SCRIBE_WRITER_LOST' })
      expect(postgres.signal.aborted).toBe(true)
      await expect(pool.query('SELECT 1')).rejects.toThrow(
        /pool after calling end|terminating|connection/iu,
      )
      expect((await control.query('SELECT 1')).rowCount).toBe(1)
      await until(
        async () => ((await writerPid(control, deployment.name)) === undefined ? true : undefined),
        'terminated Scribe writer to release its lock',
      )
      await using replacement = await host(deployment.name, { exposePostgres: true })
      expect(replacement.ctx.scribeReady.postgres?.identity).toBe(postgres.identity)
    } finally {
      await scribeHost[Symbol.asyncDispose]()
    }
  },
)

test.runIf(postgresUrl !== undefined)(
  'shutdown revokes the capability and ends issued pools',
  async () => {
    await using control = await admin()
    await using deployment = new TestDeployment(control)
    const scribeHost = await host(deployment.name, { exposePostgres: true })
    let disposed = false
    try {
      const postgres = scribeHost.ctx.scribeReady.postgres
      if (postgres === undefined) throw new Error('Scribe did not expose PostgreSQL')
      const pool = await postgres.openPool()
      pool.on('error', () => {})
      await pool.query('SELECT 1')
      await scribeHost[Symbol.asyncDispose]()
      disposed = true
      await expect(postgres.openPool()).rejects.toMatchObject({ code: 'SCRIBE_POSTGRES_REVOKED' })
      expect(postgres.signal.aborted).toBe(true)
      await expect(pool.query('SELECT 1')).rejects.toThrow(/pool after calling end|terminating/iu)
      expect(scribeHost.ctx.get('scribeReady')).toBeUndefined()
      await using replacement = await host(deployment.name, { exposePostgres: true })
      expect(replacement.ctx.scribeReady.postgres?.identity).toBe(postgres.identity)
    } finally {
      if (!disposed) await scribeHost[Symbol.asyncDispose]()
    }
  },
)
