import { fork } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { expect, test, vi } from 'vitest'

import { openSending } from '#sending/index'

import type { Sending, SendingJob } from '#sending/index'

function runWorker(
  directory: string,
  jobs: readonly SendingJob[],
  abandon: string[],
  hold: boolean,
) {
  const child = fork(new URL('./fixtures/process-worker.mjs', import.meta.url), [directory], {
    cwd: directory,
    env: process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot } : {},
    execArgv: [],
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  })
  const exited = once(child, 'exit')
  const receipt = Promise.race([
    once(child, 'message', { signal: AbortSignal.timeout(7_000) }).then(([value]) => value),
    exited.then(([code, signal]) => {
      throw new Error(`Queue worker exited without a receipt: ${code ?? signal}`)
    }),
  ])
  child.send({ jobs, abandon, hold })
  return { child, receipt, exited }
}

function job(partition: string): SendingJob {
  return { id: randomUUID(), partition, text: partition }
}

test('a killed owner cannot leak the lock or replay abandoned delivery attempts', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'grimoire-sending-process-'))
  const pending = job('pending synthetic')
  const unknown = job('claimed synthetic')
  const unsent = job('not started synthetic')
  const children: ReturnType<typeof runWorker>[] = []
  let sending: Sending | undefined
  try {
    const owner = runWorker(
      directory,
      [pending, unknown, unsent],
      [unknown.partition, unsent.partition],
      true,
    )
    children.push(owner)
    expect(await owner.receipt).toEqual({ kind: 'opened' })
    const contender = runWorker(directory, [], [], false)
    children.push(contender)
    expect(await contender.receipt).toEqual({ kind: 'refused', code: 'in_use' })
    expect(await contender.exited).toEqual([0, null])

    owner.child.kill('SIGKILL')
    await owner.exited
    const recovered = await openSending({
      directory,
      deployment: 'restart',
      backend: { kind: 'pglite' },
    })
    sending = recovered
    expect(await recovered.inspect(unknown.partition, unknown.id)).toBe('expired')
    expect(await recovered.take(unknown.partition)).toBeUndefined()
    expect(await recovered.cancel(unknown.partition, unknown.id)).toBe(true)
    expect(await recovered.inspect(unsent.partition, unsent.id)).toBe('expired')
    expect(await recovered.recoverUnsent(unsent.partition, unsent.id)).toBe(true)
    expect(await recovered.recoverUnsent(unsent.partition, unsent.id)).toBe(false)

    const waiting = await recovered.take(pending.partition)
    expect(waiting?.job).toEqual(pending)
    expect(await waiting?.ack()).toBe(true)
    const retry = await vi.waitFor(
      async () => {
        const lease = await recovered.take(unsent.partition)
        if (!lease) throw new Error('Recovered retry not available yet')
        return lease
      },
      { timeout: 2_500, interval: 40 },
    )
    expect(retry.job).toEqual(unsent)
    expect(await retry.ack()).toBe(true)
    await recovered.stop()

    const next = runWorker(directory, [], [], false)
    children.push(next)
    expect(await next.receipt).toEqual({ kind: 'opened' })
    expect(await next.exited).toEqual([0, null])
  } finally {
    try {
      for (const { child } of children) {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
      }
      await Promise.allSettled(children.map(({ exited }) => exited))
      await sending?.stop()
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  }
}, 15_000)
