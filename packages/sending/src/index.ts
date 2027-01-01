import { resolve } from 'node:path'

import { PgBoss } from 'pg-boss'

import { checkId, checkIdentity, deploymentSchema, queueName } from '#sending/address'
import { openDatabase } from '#sending/backend'
import { SendingError, safeError } from '#sending/contract'
import { lockDirectory } from '#sending/marker'
import { RETRY_LIMIT, queueOptions, retention } from '#sending/retention'

import type { JobWithMetadata } from 'pg-boss'

import type { DatabaseOwner } from '#sending/backend'
import type {
  Sending,
  SendingJob,
  SendingLease,
  SendingOptions,
  SendingRelease,
} from '#sending/contract'
import type { BackendMarker } from '#sending/marker'
import type { QueueRows } from '#sending/retention'

export { SendingError } from '#sending/contract'
export type {
  Sending,
  SendingBackend,
  SendingJob,
  SendingLease,
  SendingOptions,
  SendingRelease,
  SendingState,
} from '#sending/contract'

/** Open exactly the selected backend. No credential or raw database error crosses this boundary. */
export async function openSending(options: SendingOptions): Promise<Sending> {
  const { backend, deployment } = options
  const schema = deploymentSchema(deployment)
  if (backend.kind === 'postgres') checkIdentity(backend.identity)
  if (!options.directory) throw new SendingError('invalid')
  const directory = resolve(options.directory)
  const target = JSON.stringify([
    deployment,
    backend.kind,
    backend.kind === 'postgres' ? backend.identity : null,
  ])
  let marker: BackendMarker | undefined
  let owner: DatabaseOwner | undefined
  let boss: PgBoss | undefined
  try {
    marker = lockDirectory(directory, target)
    // Pin before creating or touching the backend so an interrupted open can only
    // resume against that same target, never strand an unmarked data directory.
    marker.bind()
    owner = await openDatabase(directory, deployment, backend)
    const fault = new AbortController()
    boss = new PgBoss({
      db: owner.db,
      schema,
      backend: backend.kind,
      allowSchemaCaseVariant: true,
      schedule: false,
      registerInstance: false,
      persistWarnings: false,
      persistQueueStats: false,
      reindex: false,
      monitorVacuum: false,
      superviseIntervalSeconds: 30,
      monitorIntervalSeconds: 30,
      maintenanceIntervalSeconds: 30,
    })
    boss.on('error', () => fault.abort(new SendingError('unavailable')))
    await boss.start()
    const rows = retention(owner.db, schema)
    await rows.recoverOwner()
    const signal = AbortSignal.any([owner.signal, fault.signal])
    signal.throwIfAborted()
    return new DeliveryQueue(boss, owner, marker, rows, signal)
  } catch (error) {
    await closeStorage(boss, owner, marker).catch(() => {})
    throw safeError(error)
  }
}

async function closeStorage(boss?: PgBoss, owner?: DatabaseOwner, marker?: BackendMarker) {
  try {
    await boss?.stop({ close: false, graceful: false })
  } finally {
    // Release the directory only after the owner closed its embedded database/session.
    await owner?.close()
    marker?.close()
  }
}

class DeliveryQueue implements Sending {
  // Serialize whole queue operations, not just statements: absence after an
  // enqueue already admitted here must account for its send, not just its DDL.
  #tail: Promise<unknown> = Promise.resolve()
  readonly #end = new AbortController()
  readonly #boss: PgBoss
  readonly #owner: DatabaseOwner
  readonly #marker: BackendMarker
  readonly #rows: QueueRows
  readonly #signal: AbortSignal
  #checking = false
  #closing?: Promise<void>

  constructor(
    boss: PgBoss,
    owner: DatabaseOwner,
    marker: BackendMarker,
    rows: QueueRows,
    signal: AbortSignal,
  ) {
    this.#boss = boss
    this.#owner = owner
    this.#marker = marker
    this.#rows = rows
    this.#signal = AbortSignal.any([this.#end.signal, signal])
    signal.addEventListener('abort', () => void this.stop().catch(() => {}), {
      once: true,
      signal: this.#end.signal,
    })
  }

