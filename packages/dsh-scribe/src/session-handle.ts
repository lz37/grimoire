import {
  SessionHandleClosedError,
  SessionOwnershipLostError,
  SessionPersistenceNotFoundError,
  SessionReadOnlyError,
  materializeAppendBatch,
} from '@deepseek-ai/dsh-session-persistence'

import { ScribeUnknownCommitError, ScribeWriterLostError } from '#scribe/database'
import { SerialQueue } from '#scribe/queue'
import { EVENTS_PER_CHUNK } from '#scribe/schema'

import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type {
  SessionAccess,
  SessionHandle,
  SessionHandleAppendOptions,
  SessionHandleFlushOptions,
  SessionHandleReadOptions,
  SessionHandleReadResult,
} from '@deepseek-ai/dsh-session-persistence'

import type { ScribeSessionLog, StoredSession } from '#scribe/session-log'

const LIVE_BATCH_DELAY_MS = 25

export interface SessionBinding {
  readonly stored: StoredSession
  phase: 'pending' | 'durable' | 'discarded'
}

export class ScribeSessionHandle implements SessionHandle {
  private readonly queue = new SerialQueue()
  private live: SessionEvent[] = []
  private retry?: { events: SessionEvent[]; error: Error }
  private timer?: NodeJS.Timeout
  private background = false
  private failed?: Error
  private closing?: Promise<void>

  constructor(
    private readonly log: ScribeSessionLog,
    private readonly binding: SessionBinding,
    readonly access: SessionAccess,
    private readonly release: () => void,
    private readonly reportFailure: (error: unknown) => void,
    private readonly committed: () => void,
    private primed?: readonly SessionEvent[],
  ) {}

  get id() {
    return this.binding.stored.header.id
  }
  get header() {
    return this.binding.stored.header
  }
  get inheritedEventCount() {
    return this.binding.stored.inheritedEventCount
  }

  private checkFailure(): void {
    if (this.failed !== undefined) throw this.failed
  }

  private check(operation: string): void {
    if (this.closing !== undefined) throw new SessionHandleClosedError(this.id, operation)
    this.checkFailure()
  }

  private assertWrite(operation: string): void {
    this.check(operation)
    if (this.access !== 'write') throw new SessionReadOnlyError(this.id, operation)
  }

  async read(
    offset = 0,
    length = Number.MAX_SAFE_INTEGER,
    options?: SessionHandleReadOptions,
  ): Promise<SessionHandleReadResult> {
    this.check('read')
    if (
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      !Number.isSafeInteger(length) ||
      length < 0
    ) {
      throw new RangeError('read offset and length must be non-negative safe integers')
    }
    return this.queue.run(async () => {
      options?.signal?.throwIfAborted()
      this.checkFailure()
      if (this.binding.phase === 'discarded') throw new SessionPersistenceNotFoundError(this.id)
      let events: readonly SessionEvent[]
      if (this.binding.phase === 'pending') {
        await this.log.barrier(options?.signal)
        events = []
      } else if (this.primed !== undefined) {
        const primed = this.primed
        this.primed = undefined
        await this.log.barrier(options?.signal)
        events =
          offset === 0 && length >= primed.length ? primed : primed.slice(offset, offset + length)
      } else {
        events = await this.log.read(
          this.binding.stored,
          offset,
          length,
          this.access === 'read',
          options?.signal,
        )
      }
      options?.signal?.throwIfAborted()
      return { eventState: 'shared-frozen', events }
    })
  }

  /** SessionStore emits validated immutable events synchronously, in seq order. */
  receive(event: SessionEvent): void {
    if (this.failed !== undefined) return
    this.primed = undefined
    this.live.push(event)
    this.scheduleLive()
  }

  private scheduleLive(): void {
    if (
      this.live.length === 0 ||
      this.background ||
      this.retry !== undefined ||
      this.closing !== undefined ||
      this.failed !== undefined
    ) {
      return
    }
    if (this.live.length >= EVENTS_PER_CHUNK) this.queueLive()
    else this.timer ??= setTimeout(() => this.queueLive(), LIVE_BATCH_DELAY_MS).unref()
  }

  private stopLiveTimer(): void {
    clearTimeout(this.timer)
    this.timer = undefined
  }

  private takeLive(): SessionEvent[] | undefined {
    this.stopLiveTimer()
    if (this.live.length === 0) return undefined
    const batch = this.live
    this.live = []
    return batch
  }

