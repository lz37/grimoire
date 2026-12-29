import { HarnessError } from '@deepseek-ai/dsh-error'
import {
  SessionAlreadyExistsError,
  SessionAlreadyOwnedError,
  SessionPersistence,
  SessionPersistenceNotFoundError,
} from '@deepseek-ai/dsh-session-persistence'

import { ScribeSessionHandle } from '#scribe/session-handle'
import { snapshotOf } from '#scribe/session-log'

import type { Context } from '@deepseek-ai/cordis'
import type { SessionEvent, SessionHeader, SessionId } from '@deepseek-ai/dsh-session'
import type {
  SessionAccess,
  SessionDeletionReservation,
  SessionHandle,
  SessionPersistenceCapabilities,
  SessionPersistenceCreateOptions,
  SessionPersistenceListOptions,
  SessionPersistenceOpenOptions,
  SessionPersistenceReserveDeletionOptions,
  SessionPersistenceSnapshot,
  SessionPersistenceStatOptions,
} from '@deepseek-ai/dsh-session-persistence'

import type { SessionBinding } from '#scribe/session-handle'
import type { ScribeSessionLog } from '#scribe/session-log'

export class ScribeSessions extends SessionPersistence {
  private readonly claims = new Set<SessionId>()
  private readonly handles = new Set<ScribeSessionHandle>()
  private readonly writers = new Map<
    SessionId,
    { handle: ScribeSessionHandle; binding: SessionBinding }
  >()
  private readonly admitting = new Set<Promise<SessionHandle>>()
  private closing?: Promise<void>

  constructor(
    ctx: Context,
    private readonly log: ScribeSessionLog,
  ) {
    super(ctx, { kind: 'scribe', root: JSON.stringify([log.db.storeId, log.db.deployment]) })
  }

  private checkOpen(signal?: AbortSignal): void {
    if (this.closing !== undefined)
      throw new HarnessError('Scribe session persistence is closed', 'SESSION_STORAGE_CLOSED')
    signal?.throwIfAborted()
  }

  private admit(work: () => Promise<SessionHandle>): Promise<SessionHandle> {
    const opening = work().finally(() => this.admitting.delete(opening))
    this.admitting.add(opening)
    return opening
  }

  async create(
    header: SessionHeader,
    options?: SessionPersistenceCreateOptions,
  ): Promise<SessionHandle> {
    this.checkOpen(options?.signal)
    const { id } = header
    if (this.claims.has(id)) throw new SessionAlreadyExistsError(id)
    this.claims.add(id)
    return this.admit(async () => {
      try {
        const stored = this.log.prepare(header, options)
        const source = options?.parentSource
        let phase: SessionBinding['phase'] = 'pending'
        if (source !== undefined) {
          await this.log.fork(
            stored,
            source,
            (parentId) => this.writers.get(parentId)?.handle.checkpoint(),
            options?.signal,
          )
          phase = 'durable'
          this.notifyFlushed(id)
        } else {
          if ((await this.log.stat(id, options?.signal)) !== undefined)
            throw new SessionAlreadyExistsError(id)
        }
        return this.bind({ stored, phase }, 'write')
      } catch (error) {
        this.claims.delete(id)
        throw error
      }
    })
  }

  async open(
    id: SessionId,
    access: SessionAccess,
    options?: SessionPersistenceOpenOptions,
  ): Promise<SessionHandle> {
    this.checkOpen(options?.signal)
    if (access === 'write') {
      if (this.claims.has(id)) throw new SessionAlreadyOwnedError(id)
      this.claims.add(id)
    }
    return this.admit(async () => {
      try {
        const live = this.writers.get(id)
        if (live !== undefined) {
          await this.log.barrier(options?.signal)
          if (live.binding.phase === 'discarded') throw new SessionPersistenceNotFoundError(id)
          return this.bind(live.binding, access)
        }
        const stored = await this.log.stat(id, options?.signal)
        if (stored === undefined) throw new SessionPersistenceNotFoundError(id)
        // Refuse unknown required events before granting write ownership; the
        // data service's immediate restore read reuses this exact validated log.
        const primed =
          access === 'write'
            ? await this.log.read(stored, 0, Number.MAX_SAFE_INTEGER, false, options?.signal)
            : undefined
        return this.bind({ stored, phase: 'durable' }, access, primed)
      } catch (error) {
        if (access === 'write') this.claims.delete(id)
        throw error
      }
    })
  }

