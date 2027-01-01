import { deepStrictEqual, equal, ok } from 'node:assert/strict'
import { appendFileSync } from 'node:fs'

import { SessionId, SessionSeq, buildSessionHeader } from '@deepseek-ai/dsh-session'
import { Redis } from 'ioredis'

import type { Context } from '@deepseek-ai/cordis'
import type { SessionEvent } from '@deepseek-ai/dsh-session'

export const name = 'scribe-measure-probe'
const backend = process.env.SCRIBE_MEASURE_BACKEND
export const inject =
  backend === 'jsonl' ? ['sessionPersistence'] : ['sessionPersistence', 'scribeReady']

const workloads = [
  { size: 'short', count: 16, clock: 1_000 },
  { size: 'long', count: 2_048, clock: 10_000 },
] as const
const batchSize = 128

type Workload = (typeof workloads)[number]
type Persistence = Context['sessionPersistence']
type Report = (phase: string, fields: object) => void

export function cacheControl(url: string): Redis {
  const redis = new Redis(url, {
    lazyConnect: true,
    retryStrategy: null,
    connectTimeout: 1_000,
    commandTimeout: 1_000,
  })
  redis.on('error', () => {}) // Callers report failures without connection details.
  return redis
}

async function disconnectCache(deployment: string, url: string): Promise<void> {
  const redis = cacheControl(url)
  try {
    await redis.connect()
    const clients: unknown = await redis.call('CLIENT', 'LIST')
    ok(typeof clients === 'string')
    const target = clients
      .split('\n')
      .filter((line) => line.split(' ').includes(`name=dsh-scribe:${deployment}`))
    equal(target.length, 1)
    const clientId = /^id=(\d+) /u.exec(target[0] ?? '')?.[1]
    ok(clientId)
    equal(await redis.call('CLIENT', 'KILL', 'ID', clientId), 1)
  } finally {
    redis.disconnect()
  }
}

function memory() {
  const { rss, heapUsed } = process.memoryUsage()
  return { rssBytes: rss, heapUsedBytes: heapUsed, peakRssKiB: process.resourceUsage().maxRSS }
}

function event({ clock }: Workload, index: number): SessionEvent {
  const envelope = { seq: SessionSeq(index), time: clock + index }
  const turn = (index >> 1) + 1
  return index % 2 === 0
    ? { ...envelope, type: 'turn/start', data: { turn } }
    : { ...envelope, type: 'turn/end', data: { turn, reason: { kind: 'completed' } } }
}

function header({ size, clock }: Workload) {
  // Stock JSONL materializes the root depth on restore; supply it on every arm.
  return buildSessionHeader(SessionId(`measure-${size}`), { createdAt: clock, delegationDepth: 0 })
}

async function write(persistence: Persistence, workload: Workload, report: Report) {
  const { size, count } = workload
  const batches: SessionEvent[][] = []
  for (let first = 0; first < count; first += batchSize) {
    batches.push(
      Array.from({ length: Math.min(batchSize, count - first) }, (_, i) =>
        event(workload, first + i),
      ),
    )
  }
  const started = performance.now()
  const handle = await persistence.create(header(workload))
  const created = performance.now()
  // oxlint-disable-next-line no-await-in-loop -- Batches must append in order to measure the real serial write path.
  for (const batch of batches) await handle.append(batch)
  const appended = performance.now()
  await handle.flush()
  const durable = performance.now()
  // The writer process exits after the barriers, without close() being able to repair them.
  report('write', {
    size,
    events: count,
    createMs: created - started,
    appendMs: appended - created,
    barrierMs: durable - appended,
    throughBarrierMs: durable - started,
    memory: memory(),
  })
}

