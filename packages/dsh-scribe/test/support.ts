import { randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'

import { Context } from '@deepseek-ai/cordis'
import { Storage } from '@deepseek-ai/dsh-storage'
import * as domains from '@deepseek-ai/dsh-storage-domain'
import { Client } from 'pg'

import * as scribe from '#scribe/index'

import type { Config } from '#scribe/index'

export const postgresUrl = process.env.SCRIBE_TEST_POSTGRES_URL
export const redisUrl = process.env.SCRIBE_TEST_REDIS_URL
export const dsh = process.env.SCRIBE_TEST_DSH

/** These tests may terminate their own connections or delete their own rows. */
export function localUrl(value: string | undefined): URL {
  const url = value === undefined ? undefined : URL.parse(value)
  if (
    !url ||
    !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) ||
    url.searchParams.has('host')
  ) {
    throw new Error('Scribe integration tests require isolated loopback service URLs')
  }
  return url
}

export async function admin(url = localUrl(postgresUrl)): Promise<Client & AsyncDisposable> {
  const client = new Client({ connectionString: url.href, connectionTimeoutMillis: 2_000 })
  await client.connect()
  return Object.assign(client, { [Symbol.asyncDispose]: () => client.end() })
}

export class TestDeployment implements AsyncDisposable {
  readonly name = `test-${randomUUID()}`

  constructor(readonly control: Client) {}

  async [Symbol.asyncDispose](): Promise<void> {
    if (
      (await this.control.query("SELECT to_regclass('dsh_scribe.deployments') AS tab")).rows[0]
        ?.tab == null
    )
      return
    await this.control.query('DELETE FROM dsh_scribe.deployments WHERE deployment = $1', [
      this.name,
    ])
  }
}

export interface TestHost extends AsyncDisposable {
  readonly ctx: Context
}

export async function host(
  deployment: string,
  options: Omit<Config, 'deployment' | 'postgresUrlEnv'>,
  postgresUrlEnv = 'SCRIBE_TEST_POSTGRES_URL',
): Promise<TestHost> {
  localUrl(process.env[postgresUrlEnv])
  if (options.redisUrlEnv !== undefined) localUrl(process.env[options.redisUrlEnv])
  const ctx = new Context()
  try {
    await ctx.plugin(Storage).await()
    await ctx.plugin(scribe, { deployment, postgresUrlEnv, ...options }).await()
    if (options.kv) await ctx.plugin(domains, { backend: 'scribe' }).await()
    return {
      ctx,
      [Symbol.asyncDispose]: async () => {
        await ctx.fiber.dispose()
      },
    }
  } catch (error) {
    await ctx.fiber.dispose()
    throw error
  }
}

export async function until<T>(probe: () => Promise<T | undefined>, label: string): Promise<T> {
  const deadline = Date.now() + 4_000
  do {
    // oxlint-disable-next-line no-await-in-loop -- Each probe must settle before the next timed observation.
    const result = await probe()
    if (result !== undefined) return result
    // oxlint-disable-next-line no-await-in-loop -- Polling requires a real delay between probes.
    await sleep(15)
  } while (Date.now() < deadline)
  throw new Error(`Timed out waiting for ${label}`)
}

export async function writerPid(
  control: Client,
  deployment: string,
  blockedDelete = false,
): Promise<number | undefined> {
  const { rows } = await control.query<{ pid: number }>(
    `SELECT pid FROM pg_stat_activity
    WHERE datname = current_database() AND application_name = $1 AND pid <> pg_backend_pid()
      AND (NOT $2::boolean OR (wait_event_type = 'Lock' AND query LIKE 'DELETE FROM dsh_scribe.kv_records%'))`,
    [`dsh-scribe:${deployment}`, blockedDelete],
  )
  return rows[0]?.pid
}
