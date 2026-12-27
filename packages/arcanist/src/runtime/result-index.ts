import { isSigilError, METHOD_RESULT_LIST } from 'sigil'

import { CoreError } from '#arcanist/domain/errors'
import { parseTarget } from '#arcanist/domain/target'

import type { ResultInfo, ResultListResult } from 'sigil'

import type { ResolvedTarget, WorkspaceLocator } from '#arcanist/domain/target'
import type { Dispatch } from '#arcanist/runtime/dispatch'
import type { RuntimePorts } from '#arcanist/runtime/types'
import type { ResultPlace } from '#arcanist/sources/types'
import type { CallContext } from '#arcanist/tools/spec'

export interface ResultFacts {
  readonly createdMs?: number
  readonly bytes: number
  readonly lines: number
  readonly closed: boolean
}

/** Captured before dispatch. A reply must never acquire a replacement's identity. */
export interface Origin {
  readonly target: string
  readonly nodeId?: string
  readonly storeId?: string
  readonly root?: string
  readonly registration?: string
}

export interface ResultEntry extends Origin, ResultFacts {
  readonly path: string
  readonly source: string
  readonly localId: string
  readonly createdMs: number
  readonly touchedMs: number
  readonly idleMs?: number
  readonly lifetimeMs?: number
  readonly retired?: boolean
}

export interface ResultIndexStore {
  load(agentId: string): readonly ResultEntry[]
  save(agentId: string, entries: readonly ResultEntry[]): void
}

const IDLE_MS = 60 * 60 * 1000
const LIFETIME_MS = 24 * IDLE_MS
const MAX_ENTRIES = 4096

/** Tombstones stay until hard expiry, so replay cannot revive a reclaimed body. */
export function resultEntryExpired(entry: ResultEntry, now: number): boolean {
  return now - entry.createdMs > (entry.lifetimeMs ?? LIFETIME_MS)
}

function live(entry: ResultEntry, now: number): boolean {
  return (
    !entry.retired &&
    !resultEntryExpired(entry, now) &&
    (!entry.closed || now - entry.touchedMs <= (entry.idleMs ?? IDLE_MS))
  )
}

export function resultUnavailable(): CoreError {
  return new CoreError('gone', 'result unavailable', { reason: 'result_unavailable' })
}

function sourceOf(origin: Origin, id: string): string {
  // The provider allocates epoch-counter IDs within the original owner. A new
  // connection (or reopening the same root) does not reset that namespace.
  return JSON.stringify(
    origin.storeId === undefined
      ? [origin.target, origin.nodeId, origin.root, id]
      : [origin.target, origin.nodeId, origin.root, origin.storeId, id],
  )
}

/** In-process embeddings have no persistent provider. The plugin always supplies a store or null. */
function volatileIndex(): ResultIndexStore {
  const agents = new Map<string, readonly ResultEntry[]>()
  return {
    load: (agent) => agents.get(agent) ?? [],
    save: (agent, entries) => {
      agents.set(agent, entries)
    },
  }
}

/** Metadata only. Provider bodies stay where the producer executed. */
export class ResultIndex {
  readonly #ports: RuntimePorts
  readonly #catalog: WorkspaceLocator
  readonly #store: ResultIndexStore | null
  readonly #recovered = new Map<string, number>()
  readonly #admissions = new Map<string, Set<Promise<void>>>()

  constructor(ports: RuntimePorts, catalog: WorkspaceLocator) {
    this.#ports = ports
    this.#catalog = catalog
    this.#store = ports.resultIndex === undefined ? volatileIndex() : ports.resultIndex
  }

  #load(agent: string): readonly ResultEntry[] {
    if (this.#store === null) throw resultUnavailable()
    try {
      return this.#store.load(agent)
    } catch {
      throw resultUnavailable()
    }
  }

  #save(agent: string, entries: readonly ResultEntry[]): boolean {
    if (this.#store === null) return false
    try {
      this.#store.save(agent, entries)
      return true
    } catch {
      // The producer has already executed. Never throw a retryable execution
      // failure or publish an address whose durable registration is unknown.
      return false
    }
  }