  private queueLive(): void {
    const batch = this.takeLive()
    if (batch === undefined) return
    this.background = true
    void this.queue.run(async () => {
      try {
        await this.persistLive(batch, false)
      } catch (error) {
        this.reportFailure(error)
      } finally {
        this.background = false
        this.scheduleLive()
      }
    })
  }

  private async persistLive(batch: SessionEvent[] | undefined, retry: boolean): Promise<void> {
    this.checkFailure()
    const retained = this.retry
    if (retained !== undefined) {
      if (batch !== undefined) {
        for (const event of batch) retained.events.push(event)
      }
      if (!retry) throw retained.error
      batch = retained.events
    }
    if (batch === undefined) return
    try {
      await this.persist(batch)
    } catch (error) {
      if (this.failed === undefined) {
        this.stopLiveTimer()
        this.retry = {
          events: batch,
          error:
            error instanceof Error
              ? error
              : new Error('Scribe live append failed', { cause: error }),
        }
      }
      throw error
    }
    this.retry = undefined
  }

  private rejectMutation(error: unknown): never {
    if (error instanceof ScribeWriterLostError) error = new SessionOwnershipLostError(this.id)
    if (error instanceof ScribeUnknownCommitError || error instanceof SessionOwnershipLostError) {
      this.failed = error
      this.retry = undefined
      this.takeLive()
    }
    throw error
  }

  private async persist(events: readonly SessionEvent[], signal?: AbortSignal): Promise<void> {
    this.checkFailure()
    this.primed = undefined
    try {
      await this.log.append(this.binding.stored, events, this.binding.phase === 'pending', signal)
    } catch (error) {
      this.rejectMutation(error)
    }
    this.binding.phase = 'durable'
    this.committed()
  }

  async append(
    events: readonly SessionEvent[],
    options?: SessionHandleAppendOptions,
  ): Promise<void> {
    this.assertWrite('append')
    options?.signal?.throwIfAborted()
    if (events.length === 0) return
    const batch = materializeAppendBatch(events)
    const live = this.takeLive()
    return this.queue.run(async () => {
      await this.persistLive(live, false)
      await this.persist(batch, options?.signal)
    })
  }

  async flush(options?: SessionHandleFlushOptions): Promise<void> {
    this.assertWrite('flush')
    options?.signal?.throwIfAborted()
    return this.drain('flush', options?.signal)
  }

  private async drain(kind: 'flush' | 'close', signal?: AbortSignal): Promise<void> {
    let checkpoint = kind === 'flush'
    try {
      for (;;) {
        // Once close starts it is the only drain allowed to enqueue new work.
        if (kind === 'flush' && this.closing !== undefined) return this.closing
        const batch = this.takeLive()
        if (checkpoint || batch !== undefined || this.retry !== undefined) {
          // oxlint-disable-next-line no-await-in-loop -- Each drain round settles its captured live batch before rechecking the tail.
          await this.queue.run(async () => {
            await this.persistLive(batch, true)
            if (!checkpoint) return
            if (this.binding.phase === 'pending') await this.persist([], signal)
            else {
              try {
                await this.log.barrier(signal)
              } catch (error) {
                this.rejectMutation(error)
              }
            }
          })
          checkpoint = false
        }
        // Both the captured writes and any events routed during them must settle.
        const tail = this.queue.drain()
        // oxlint-disable-next-line no-await-in-loop -- The captured queue tail must settle before rechecking live and retry state.
        await tail
        if (kind === 'flush' && this.closing !== undefined) return this.closing
        if (tail === this.queue.drain() && this.live.length === 0 && this.retry === undefined) {
          this.checkFailure()
          return
        }
      }
    } finally {
      if (kind === 'close') {
        this.takeLive()
        this.retry = undefined
        this.primed = undefined
        if (this.access === 'write' && this.binding.phase === 'pending')
          this.binding.phase = 'discarded'
        this.release()
      }
    }
  }

  /** When disposal has started, its drain is this writer's last barrier. */
  checkpoint(): Promise<void> {
    return this.closing ?? this.flush()
  }

  close(): Promise<void> {
    return (this.closing ??= this.drain('close'))
  }

  [Symbol.asyncDispose](): Promise<void> {
    return this.close()
  }
}
