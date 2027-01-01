import { join } from 'node:path'

import { createMemoryService } from 'legendlore'
import { Pool } from 'pg'
import { openSending } from 'sending'

import type { LegendContext, MemoryDelivery } from 'legendlore'

export const identity: LegendContext = {
  space: 'project:synthetic',
  binding: 'mount-a',
  nodeId: 'origin-a',
  signal: AbortSignal.timeout(120000),
  canWrite: true,
  check() {
    this.signal.throwIfAborted()
  },
  async verify() {
    this.check()
  },
}

export function settings(url: string, writer = 'client-a') {
  return {
    provider: 'hindsight',
    options: {
      url,
      bank: 'continuity',
      timeoutMs: 4000,
      namespace: 'acceptance',
      writer,
      sourceKey: 'fixture-ownership-key',
    },
  }
}

export function open(root: string, deployment: string, connectionString?: string) {
  if (connectionString) {
    const url = new URL(connectionString)
    if (
      !['postgresql:', 'postgres:'].includes(url.protocol) ||
      url.hostname !== '127.0.0.1' ||
      url.search
    )
      throw new Error('Use a disposable PostgreSQL database on 127.0.0.1')
  }
  return openSending({
    directory: join(root, 'queue'),
    deployment,
    backend: connectionString
      ? {
          kind: 'postgres',
          identity: 'acceptance',
          openPool: () =>
            new Pool({ connectionString, connectionTimeoutMillis: 2000, query_timeout: 4000 }),
        }
      : { kind: 'pglite' },
  })
}

/** Both callers observe the abandoned attempt before either can recover it. */
export function concurrentRecovery(queue: MemoryDelivery): MemoryDelivery {
  const gate = Promise.withResolvers<void>()
  let expired = 0
  return {
    enqueue: (job) => queue.enqueue(job),
    take: (key) => queue.take(key),
    cancel: (key, id) => queue.cancel(key, id),
    recoverUnsent: (key, id) => queue.recoverUnsent(key, id),
    async inspect(key, id) {
      const state = await queue.inspect(key, id)
      if (state === 'expired') {
        if (++expired === 2) gate.resolve()
        await gate.promise
      }
      return state
    },
  }
}

/** Introduce an interruption at a real queue boundary without simulating a queue. */
export function interrupt(
  queue: MemoryDelivery,
  at: 'admission' | 'claim' | 'ack' | 'lost' | 'offline' | 'cancel',
  onPoint: () => never | Promise<never>,
): MemoryDelivery {
  return {
    async enqueue(job) {
      if (at === 'offline') return onPoint()
      const accepted = await queue.enqueue(job)
      if (at === 'admission' || at === 'lost') return onPoint()
      return accepted
    },
    inspect: (key, id) => queue.inspect(key, id),
    cancel: async (key, id) => (at === 'cancel' ? onPoint() : queue.cancel(key, id)),
    recoverUnsent: (key, id) => queue.recoverUnsent(key, id),
    async take(key) {
      const lease = await queue.take(key)
      if (lease && at === 'claim') return onPoint()
      if (!lease || at !== 'ack') return lease
      return {
        job: lease.job,
        signal: lease.signal,
        ack: () => onPoint(),
        releaseUnsent: (mode) => lease.releaseUnsent(mode),
      }
    },
  }
}

if (import.meta.main) {
  const [, , dir, deployment, endpoint, stage] = process.argv
  if (
    !dir ||
    !deployment ||
    !endpoint ||
    (stage !== 'admission' && stage !== 'claim' && stage !== 'ack')
  )
    throw new Error('Expected a crash stage')
  if (new URL(endpoint).hostname !== '127.0.0.1')
    throw new Error('Only disposable loopback service allowed')
  const queue = await open(dir, deployment, process.env.SENDING_TEST_POSTGRES_URL)
  const service = createMemoryService(
    dir,
    settings(endpoint),
    interrupt(queue, stage, () => process.exit(77)),
  )
  await service.execute(identity, { action: 'retain', text: 'private delivery ' + stage })
  throw new Error('Did not reach requested interruption point')
}
