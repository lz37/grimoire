import { MemoryError } from '#legendlore/common/errors'

import type { RemoteScope } from '#legendlore/common/remote'

interface Pending<T> {
  readonly controller: AbortController
  readonly readers: Set<RemoteScope>
  readonly result: Promise<T>
}

interface Cached<T> {
  readonly value: T
  readonly until: number
  readonly timer: NodeJS.Timeout
}

/** A shared read can outlive its initiator, but never its last authorized reader. */
function sharedScope(
  first: RemoteScope,
  readers: Set<RemoteScope>,
  signal: AbortSignal,
): RemoteScope {
  return {
    ...first,
    signal,
    check() {
      signal.throwIfAborted()
      for (const reader of readers) {
        try {
          reader.check()
          return
        } catch (error) {
          readers.delete(reader)
          if (!readers.size) throw error
        }
      }
      throw new MemoryError('cancelled', 'No active memory reader')
    },
    async verify(deadline) {
      for (const reader of readers) {
        try {
          // Each subscriber re-verifies independently before delivery, including on hits.
          // oxlint-disable-next-line no-await-in-loop -- Only one live grant is needed for shared I/O.
          await reader.verify(deadline)
          if (readers.has(reader)) return
        } catch (error) {
          readers.delete(reader)
          if (!readers.size) throw error
        }
      }
      throw new MemoryError('cancelled', 'No active memory reader')
    },
  }
}

/** One provider instance. Only remote evidence is shared; never cache a caller's tool result. */
export class ReadCache<T> {
  readonly #entries = new Map<string, Cached<T>>()
  readonly #pending = new Map<string, Pending<T>>()
  readonly #ttl: number

  constructor(ttl: number) {
    this.#ttl = ttl
  }

  close(): void {
    for (const entry of this.#entries.values()) clearTimeout(entry.timer)
    this.#entries.clear()
    for (const pending of this.#pending.values()) pending.controller.abort()
    this.#pending.clear()
  }

  remove(key: string): void {
    const entry = this.#entries.get(key)
    if (entry) {
      clearTimeout(entry.timer)
      this.#entries.delete(key)
    }
  }

  async read(
    key: string,
    scope: RemoteScope,
    refresh: boolean,
    load: (shared: RemoteScope, readers: ReadonlySet<RemoteScope>) => Promise<T>,
    reusable: (value: T) => boolean,
  ): Promise<T> {
    scope.signal.throwIfAborted()
    scope.check()
    const entry = this.#entries.get(key)
    if (entry) {
      if (!refresh && Date.now() < entry.until && reusable(entry.value)) return entry.value
      this.remove(key)
    }
    let pending = this.#pending.get(key)
    if (!pending) {
      const controller = new AbortController()
      const readers = new Set([scope])
      const shared = sharedScope(scope, readers, controller.signal)
      const result = load(shared, readers)
        .then((value) => {
          shared.check()
          if (this.#ttl && reusable(value)) this.#save(key, value)
          return value
        })
        .finally(() => {
          if (this.#pending.get(key)?.controller === controller) this.#pending.delete(key)
        })
      pending = { controller, readers, result }
      this.#pending.set(key, pending)
    } else {
      pending.readers.add(scope)
    }
    const { result, readers, controller } = pending
    const aborted = Promise.withResolvers<never>()
    const leave = () => {
      readers.delete(scope)
      if (!readers.size && this.#pending.get(key) === pending) {
        this.#pending.delete(key)
        controller.abort()
      }
      aborted.reject(scope.signal.reason)
    }
    scope.signal.addEventListener('abort', leave, { once: true })
    try {
      return await Promise.race([result, aborted.promise])
    } finally {
      scope.signal.removeEventListener('abort', leave)
      readers.delete(scope)
    }
  }

  #save(key: string, value: T): void {
    const until = Date.now() + this.#ttl
    // A timer's maximum delay is not a limit on configured freshness.
    const expire = () => {
      const remaining = until - Date.now()
      if (remaining <= 0) this.#entries.delete(key)
      else
        this.#entries.set(key, {
          value,
          until,
          timer: setTimeout(expire, Math.min(remaining, 2_147_483_647)).unref(),
        })
    }
    expire()
  }
}