  private bind(
    binding: SessionBinding,
    access: SessionAccess,
    primed?: readonly SessionEvent[],
  ): ScribeSessionHandle {
    const { id } = binding.stored.header
    const handle = new ScribeSessionHandle(
      this.log,
      binding,
      access,
      () => {
        this.handles.delete(handle)
        if (access === 'write') {
          this.writers.delete(id)
          this.claims.delete(id)
        }
      },
      (error) => this.logFailure(id, error),
      () => this.notifyFlushed(id),
      primed,
    )
    this.handles.add(handle)
    if (access === 'write') this.writers.set(id, { handle, binding })
    return handle
  }

  private logFailure(id: SessionId, error: unknown): void {
    this.ctx.logger.error(`Scribe session '${id}' persistence failed: ${String(error)}`)
  }

  receive(id: SessionId, event: SessionEvent): void {
    this.writers.get(id)?.handle.receive(event)
  }

  flushLive(id: SessionId): Promise<void> | undefined {
    return this.writers.get(id)?.handle.checkpoint()
  }

  closeLive(id: SessionId): void {
    const writer = this.writers.get(id)?.handle
    if (writer !== undefined)
      void writer.close().catch((error: unknown) => this.logFailure(id, error))
  }

  async flush(): Promise<void> {
    this.checkOpen()
    const checkpoint = [...this.writers.values()].map(async ({ handle }) => {
      try {
        await handle.checkpoint()
      } catch (cause) {
        throw new Error(`Session '${handle.id}' checkpoint failed`, { cause })
      }
    })
    await settle(checkpoint, 'Scribe session flush failed')
  }

  async stat(
    id: SessionId,
    options?: SessionPersistenceStatOptions,
  ): Promise<SessionPersistenceSnapshot | undefined> {
    this.checkOpen(options?.signal)
    const stored = await this.log.stat(id, options?.signal)
    const pending = this.writers.get(id)?.binding
    if (stored !== undefined) return snapshotOf(stored)
    if (pending?.phase === 'pending') return snapshotOf(pending.stored)
    return undefined
  }

  async list(
    options?: SessionPersistenceListOptions,
  ): Promise<readonly SessionPersistenceSnapshot[]> {
    this.checkOpen(options?.signal)
    const entries = await this.log.list(options?.signal)
    const result = [...entries]
    const visible = new Set(entries.map((entry) => entry.header.id))
    for (const [id, { binding }] of this.writers) {
      if (binding.phase === 'pending' && !visible.has(id)) result.push(snapshotOf(binding.stored))
    }
    return result
  }

  capabilities(): SessionPersistenceCapabilities {
    return { delete: true }
  }

  async reserveDeletion(
    id: SessionId,
    options?: SessionPersistenceReserveDeletionOptions,
  ): Promise<SessionDeletionReservation> {
    this.checkOpen(options?.signal)
    if (this.claims.has(id)) throw new SessionAlreadyOwnedError(id)
    this.claims.add(id)
    try {
      await this.log.barrier(options?.signal)
    } catch (error) {
      this.claims.delete(id)
      throw error
    }
    let released = false
    let deleting: Promise<void> | undefined
    const release = async (): Promise<void> => {
      if (released) return
      if (deleting !== undefined) {
        // The delete caller owns its result; disposal only joins claim release.
        await deleting.catch(() => undefined)
        return
      }
      released = true
      this.claims.delete(id)
    }
    return {
      delete: async () => {
        this.checkOpen()
        if (released || deleting !== undefined)
          throw new Error(`Session '${id}' deletion reservation is closed`)
        deleting = this.log
          .delete(id)
          .then((deleted) => {
            if (deleted) this.notifyFlushed(id)
          })
          .finally(() => {
            released = true
            this.claims.delete(id)
          })
        return deleting
      },
      release,
      [Symbol.asyncDispose]: release,
    }
  }

  close(): Promise<void> {
    return (this.closing ??= this.drain())
  }

  private async drain(): Promise<void> {
    await Promise.allSettled(this.admitting)
    await settle(
      [...this.handles].map((handle) => handle.close()),
      'Scribe session shutdown failed',
    )
  }
}

async function settle(completions: readonly Promise<void>[], message: string): Promise<void> {
  const failures = (await Promise.allSettled(completions)).flatMap((entry) =>
    entry.status === 'rejected' ? [entry.reason] : [],
  )
  if (failures.length > 0) throw new AggregateError(failures, message)
}
