import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

export const name = 'scribe-postgres-probe'
export const inject = ['scribeReady']

const root = process.env.SCRIBE_TEST_POSTGRES_ROOT
const ref = process.env.SCRIBE_TEST_POSTGRES_REF ?? 'SCRIBE_POSTGRES_URL'

function report(stage, value) {
  const target = join(root, stage)
  writeFileSync(`${target}.tmp`, JSON.stringify(value))
  renameSync(`${target}.tmp`, target)
}

async function check(ctx) {
  const ready = ctx.scribeReady
  const postgres = ready.postgres
  if (postgres === undefined) {
    report('ready', {
      exposed: false,
      cacheStats: typeof ready.cacheStats,
      keys: Object.keys(ready),
    })
    return
  }
  const receipt = {
    exposed: true,
    deployment: postgres.deployment,
    identity: postgres.identity,
    cacheStats: typeof ready.cacheStats,
    capabilityKeys: Object.keys(postgres),
    capabilityJson: JSON.stringify(postgres),
  }
  // The credential is selected once at startup; changing the launch reference
  // afterwards must not affect the capability's pools.
  process.env[ref] = 'postgresql://127.0.0.1/'
  const first = await postgres.openPool()
  const second = await postgres.openPool()
  first.on('error', () => {})
  second.on('error', () => {})
  receipt.distinctPools = first !== second
  receipt.poolOptionKeys = Object.keys(first.options)
  receipt.poolOptionsJson = JSON.stringify(first.options)
  receipt.poolTimeout = {
    connect: first.options.connectionTimeoutMillis,
    query: first.options.query_timeout,
  }
  try {
    const [one] = (
      await first.query(
        `SELECT current_database() AS database, pg_backend_pid() AS pid,
          (SELECT store_id FROM dsh_scribe.schema_version WHERE singleton) AS store_id,
          current_setting('application_name') AS application_name,
          (SELECT count(*)::int FROM pg_locks
            WHERE locktype = 'advisory' AND pid = pg_backend_pid()) AS advisory_locks`,
      )
    ).rows
    const [two] = (await second.query('SELECT pg_backend_pid() AS pid')).rows
    receipt.database = one.database
    receipt.storeId = one.store_id
    receipt.firstPid = one.pid
    receipt.secondPid = two.pid
    receipt.applicationName = one.application_name
    receipt.advisoryLocks = one.advisory_locks
    report('ready', receipt)

    const request = join(root, 'request')
    // oxlint-disable-next-line no-await-in-loop -- the parent selects an action after readiness
    while (!existsSync(request)) await sleep(20)
    const action = JSON.parse(readFileSync(request, 'utf8'))
    if (action === 'revoked') {
      let openError
      try {
        const extra = await postgres.openPool()
        await extra.end()
        openError = null
      } catch (error) {
        openError = { code: error.code, message: String(error) }
      }
      let poolError
      try {
        await first.query('SELECT 1')
        poolError = null
      } catch (error) {
        poolError = { code: error.code, message: String(error) }
      }
      report('checked', { openError, poolError })
    }
  } finally {
    await first.end().catch(() => {})
    await second.end().catch(() => {})
  }
}

export function apply(ctx) {
  void check(ctx).catch((error) => report('error', { message: String(error) }))
}
