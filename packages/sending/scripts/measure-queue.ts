import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { writeFileSync } from 'node:fs'
import { mkdir, readFile, readdir, stat } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

import type { LegendContext } from 'legendlore'
import type { Pool } from 'pg'

const partition = 'synthetic-workspace'
const jobId = 'ce19461c-67b5-4272-a705-a19cca3e4100'
const payload = 'continuity fixture memorandum\n' + 'fixed ASCII delivery data\n'.repeat(192)
const cut = 77

async function measure<T>(operation: () => T | Promise<T>) {
  const start = performance.now()
  const value = await operation()
  return { value, ms: Math.round((performance.now() - start) * 100) / 100 }
}

async function fileBytes(path: string): Promise<number> {
  let bytes = 0
  for (const entry of await readdir(path, { withFileTypes: true })) {
    const child = join(path, entry.name)
    // oxlint-disable-next-line no-await-in-loop -- Directory accounting walks sequentially to avoid parallel filesystem pressure.
    if (entry.isDirectory() && entry.name !== 'node_modules') bytes += await fileBytes(child)
    // oxlint-disable-next-line no-await-in-loop -- Each file size is summed in traversal order for one deterministic byte count.
    if (entry.isFile()) bytes += (await stat(child)).size
  }
  return bytes
}

async function packageBytes(entry: string, pkg: string): Promise<number> {
  let directory = dirname(entry)
  for (;;) {
    // oxlint-disable-next-line no-await-in-loop -- Each parent directory is checked only after its child lacks the named package manifest.
    const manifest = await readFile(join(directory, 'package.json'), 'utf8').catch(
      (err: NodeJS.ErrnoException) => {
        if (err.code !== 'ENOENT') throw err
        return undefined
      },
    )
    const descriptor: unknown = manifest === undefined ? undefined : JSON.parse(manifest)
    if (
      descriptor &&
      typeof descriptor === 'object' &&
      'name' in descriptor &&
      descriptor.name === pkg
    )
      return fileBytes(directory)
    const parent = dirname(directory)
    assert(parent !== directory, 'Cannot locate installed queue package')
    directory = parent
  }
}

async function installedQueueBytes() {
  const sending = createRequire(import.meta.url).resolve('sending')
  const require = createRequire(sending)
  const packages = ['pg-boss', '@electric-sql/pglite', 'pg', '@opentelemetry/api']
  const sizes = await Promise.all(
    packages.map(async (name) => [name, await packageBytes(require.resolve(name), name)] as const),
  )
  return { sendingBuiltLib: await fileBytes(dirname(sending)), ...Object.fromEntries(sizes) }
}

/** Only the explicit operator-provided loopback fixture URL may be forwarded. */
function isolatedUrl(raw: string | undefined) {
  if (!raw) return undefined
  const url = URL.parse(raw)
  assert(
    url &&
      ['postgres:', 'postgresql:'].includes(url.protocol) &&
      url.hostname === '127.0.0.1' &&
      !url.search &&
      !url.hash,
    'Expected a dedicated PostgreSQL database on 127.0.0.1',
  )
  return url.href
}

async function pgSizes(admin: Pool, schema: string) {
  // schema is from a generated deployment UUID, never a CLI argument in the launcher.
  const {
    rows: [row],
  } = await admin.query<{ rows: number; text: number; output: number; deadLetter: number }>(`
    SELECT count(*)::int AS rows,
      coalesce(sum(octet_length(data->>'text')), 0)::int AS text,
      coalesce(sum(octet_length(output::text)), 0)::int AS output,
      count(dead_letter)::int AS "deadLetter"
    FROM "${schema}".job
  `)
  assert(row)
  const {
    rows: [size],
  } = await admin.query<{ bytes: number }>(
    `
    SELECT coalesce(sum(pg_total_relation_size(c.oid)), 0)::float8 AS bytes
    FROM pg_class c JOIN pg_namespace n ON c.relnamespace = n.oid
    WHERE n.nspname = $1 AND c.relkind = 'r'
  `,
    [schema],
  )
  assert(size)
  return {
    liveRows: row.rows,
    liveTextBytes: row.text,
    liveOutputBytes: row.output,
    deadLetterRows: row.deadLetter,
    schemaRelationBytes: size.bytes,
  }
}