  async enqueue({ id, partition, text }: SendingJob): Promise<boolean> {
    checkId(id)
    const name = queueName(partition)
    if (typeof text !== 'string' || !text.isWellFormed() || text.includes('\0')) {
      throw new SendingError('invalid')
    }
    return this.#run(async () => {
      if (!(await this.#rows.hasQueue(name))) await this.#boss.createQueue(name, queueOptions)
      return (await this.#boss.send(name, { id, partition, text }, { id })) !== null
    })
  }

  async take(partition: string): Promise<SendingLease | undefined> {
    const name = queueName(partition)
    return this.#run(async () => {
      if (!(await this.#rows.hasQueue(name))) return undefined
      const before = performance.now()
      const [job] = await this.#boss.fetch<unknown>(name, { includeMetadata: true })
      if (!job) return undefined
      const duration = Math.min(
        job.expireInSeconds * 1000,
        job.keepUntil.getTime() - job.startedOn.getTime(),
      )
      if (duration <= 0) {
        await this.#boss.deleteJob(name, job)
        return undefined
      }
      const remaining = Math.floor(duration - (performance.now() - before))
      if (remaining <= 0) return undefined
      return this.#lease(job, partition, remaining)
    })
  }

  async inspect(partition: string, id: string) {
    checkId(id)
    const name = queueName(partition)
    return this.#run(() => this.#rows.inspect(name, id))
  }

  async cancel(partition: string, id: string): Promise<boolean> {
    checkId(id)
    const name = queueName(partition)
    return this.#run(() => this.#rows.cancel(name, id))
  }

  async recoverUnsent(partition: string, id: string): Promise<boolean> {
    checkId(id)
    const name = queueName(partition)
    return this.#run(() => this.#rows.retry(name, id))
  }

  async prepareSwitch(checkBusinessDrained: () => boolean | Promise<boolean>): Promise<void> {
    this.#admitting()
    this.#checking = true
    try {
      await this.#tail
      this.#signal.throwIfAborted()
      if (!(await checkBusinessDrained())) throw new SendingError('switch_blocked')
      this.#signal.throwIfAborted()
      if (!(await this.#track(() => this.#rows.empty()))) throw new SendingError('switch_blocked')
      this.#signal.throwIfAborted()
      this.#marker.allowSwitch()
      await this.stop()
    } catch (error) {
      throw safeError(error)
    } finally {
      this.#checking = false
    }
  }

  stop(): Promise<void> {
    if (!this.#closing) {
      this.#closing = Promise.resolve().then(async () => {
        await this.#tail
        try {
          await closeStorage(this.#boss, this.#owner, this.#marker)
        } catch (error) {
          throw safeError(error)
        }
      })
      this.#end.abort(new SendingError('stopped'))
    }
    return this.#closing
  }

  #lease({ id, data, name, retryCount }: JobWithMetadata<unknown>, partition: string, ms: number) {
    if (
      typeof data !== 'object' ||
      data === null ||
      !('id' in data) ||
      data.id !== id ||
      !('partition' in data) ||
      data.partition !== partition ||
      !('text' in data) ||
      typeof data.text !== 'string'
    ) {
      throw new SendingError('unavailable')
    }
    const job = { id, partition, text: data.text }
    const deadline = AbortSignal.timeout(ms)
    const signal = AbortSignal.any([this.#signal, deadline])
    const attempt = { id, retryCount }
    let settled = false
    return {
      job,
      signal,
      ack: async () => {
        if (settled || signal.aborted) return false
        this.#admitting()
        settled = true
        return this.#track(async () => {
          if (signal.aborted) return false
          return (await this.#boss.deleteJob(name, attempt)).affected === 1
        })
      },
      releaseUnsent: async (mode?: 'defer'): Promise<SendingRelease> => {
        if (settled || signal.aborted) return 'lost'
        this.#admitting()
        settled = true
        return this.#track(async () => {
          if (signal.aborted) return 'lost'
          if (mode === 'defer' || retryCount < RETRY_LIMIT) {
            return (await this.#rows.retry(name, id, retryCount, mode)) ? 'released' : 'lost'
          }
          return (await this.#boss.deleteJob(name, attempt)).affected === 1 ? 'exhausted' : 'lost'
        })
      },
    }
  }

  #admitting() {
    this.#signal.throwIfAborted()
    if (this.#checking) throw new SendingError('stopped')
  }

  async #run<T>(operation: () => Promise<T>): Promise<T> {
    this.#admitting()
    return this.#track(operation)
  }

  async #track<T>(operation: () => Promise<T>): Promise<T> {
    const pending = this.#tail.then(async () => {
      this.#signal.throwIfAborted()
      const result = await operation()
      this.#signal.throwIfAborted()
      return result
    })
    this.#tail = pending.catch(() => {})
    try {
      return await pending
    } catch (error) {
      throw safeError(error)
    }
  }
}
