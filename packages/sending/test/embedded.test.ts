import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { PGlite } from '@electric-sql/pglite'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'

import { openSending } from '#sending/index'

import type { Sending } from '#sending/index'

let directory: string
const active: Sending[] = []
const deployment = 'Embedded-test'
const local = { kind: 'pglite' } as const
const partition = 'scope/\u96ea'

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'grimoire-sending-'))
})

afterEach(async () => {
  try {
    await Promise.all(active.splice(0).map((sending) => sending.stop()))
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

async function open(name = deployment) {
  const sending = await openSending({ directory, deployment: name, backend: local })
  active.push(sending)
  return sending
}

test('only stores delivery data, fences concurrent claims, and deletes settled data', async () => {
  const sending = await open()
  const first = { id: randomUUID(), partition, text: 'first synthetic message' }
  const second = { id: randomUUID(), partition, text: 'second synthetic message' }
  const other = { id: first.id, partition: 'other', text: 'other synthetic message' }
  const input = { ...first, binding: 'not delivery data' }
  expect(await sending.enqueue(input)).toBe(true)
  expect(await sending.enqueue({ ...input, text: 'must not overwrite' })).toBe(false)
  expect(await sending.enqueue(second)).toBe(true)
  expect(await sending.enqueue(other)).toBe(true)
  expect(await sending.inspect('not-authorized', first.id)).toBeUndefined()
  expect(await sending.cancel('not-authorized', first.id)).toBe(false)
  expect(await sending.take('not-authorized')).toBeUndefined()
  const withdrawing = { ...first, id: randomUUID(), partition: 'new-withdrawing-partition' }
  expect(
    await Promise.all([
      sending.enqueue(withdrawing),
      sending.cancel(withdrawing.partition, withdrawing.id),
    ]),
  ).toEqual([true, true])
  expect(await sending.inspect(withdrawing.partition, withdrawing.id)).toBeUndefined()
  await sending.stop()

  const disk = await PGlite.create({ dataDir: join(directory, 'pglite') })
  try {
    const { rows } = await disk.query(`SELECT data, output, dead_letter FROM "gqEmbedded-test".job`)
    expect(rows).toEqual(
      expect.arrayContaining(
        [first, second, other].map((data) => ({ data, output: null, dead_letter: null })),
      ),
    )
    expect(rows).toHaveLength(3)
  } finally {
    await disk.close()
  }

  const reopened = await open()
  const held = (await Promise.all([reopened.take(partition), reopened.take(partition)])).filter(
    (lease) => lease !== undefined,
  )
  expect(held.map((lease) => lease.job)).toEqual([first])
  const [lease] = held
  if (!lease) throw new Error('Missing active lease')
  expect(await reopened.inspect(partition, first.id)).toBe('active')
  expect(await reopened.cancel(partition, first.id)).toBe(false)
  expect(await reopened.recoverUnsent(partition, first.id)).toBe(false)
  expect(await reopened.take('other')).toMatchObject({ job: other })
  expect(await lease.ack()).toBe(true)
  expect(await lease.ack()).toBe(false)
  expect(await reopened.cancel(partition, second.id)).toBe(true)
  expect(await reopened.take(partition)).toBeUndefined()
  await reopened.stop()

  const purged = await PGlite.create({ dataDir: join(directory, 'pglite') })
  try {
    expect((await purged.query(`SELECT data FROM "gqEmbedded-test".job`)).rows).toEqual([
      { data: other },
    ])
  } finally {
    await purged.close()
  }
}, 15_000)

test('only explicit unsent releases retry, and a spent job leaves no payload', async () => {
  const sending = await open()
  const job = { id: randomUUID(), partition, text: 'retryable synthetic message' }
  await sending.enqueue(job)
  for (const expected of ['released', 'released', 'exhausted']) {
    // oxlint-disable-next-line no-await-in-loop -- Each attempt observes the retry state left by the previous releaseUnsent.
    let lease = await sending.take(partition)
    if (!lease) {
      // oxlint-disable-next-line no-await-in-loop -- The next retry becomes available only after the previous release delay elapses.
      lease = await vi.waitFor(
        async () => {
          const next = await sending.take(partition)
          if (!next) throw new Error('Retry not available yet')
          return next
        },
        { timeout: 2_500, interval: 40 },
      )
    }
    expect(lease.job).toEqual(job)
    // oxlint-disable-next-line no-await-in-loop -- The release outcome follows the attempt claimed above.
    expect(await lease.releaseUnsent()).toBe(expected)
    // oxlint-disable-next-line no-await-in-loop -- Ack observes the lease after this release attempt.
    expect(await lease.ack()).toBe(false)
    // oxlint-disable-next-line no-await-in-loop -- The final release reports the lease spent by the preceding release and failed ack.
    expect(await lease.releaseUnsent()).toBe('lost')
  }
  expect(await sending.inspect(partition, job.id)).toBeUndefined()
  await sending.stop()
  const disk = await PGlite.create({ dataDir: join(directory, 'pglite') })
  try {
    expect((await disk.query(`SELECT data, output FROM "gqEmbedded-test".job`)).rows).toEqual([])
  } finally {
    await disk.close()
  }
}, 12_000)

test('stop aborts lease ownership and restart purges elapsed queued and orphaned bodies', async () => {
  const sending = await open()
  const job = { id: randomUUID(), partition, text: 'stale active synthetic message' }
  const waiting = { id: randomUUID(), partition, text: 'stale queued synthetic message' }
  await sending.enqueue(job)
  const lease = await sending.take(partition)
  if (!lease) throw new Error('Missing active lease')
  await sending.enqueue(waiting)
  let reentrant: Promise<void> | undefined
  lease.signal.addEventListener('abort', () => {
    reentrant = sending.stop()
  })
  const cleanup = sending.stop()
  expect(lease.signal.aborted).toBe(true)
  expect(reentrant).toBe(cleanup)
  await expect(sending.enqueue({ ...job, id: randomUUID() })).rejects.toMatchObject({
    code: 'stopped',
  })
  expect(await lease.ack()).toBe(false)
  expect(await lease.releaseUnsent()).toBe('lost')
  await cleanup

  const disk = await PGlite.create({ dataDir: join(directory, 'pglite') })
  try {
    await disk.exec(`
      UPDATE "gqEmbedded-test".job SET started_on = now() - interval '1 hour'
      WHERE state = 'active';
      UPDATE "gqEmbedded-test".job SET keep_until = now() - interval '1 second'
      WHERE state = 'created';
    `)
  } finally {
    await disk.close()
  }
  const reopened = await open()
  expect(await reopened.take(partition)).toBeUndefined()
  expect(await reopened.inspect(partition, job.id)).toBeUndefined()
  expect(await reopened.inspect(partition, waiting.id)).toBeUndefined()
  expect(await reopened.recoverUnsent(partition, job.id)).toBe(false)
  await reopened.prepareSwitch(() => true)
}, 12_000)

test('a cold deployment switch requires both a drained queue and reconciled business state', async () => {
  const sending = await open()
  const job = { id: randomUUID(), partition, text: 'pending synthetic message' }
  await sending.enqueue(job)
  await expect(sending.prepareSwitch(() => true)).rejects.toMatchObject({ code: 'switch_blocked' })
  const entered = Promise.withResolvers<void>()
  const proof = Promise.withResolvers<boolean>()
  const interrupted = sending.prepareSwitch(() => {
    entered.resolve()
    return proof.promise
  })
  await entered.promise
  await sending.stop()
  proof.resolve(true)
  await expect(interrupted).rejects.toMatchObject({ code: 'stopped' })
  await expect(open('embedded-test')).rejects.toMatchObject({ code: 'switch_blocked' })
  const reopened = await open()
  expect(await reopened.inspect(partition, job.id)).toBe('pending')
  expect(await reopened.cancel(partition, job.id)).toBe(true)
  await expect(reopened.prepareSwitch(() => false)).rejects.toMatchObject({
    code: 'switch_blocked',
  })
  await reopened.prepareSwitch(() => true)
  await expect(reopened.take(partition)).rejects.toMatchObject({ code: 'stopped' })
  const switched = await open('embedded-test')
  expect(await switched.inspect(partition, job.id)).toBeUndefined()
}, 15_000)