async function runLocal(root: string) {
  // Cold import is part of this arm; never import Sending in the no-queue worker.
  const rssBefore = process.memoryUsage.rss()
  const {
    value: { createMemoryService },
    ms: importMs,
  } = await measure(() => import('legendlore'))
  const signal = AbortSignal.timeout(5_000)
  const context: LegendContext = {
    space: 'project:synthetic',
    binding: 'fixture',
    nodeId: 'fixture',
    canWrite: true,
    signal,
    check: () => signal.throwIfAborted(),
    async verify() {
      signal.throwIfAborted()
    },
  }
  const { value: memory, ms: openMs } = await measure(() => createMemoryService(root))
  try {
    const coldRss = process.memoryUsage.rss()
    const { value: receipt, ms: retainMs } = await measure(() =>
      memory.execute(context, { action: 'retain', text: payload }),
    )
    assert(receipt.id, 'Local retain returned no receipt')
    const { value: recalled, ms: recallMs } = await measure(() =>
      memory.execute(context, { action: 'recall', query: 'memorandum' }),
    )
    const item = recalled.items?.find(({ id }) => id === receipt.id)
    assert(item?.text === payload, 'Local recall did not recover the fixture')
    const entries = await readdir(root)
    assert(
      !entries.some((name) => name === 'queue' || name === 'pglite' || name === 'sending.sqlite'),
      'Local created a queue backend',
    )
    return {
      importMs,
      openMs,
      retainMs,
      recallMs,
      rssBytes: { before: rssBefore, opened: coldRss, operating: process.memoryUsage.rss() },
      localStoreBytes: await fileBytes(root),
      lookupBytes: Buffer.byteLength(item.text),
      queueBackendCreated: false,
    }
  } finally {
    memory.close()
  }
}

async function runQueue(root: string, deployment: string, recover: boolean) {
  const rssBefore = process.memoryUsage.rss()
  const connectionString = isolatedUrl(process.env.SENDING_TEST_POSTGRES_URL)
  // Deliberately time the real built queue import separately from opening its backend.
  const {
    value: { openSending },
    ms: importMs,
  } = await measure(() => import('sending'))
  // PG is an explicit opt-in, not part of the embedded client path.
  const backend = connectionString
    ? {
        kind: 'postgres' as const,
        identity: 'continuity-measure',
        openPool: async () => {
          const { Pool } = await import('pg')
          return new Pool({
            connectionString,
            connectionTimeoutMillis: 2_000,
            query_timeout: 4_000,
          })
        },
      }
    : { kind: 'pglite' as const }
  const { value: queue, ms: openMs } = await measure(() =>
    openSending({ directory: join(root, 'queue'), deployment, backend }),
  )
  try {
    const openedRss = process.memoryUsage.rss()
    if (!recover) {
      const samples = []
      for (let i = 0; i < 3; i++) {
        const id = randomUUID()
        // oxlint-disable-next-line no-await-in-loop -- Samples are measured one at a time on the single queue for comparable timings.
        const admitted = await measure(() => queue.enqueue({ id, partition, text: payload }))
        assert(admitted.value)
        // oxlint-disable-next-line no-await-in-loop -- Inspect must follow the enqueue whose state it observes.
        const inspect = await measure(() => queue.inspect(partition, id))
        assert.equal(inspect.value, 'pending')
        // oxlint-disable-next-line no-await-in-loop -- Claim follows the inspected pending job for this sample.
        const claim = await measure(() => queue.take(partition))
        const lease = claim.value
        assert(lease?.job.text === payload && lease.job.id === id)
        // oxlint-disable-next-line no-await-in-loop -- Ack closes the lease claimed for this sample before the next sample enqueues.
        const ack = await measure(() => lease.ack())
        assert(ack.value)
        samples.push({
          enqueueMs: admitted.ms,
          inspectMs: inspect.ms,
          claimMs: claim.ms,
          ackMs: ack.ms,
        })
      }
      assert(await queue.enqueue({ id: jobId, partition, text: payload }))
      const held = await queue.take(partition)
      assert(held?.job.id === jobId && held.job.text === payload)
      assert.equal(await queue.inspect(partition, jobId), 'active')
      return {
        importMs,
        openMs,
        samples,
        rssBytes: { before: rssBefore, opened: openedRss, operating: process.memoryUsage.rss() },
        interruptedLeaseTextBytes: Buffer.byteLength(held.job.text),
      }
    }

    const expired = await measure(() => queue.inspect(partition, jobId))
    assert.equal(expired.value, 'expired')
    const requeueToAck = await measure(async () => {
      assert(
        await queue.recoverUnsent(partition, jobId),
        'Interrupted synthetic job was never sent',
      )
      const start = performance.now()
      let lease = await queue.take(partition)
      while (!lease && performance.now() - start < 2_500) {
        // oxlint-disable-next-line no-await-in-loop -- Retry polling waits between attempts for the queue recovery window.
        await delay(30)
        // oxlint-disable-next-line no-await-in-loop -- Each retry claim is issued after its delay has elapsed.
        lease = await queue.take(partition)
      }
      assert(
        lease?.job.text === payload && lease.job.id === jobId,
        'Recovered payload did not match',
      )
      assert(await lease.ack())
      return Buffer.byteLength(lease.job.text)
    })
    assert.equal(await queue.inspect(partition, jobId), undefined)
    // In both backends the real queue will refuse a switch if any job row remains.
    await queue.prepareSwitch(() => true)
    return {
      importMs,
      openMs,
      lookupMs: expired.ms,
      retryAndAckMs: requeueToAck.ms,
      recoveredTextBytes: requeueToAck.value,
      liveTextBytesAfterAck: 0,
      queueDrained: true,
    }
  } finally {
    if (recover) await queue.stop()
  }
}