  /**
   * The one owner already owns the entry; visibility is not a second grant.
   * Only the stored physical identity and lifetime decide whether it can still
   * be addressed, never the source target's current permissions.
   */
  #place(entry: ResultEntry): ResultPlace | undefined {
    if (!live(entry, this.#ports.clock.now())) return undefined
    const target = parseTarget(entry.target)
    if (target.kind === 'global') return target
    const registry = this.#ports.registry
    if (!entry.nodeId || !entry.storeId) return undefined
    // Only a confirmed offline node may lack proof: keep its listing and let
    // the transport report node_offline to the authorized owner.
    const offline =
      registry.onlineGeneration && registry.onlineGeneration(entry.nodeId) === undefined
    if (!offline && registry.resultRetention?.(entry.nodeId)?.store_id !== entry.storeId)
      return undefined
    if (target.kind === 'node') {
      return registry.nodeId(target.node) === entry.nodeId ? { node: target.node } : undefined
    }
    // Persistent ResultOwner uses canonical root + alias, not the lifetime of
    // the running workspace. The read itself pins the current registration.
    const location = this.#catalog.locate(target.workspace)
    if (
      location.kind !== 'unique' ||
      location.path !== entry.root ||
      (location.nodeId !== undefined && location.nodeId !== entry.nodeId) ||
      registry.nodeId(location.node) !== entry.nodeId
    )
      return undefined
    return { node: location.node, workspace: target.workspace, root: location.path }
  }

  #retention(origin: Origin): Pick<ResultEntry, 'idleMs' | 'lifetimeMs'> {
    const config =
      origin.nodeId === undefined
        ? undefined
        : this.#ports.registry.resultRetention?.(origin.nodeId)
    return config === undefined
      ? {}
      : { idleMs: config.idle_ttl_ms, lifetimeMs: config.max_lifetime_ms }
  }