async function read(ctx: Context, workload: Workload, state: string, report: Report) {
  const { size, count } = workload
  const expected = header(workload)
  const cache = backend === 'pg-valkey' ? ctx.scribeReady : undefined
  const before = cache?.cacheStats()
  const started = performance.now()
  await using handle = await ctx.sessionPersistence.open(expected.id, 'read')
  const opened = performance.now()
  const { events } = await handle.read()
  const complete = performance.now()
  const after = cache?.cacheStats()
  const rss = memory()

  deepStrictEqual(handle.header, expected)
  equal(events.length, count)
  for (const [index, value] of events.entries()) deepStrictEqual(value, event(workload, index))
  if (state === 'cold' || state === 'warm' || state === 'disconnected') {
    ok(before && after)
    equal(after.rejected, before.rejected)
    if (state === 'warm') {
      ok(after.hits > before.hits)
      equal(after.postgresChunks, before.postgresChunks)
    } else {
      equal(after.hits, before.hits)
      ok(after.postgresChunks > before.postgresChunks)
      if (state === 'cold') ok(after.misses > before.misses)
      else ok(after.unavailable > before.unavailable)
    }
  }
  report('read', {
    size,
    state,
    events: events.length,
    firstSeq: events[0]?.seq,
    lastSeq: events.at(-1)?.seq,
    openMs: opened - started,
    readMs: complete - opened,
    openAndReadMs: complete - started,
    memory: rss,
    ...(before === undefined ? {} : { cache: { before, after } }),
  })
}

async function checkBounds(persistence: Persistence, workload: Workload): Promise<void> {
  const { count } = workload
  const { id } = header(workload)
  const snapshot = await persistence.stat(id)
  ok(snapshot)
  deepStrictEqual(snapshot.header, header(workload))
  // Stock JSONL reports file size instead of counting events in a metadata query.
  if (backend === 'jsonl') ok(snapshot.sizeBytes && snapshot.sizeBytes > 0)
  if (backend !== 'jsonl' || snapshot.eventCount !== undefined) equal(snapshot.eventCount, count)
  await using handle = await persistence.open(id, 'read')
  deepStrictEqual((await handle.read(count - 2, 4)).events, [
    event(workload, count - 2),
    event(workload, count - 1),
  ])
  equal((await handle.read(count, 1)).events.length, 0)
}

export function apply(ctx: Context): void {
  const output = process.env.SCRIBE_MEASURE_OUTPUT
  const mode = process.env.SCRIBE_MEASURE_MODE
  if (output === undefined) throw new Error('Missing Scribe measurement receipt path')
  const report: Report = (phase, fields) => {
    appendFileSync(output, `${JSON.stringify({ phase, ...fields })}\n`)
  }
  let step = 'startup'
  const run = async () => {
    report('ready', {
      processReadyMs: performance.now(),
      runtime: process.version,
      platform: process.platform,
      arch: process.arch,
      memory: memory(),
    })
    if (mode === 'write') {
      for (const workload of workloads) {
        step = `write-${workload.size}`
        // oxlint-disable-next-line no-await-in-loop -- Each workload is timed separately in a single process.
        await write(ctx.sessionPersistence, workload, report)
      }
      return
    }
    equal(mode, 'read')
    if (backend === 'pg-valkey') {
      for (const state of ['cold', 'warm', 'disconnected']) {
        if (state === 'disconnected') {
          step = 'cache-disconnect'
          const { SCRIBE_MEASURE_DEPLOYMENT: deployment, SCRIBE_REDIS_URL: url } = process.env
          ok(deployment && url)
          // oxlint-disable-next-line no-await-in-loop -- The cache connection must close before disconnected-state reads start.
          await disconnectCache(deployment, url)
        }
        for (const workload of workloads) {
          step = `read-${state}-${workload.size}`
          // oxlint-disable-next-line no-await-in-loop -- Each workload read completes before the next report in this cache state.
          await read(ctx, workload, state, report)
        }
      }
    } else {
      for (const workload of workloads) {
        step = `read-first-${workload.size}`
        // oxlint-disable-next-line no-await-in-loop -- The first read populates the cache before the repeat read of the same workload.
        await read(ctx, workload, 'first', report)
        step = `read-repeat-${workload.size}`
        // oxlint-disable-next-line no-await-in-loop -- The repeat read follows the first read for the same workload.
        await read(ctx, workload, 'repeat', report)
      }
    }
    for (const workload of workloads) {
      step = `bounds-${workload.size}`
      // oxlint-disable-next-line no-await-in-loop -- Bounds checks run serially after the timed read phases.
      await checkBounds(ctx.sessionPersistence, workload)
    }
  }
  void run().then(
    () => {
      report('complete', {})
      process.exit(0)
    },
    (error: unknown) => {
      // Identify the failing contract without exporting service errors or addresses.
      const frame =
        error instanceof Error ? /measure\.mjs:(\d+:\d+)/u.exec(error.stack ?? '') : null
      report('failure', {
        step,
        kind: error instanceof Error ? error.name : 'unknown',
        at: frame?.[1],
      })
      process.exit(1)
    },
  )
}