async function worker(phase: string, root: string, deployment: string, receiptPath: string) {
  const value =
    phase === 'local' ? await runLocal(root) : await runQueue(root, deployment, phase === 'recover')
  writeFileSync(receiptPath, JSON.stringify(value), { mode: 0o600 })
  if (phase === 'interrupt') process.exit(cut)
}

async function launch(
  root: string,
  deployment: string,
  phase: 'local' | 'interrupt' | 'recover',
  connectionString?: string,
): Promise<unknown> {
  const home = join(root, 'home')
  await mkdir(home, { recursive: true, mode: 0o700 })
  const receiptPath = join(root, `${phase}.json`)
  const child = spawn(
    process.execPath,
    [fileURLToPath(import.meta.url), phase, root, deployment, receiptPath],
    {
      env: {
        PATH: process.env.PATH,
        HOME: home,
        DSH_HOME: home,
        TMPDIR: home,
        SENDING_TEST_POSTGRES_URL: connectionString,
      },
      stdio: 'ignore',
      timeout: 15_000,
      killSignal: 'SIGKILL',
    },
  )
  const code: unknown = (await once(child, 'close'))[0]
  assert.equal(code, phase === 'interrupt' ? cut : 0, `Queue worker failed: ${phase}`)
  return JSON.parse(await readFile(receiptPath, 'utf8')) as unknown
}

async function measureQueue(root: string, rawUrl?: string) {
  const connectionString = isolatedUrl(rawUrl)
  const local = join(root, 'local')
  await mkdir(local)
  const noQueue = await launch(local, 'unused', 'local')
  const installedPackageBytes = await installedQueueBytes()

  async function backend(kind: 'pglite' | 'postgres') {
    const directory = join(root, kind)
    await mkdir(directory)
    const deployment = `Measure-${randomUUID()}`
    const schema = `gq${deployment}`
    const url = kind === 'postgres' ? connectionString : undefined
    // This side channel reads only aggregate sizes from our disposable schema.
    const admin =
      url &&
      new (await import('pg')).Pool({
        connectionString: url,
        connectionTimeoutMillis: 2_000,
        query_timeout: 4_000,
      })
    try {
      const coldAndOperating = await launch(directory, deployment, 'interrupt', url)
      const pending = admin ? await pgSizes(admin, schema) : null
      const embeddedBefore =
        kind === 'pglite' ? await fileBytes(join(directory, 'queue', 'pglite')) : null
      if (pending)
        assert(
          pending.liveRows === 1 &&
            pending.liveTextBytes === Buffer.byteLength(payload) &&
            pending.liveOutputBytes === 0 &&
            pending.deadLetterRows === 0,
        )
      const recovery = await launch(directory, deployment, 'recover', url)
      const settled = admin ? await pgSizes(admin, schema) : null
      if (settled)
        assert(
          settled.liveRows === 0 && settled.liveTextBytes === 0 && settled.liveOutputBytes === 0,
        )
      return {
        coldAndOperating,
        recovery,
        storage: {
          pending,
          settled,
          embeddedBefore,
          embeddedAfter:
            kind === 'pglite' ? await fileBytes(join(directory, 'queue', 'pglite')) : null,
        },
      }
    } finally {
      if (admin) {
        try {
          await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`)
        } finally {
          await admin.end()
        }
      }
    }
  }

  return {
    payloadBytes: Buffer.byteLength(payload),
    installedPackageBytes,
    noQueue,
    pglite: await backend('pglite'),
    postgres: connectionString
      ? await backend('postgres')
      : { skipped: 'Set SENDING_TEST_POSTGRES_URL to a disposable loopback database.' },
  }
}

if (process.argv[2] === 'all') {
  console.log(
    JSON.stringify(await measureQueue(process.argv[3], process.env.SENDING_TEST_POSTGRES_URL)),
  )
} else {
  const [, , phase, root, deployment, receiptPath] = process.argv
  assert(
    (phase === 'local' || phase === 'interrupt' || phase === 'recover') &&
      root &&
      deployment &&
      receiptPath,
  )
  assert(/^Measure-[a-f0-9-]{36}$/u.test(deployment) || phase === 'local')
  await worker(phase, root, deployment, receiptPath)
}