  #generation(origin: Origin): number | undefined {
    if (origin.target === 'global') return 0
    if (!origin.nodeId || !origin.storeId) return undefined
    return this.#ports.registry.onlineGeneration?.(origin.nodeId)
  }

  #storeMatches(origin: Origin): boolean {
    if (origin.target === 'global') return true
    if (!origin.nodeId || !origin.storeId) return false
    if (this.#ports.registry.resultRetention?.(origin.nodeId)?.store_id !== origin.storeId)
      return false
    return true
  }

  /** The captured physical identity still names the same resource after an await. */
  #identityValid(origin: Origin, target: ResolvedTarget, generation: number): boolean {
    if (this.#generation(origin) !== generation || !this.#storeMatches(origin)) return false
    if (origin.target === 'global') return true
    if (target.kind === 'global' || !origin.nodeId) return false
    if (this.#ports.registry.nodeId(target.node) !== origin.nodeId) return false
    if (target.kind === 'workspace') {
      const location = this.#catalog.locate(target.workspace)
      if (
        location.kind !== 'unique' ||
        location.node !== target.node ||
        location.path !== origin.root ||
        (location.nodeId !== undefined && location.nodeId !== origin.nodeId)
      )
        return false
    }
    return true
  }

  /** One owner-scoped metadata page per admission, only on explicit inspection. */
  async recover(call: CallContext, target: ResolvedTarget, dispatch: Dispatch): Promise<void> {
    const origin = dispatch.origin
    if (this.#ports.resultIndex == null || !origin) return
    const generation = this.#generation(origin)
    if (generation === undefined) return
    const agent = call.agentId
    const key = sourceOf(origin, agent)
    const seen = this.#recovered.get(key)
    if (seen === generation || (seen === undefined && this.#recovered.size >= MAX_ENTRIES)) return
    this.#recovered.set(key, generation)
    // An old link can fail after its replacement already completed recovery.
    const forget = () => {
      if (this.#recovered.get(key) === generation) this.#recovered.delete(key)
    }
    try {
      if (target.kind === 'node') {
        const info = await this.#ports.registry.info(target.node)
        // A ping-only node never produced results; an offline inspection must not consume recovery.
        if (
          !info?.online ||
          !this.#identityValid(origin, target, generation) ||
          (info.capabilities &&
            !info.capabilities.some(
              (capability) =>
                capability === 'shell' || capability === 'mcp' || capability === 'job',
            ))
        ) {
          forget()
          return
        }
      }
      const selector = ['-64']
      let page: ResultListResult | undefined
      if (target.kind === 'global') {
        page = await this.#ports.hostResults?.list(agent, selector)
      } else {
        if (!origin.nodeId || !this.#identityValid(origin, target, generation)) return forget()
        const binding = {
          node_id: origin.nodeId,
          ...(target.kind === 'workspace'
            ? {
                workspace: target.workspace,
                ...(origin.registration === undefined ? {} : { registration: origin.registration }),
              }
            : {}),
        }
        page = await this.#ports.rpc.request<ResultListResult>(
          target.node,
          METHOD_RESULT_LIST,
          { selector, ...(target.kind === 'workspace' ? { workspace: target.workspace } : {}) },
          { agent, binding, deadlineMs: 2000, signal: call.signal },
        )
      }
      if (!this.#identityValid(origin, target, generation)) return forget()
      if (!page?.results.length) return
      const now = this.#ports.clock.now()
      const rows = this.#load(agent)
      const known = new Map(rows.map((row, index) => [row.source, index]))
      let changed: ResultEntry[] | undefined
      for (const item of page.results.slice(-64)) {
        if (!item.id || item.created_s <= 0) continue
        const source = sourceOf(origin, item.id)
        const index = known.get(source)
        // Only an address this owner registered is reconcilable. Provider files
        // without trusted ownership are never claimed or given a path here.
        if (index === undefined) continue
        const prior = (changed ?? rows)[index]
        // A restart can seal a job without sending its terminal notice. Do
        // not renew the lease on inspection or revive a retired address.
        if (prior.closed || !item.closed || !live(prior, now)) continue
        const facts = {
          createdMs: Math.min(now, item.created_s * 1000),
          touchedMs: Math.min(now, item.last_read_s * 1000),
          closed: item.closed,
          bytes: item.bytes,
          lines: item.lines,
        }
        changed ??= rows.slice()
        changed[index] = {
          ...prior,
          ...facts,
          createdMs: Math.min(prior.createdMs, facts.createdMs),
        }
      }
      if (changed && !this.#save(agent, changed)) throw resultUnavailable()
    } catch (error) {
      forget()
      if (!isSigilError(error) && !(error instanceof CoreError)) throw error
      call.log(`result metadata recovery unavailable: ${error.code}`)
    }
  }

  register(agent: string, origin: Origin, localId: string, facts: ResultFacts): string | undefined {
    if (!localId || (origin.target !== 'global' && (!origin.nodeId || !origin.storeId)))
      return undefined
    let rows: readonly ResultEntry[]
    try {
      rows = this.#load(agent)
    } catch {
      return undefined
    }
    const now = this.#ports.clock.now()
    const source = sourceOf(origin, localId)
    const existing = rows.find((entry) => entry.source === source)
    if (existing !== undefined) return live(existing, now) ? existing.path : undefined
    const entries = rows.filter((row) => !resultEntryExpired(row, now))
    if (entries.length >= MAX_ENTRIES) return undefined
    const path = crypto.randomUUID().replaceAll('-', '')
    const entry = {
      ...origin,
      ...this.#retention(origin),
      path,
      localId,
      source,
      createdMs: Math.min(now, facts.createdMs ?? now),
      touchedMs: now,
      bytes: facts.bytes,
      lines: facts.lines,
      closed: facts.closed,
    }
    if (!live(entry, now)) return undefined
    entries.push(entry)
    return this.#save(agent, entries) ? path : undefined
  }

  list(agent: string): ResultInfo[] {
    const visible: ResultInfo[] = []
    for (const entry of this.#load(agent)) {
      if (this.#place(entry) === undefined) continue
      visible.push({
        id: entry.path,
        bytes: entry.bytes,
        lines: entry.lines,
        closed: entry.closed,
        created_s: Math.floor(entry.createdMs / 1000),
        last_read_s: Math.floor(entry.touchedMs / 1000),
      })
    }
    return visible
  }

  resolve(agent: string, path: string): { entry: ResultEntry; place: ResultPlace } {
    const entry = this.#load(agent).find((row) => row.path === path)
    if (entry === undefined) throw resultUnavailable()
    const place = this.#place(entry)
    if (place === undefined) throw resultUnavailable()
    return { entry, place }
  }

  /** Reuse needs a currently readable sealed result, not just an offline listing. */
  canReuse(agent: string, path: string): boolean {
    if (this.#ports.access.get(agent) === undefined) return false
    try {
      const { entry, place } = this.resolve(agent, path)
      if (!entry.closed) return false
      if ('kind' in place) return this.#ports.hostResults !== undefined
      // Without an admission view, resolve itself required the live store proof.
      return (
        this.#ports.registry.onlineGeneration === undefined || this.#generation(entry) !== undefined
      )
    } catch (error) {
      if (error instanceof CoreError && error.code === 'gone') return false
      throw error
    }
  }

  /** Re-read the latest metadata after I/O: another completion may have won. */
  observe(agent: string, entry: ResultEntry, facts: ResultFacts | undefined): void {
    const rows = this.#load(agent)
    const index = rows.findIndex((row) => row.path === entry.path && row.source === entry.source)
    if (index < 0 || rows[index].retired) return
    const prior = rows[index]
    const updated =
      facts === undefined
        ? { ...prior, retired: true }
        : {
            ...prior,
            ...(prior.closed && !facts.closed ? {} : facts),
            touchedMs: this.#ports.clock.now(),
          }
    if (!this.#save(agent, rows.with(index, updated))) throw resultUnavailable()
  }

  /** The node can finish a very short job before its start reply reaches us. */
  admitting(agent: string, origin: Origin): () => void {
    const key = sourceOf(origin, agent)
    const pending = this.#admissions.get(key) ?? new Set<Promise<void>>()
    const { promise, resolve } = Promise.withResolvers<void>()
    pending.add(promise)
    this.#admissions.set(key, pending)
    return () => {
      pending.delete(promise)
      if (!pending.size) this.#admissions.delete(key)
      resolve()
    }
  }

  /** Notices can settle an issued address, never create or resuscitate one. */
  async finishJob(
    agent: string,
    node: string,
    nodeId: string,
    job: {
      readonly id: string
      readonly bytes: number
      readonly lines: number
      readonly completed_ms?: number
    },
    workspace?: {
      readonly name: string
      readonly root: string | undefined
      readonly registration?: string
    },
  ): Promise<string | undefined> {
    const target = workspace === undefined ? `node:${node}` : `ws:${workspace.name}`
    const storeId = this.#ports.registry.resultRetention?.(nodeId)?.store_id
    if (!storeId) return undefined
    const origin = { target, nodeId, root: workspace?.root, storeId }
    const source = sourceOf(origin, job.id)
    try {
      let rows = this.#load(agent)
      const pending = this.#admissions.get(sourceOf(origin, agent))
      if (pending && !rows.some((row) => row.source === source)) {
        await Promise.all(pending)
        rows = this.#load(agent)
      }
      if (
        this.#ports.registry.nodeId(node) !== nodeId ||
        this.#ports.registry.resultRetention?.(nodeId)?.store_id !== storeId
      )
        return undefined
      const index = rows.findIndex((entry) => entry.source === source)
      if (index < 0) return undefined
      const entry = rows[index]
      if (workspace?.registration !== undefined && workspace.registration !== entry.registration)
        return undefined
      // Reconcile even if the grant has been withdrawn. The notification may
      // have sat in an offline node's queue longer than the file's idle TTL.
      const now = this.#ports.clock.now()
      if (!live(entry, now)) return undefined
      const update = entry.closed
        ? entry
        : {
            ...entry,
            closed: true,
            bytes: job.bytes,
            lines: job.lines,
            touchedMs: Math.min(now, job.completed_ms ?? now),
          }
      if (!entry.closed && !this.#save(agent, rows.with(index, update))) return undefined
      const place = this.#place(update)
      return place !== undefined && !('kind' in place) && place.node === node
        ? entry.path
        : undefined
    } catch (error) {
      if (error instanceof CoreError && error.code === 'gone') return undefined
      throw error
    }
  }
}

/** Only a definite provider miss retires a result; offline is recoverable. */
export function providerMiss(error: unknown): boolean {
  return (error instanceof CoreError || isSigilError(error)) && error.code === 'gone'
}
