import {
  CAPABILITY_SHELL_RESULT_RECOVERY,
  isSigilError,
  MAX_RESULT_SUBMISSIONS,
  METHOD_RESULT_LIST,
} from 'sigil'

import { CoreError } from '#arcanist/domain/errors'
import { evaluateTarget } from '#arcanist/domain/permissions'
import { parseTarget } from '#arcanist/domain/target'

import type { ResultInfo, ResultListResult } from 'sigil'

import type { Permissions } from '#arcanist/domain/permissions'
import type { ResolvedTarget, WorkspaceLocator } from '#arcanist/domain/target'
import type { MemoryBinding } from '#arcanist/ports/memory'
import type { StoredHostResult } from '#arcanist/ports/types'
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

/** A participant binding plus the physical memory identity token captured with it. */
export interface ResultSnapshotBinding extends MemoryBinding {
  /** `memory.identity(binding, agent)` from the successful producing call. */
  readonly identity?: string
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
  /**
   * A controller-authored snapshot lives in the host result store for its
   * owner, but remains readable only while every participant binding and the
   * owner's access stay valid.
   */
  readonly snapshot?: { readonly bindings: readonly ResultSnapshotBinding[] }
}

/** Recheck one call's authority for snapshot entries only; throw or deny to hide them. */
export type SnapshotCheck = (bindings: readonly MemoryBinding[]) => void

/** Per-call snapshot access: caller authority, cancellation, and identity refresh mode. */
export interface SnapshotAccess {
  readonly check?: SnapshotCheck
  readonly signal?: AbortSignal
  /** Refresh physical identities through memory.prepare before comparing tokens. */
  readonly refresh?: boolean
}

export interface PublishSnapshotOptions extends SnapshotAccess {
  /** Revalidate the captured activation after storage and before registration. */
  readonly recheck?: () => void
}

/** The logical address and stored extent of one published recall snapshot. */
export interface PublishedMemorySnapshot {
  readonly path: string
  readonly bytes: number
  readonly lines: number
}

export interface ResultIndexStore {
  load(agentId: string): readonly ResultEntry[]
  save(agentId: string, entries: readonly ResultEntry[]): void
}

const IDLE_MS = 60 * 60 * 1000
const LIFETIME_MS = 24 * IDLE_MS
const MAX_ENTRIES = 4096
const NEVER_ABORTED = new AbortController().signal

interface PendingShell {
  readonly instance: WeakRef<object>
  readonly ownerSignal: AbortSignal
  readonly registration?: string
  readonly expiresMs: number
  lost: boolean
}

type ShellSubmissions = Map<string, PendingShell>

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
  readonly #recovered = new Map<string, { generation: number; inFlight: boolean }>()
  readonly #admissions = new Map<string, Set<Promise<void>>>()
  readonly #submissions = new Map<string, ShellSubmissions>()
  #submissionCount = 0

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

  /** Every captured participant must remain authorized and unchanged. */
  #bindingValid(permissions: Permissions, binding: MemoryBinding): boolean {
    const { target, nodeId, root, registration } = binding
    const node = target.kind === 'workspace' ? target.node : undefined
    if (evaluateTarget(permissions, target, node) !== 'allow') return false
    if (target.kind === 'global') return true
    if (nodeId === undefined || this.#ports.registry.nodeId(target.node) !== nodeId) return false
    if (target.kind === 'node') return true
    if (root === undefined || registration === undefined) return false
    const location = this.#catalog.locate(target.workspace)
    return (
      location.kind === 'unique' &&
      location.node === target.node &&
      location.path === root &&
      location.registration === registration &&
      (location.nodeId === undefined || location.nodeId === nodeId)
    )
  }

  #snapshotStaticValid(
    agent: string,
    bindings: readonly MemoryBinding[],
    check?: SnapshotCheck,
  ): boolean {
    if (bindings.length === 0) return false
    const access = this.#ports.access.get(agent)
    if (access === undefined) return false
    for (const binding of bindings) {
      if (!this.#bindingValid(access.permissions, binding)) return false
    }
    if (check !== undefined) {
      const plain: MemoryBinding[] = bindings.map(({ target, nodeId, root, registration }) => ({
        target,
        ...(nodeId === undefined ? {} : { nodeId }),
        ...(root === undefined ? {} : { root }),
        ...(registration === undefined ? {} : { registration }),
      }))
      try {
        check(plain)
      } catch {
        return false
      }
    }
    return true
  }

  #snapshotIdentities(
    agent: string,
    bindings: readonly MemoryBinding[],
  ): readonly (string | undefined)[] | undefined {
    const memory = this.#ports.memory
    if (memory?.identity === undefined) return undefined
    return bindings.map((binding) => memory.identity?.(binding, agent))
  }

  #snapshotIdentityValid(agent: string, bindings: readonly ResultSnapshotBinding[]): boolean {
    const memory = this.#ports.memory
    if (memory?.identity === undefined) return true
    for (const binding of bindings) {
      if (binding.identity === undefined) continue
      let current: string | undefined
      try {
        current = memory?.identity?.(binding, agent)
      } catch {
        return false
      }
      if (current !== binding.identity) return false
    }
    return true
  }

  async #snapshotValid(
    agent: string,
    bindings: readonly ResultSnapshotBinding[],
    access?: SnapshotAccess,
    preparations?: Map<string, Promise<boolean>>,
  ): Promise<boolean> {
    if (!this.#snapshotStaticValid(agent, bindings, access?.check)) return false
    const memory = this.#ports.memory
    if (memory?.identity === undefined) return true
    if (access?.refresh !== false && memory.prepare !== undefined) {
      const signal = access?.signal ?? NEVER_ABORTED
      for (const binding of bindings) {
        if (binding.identity === undefined) continue
        const key = snapshotBindingKey(binding)
        let pending = preparations?.get(key)
        if (pending === undefined) {
          pending = Promise.resolve()
            .then(() => memory?.prepare?.(binding, agent, signal) ?? Promise.resolve(false))
            .catch(() => false)
          preparations?.set(key, pending)
        }
        // oxlint-disable-next-line no-await-in-loop -- each participant probe guards the snapshot independently
        if (!(await pending)) return false
      }
      // Revalidate authority after the identity probes; grants or layers may change while awaiting.
      if (!this.#snapshotStaticValid(agent, bindings, access?.check)) return false
    }
    return this.#snapshotIdentityValid(agent, bindings)
  }

  /**
   * Store one complete controller-authored body for `agent` and bind the
   * logical result to every participant. The body lives in the host result
   * store owned by the Agent; no target, and in particular not `global`, grants
   * access to it. Any participant that loses its grant or binding makes the
   * snapshot unreadable.
   */
  async publishSnapshot(
    agent: string,
    bindings: readonly MemoryBinding[],
    body: string,
    options: PublishSnapshotOptions = {},
  ): Promise<PublishedMemorySnapshot | undefined> {
    if (this.#store === null) return undefined
    const port = this.#ports.hostResults
    if (port?.store === undefined || !this.#snapshotStaticValid(agent, bindings, options.check))
      return undefined
    const identities = this.#snapshotIdentities(agent, bindings)
    let stored: StoredHostResult
    try {
      stored = await port.store(agent, body)
    } catch {
      return undefined
    }
    if (!completeStoredHostResult(stored)) return undefined
    // Recheck the captured activation and authority after the storage await:
    // a replaced activation or queued revocation must not leave an address.
    options.recheck?.()
    if (!this.#snapshotStaticValid(agent, bindings, options.check)) return undefined
    if (identities !== undefined) {
      const current = this.#snapshotIdentities(agent, bindings)
      if (
        current === undefined ||
        current.length !== identities.length ||
        current.some((token, index) => token !== identities[index])
      )
        return undefined
    }
    let rows: readonly ResultEntry[]
    try {
      rows = this.#load(agent)
    } catch {
      return undefined
    }
    const now = this.#ports.clock.now()
    const entries = rows.filter((row) => !resultEntryExpired(row, now))
    const source = JSON.stringify(['memory_snapshot', stored.id])
    const existing = entries.find((entry) => entry.source === source)
    if (existing !== undefined) {
      return { path: existing.path, bytes: existing.bytes, lines: existing.lines }
    }
    if (entries.length >= MAX_ENTRIES) return undefined
    const snapshotBindings: ResultSnapshotBinding[] = bindings.map(
      ({ target, nodeId, root, registration }, index) => {
        const identity = identities?.[index]
        return {
          target:
            target.kind === 'global'
              ? { kind: 'global' }
              : target.kind === 'node'
                ? { kind: 'node', node: target.node }
                : { kind: 'workspace', node: target.node, workspace: target.workspace },
          ...(nodeId === undefined ? {} : { nodeId }),
          ...(root === undefined ? {} : { root }),
          ...(registration === undefined ? {} : { registration }),
          ...(identity === undefined ? {} : { identity }),
        }
      },
    )
    const entry: ResultEntry = {
      target: 'snapshot',
      path: crypto.randomUUID().replaceAll('-', ''),
      source,
      localId: stored.id,
      createdMs: Math.min(now, stored.createdMs ?? now),
      touchedMs: now,
      bytes: stored.bytes,
      lines: stored.lines,
      closed: true,
      snapshot: { bindings: snapshotBindings },
    }
    entries.push(entry)
    if (!this.#save(agent, entries)) return undefined
    return { path: entry.path, bytes: entry.bytes, lines: entry.lines }
  }

  /**
   * The one owner already owns the entry; visibility is not a second grant.
   * Only the stored physical identity and lifetime decide whether it can still
   * be addressed, never the source target's current permissions. Snapshot
   * entries are the exception: they remain bound to their original Agent and
   * every participant target, so a revoked grant makes them unreadable.
   */
  #physicalPlace(entry: ResultEntry): ResultPlace | undefined {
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

  #placeSync(entry: ResultEntry, agent: string): ResultPlace | undefined {
    if (entry.snapshot === undefined) return this.#physicalPlace(entry)
    if (!live(entry, this.#ports.clock.now())) return undefined
    return this.#snapshotStaticValid(agent, entry.snapshot.bindings) &&
      this.#snapshotIdentityValid(agent, entry.snapshot.bindings)
      ? { kind: 'global' }
      : undefined
  }

  async #place(
    entry: ResultEntry,
    agent: string,
    access?: SnapshotAccess,
    preparations?: Map<string, Promise<boolean>>,
  ): Promise<ResultPlace | undefined> {
    if (entry.snapshot === undefined) return this.#physicalPlace(entry)
    if (!live(entry, this.#ports.clock.now())) return undefined
    return (await this.#snapshotValid(agent, entry.snapshot.bindings, access, preparations))
      ? { kind: 'global' }
      : undefined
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

  #removeSubmission(key: string, batch: ShellSubmissions, id: string): void {
    if (!batch.delete(id)) return
    this.#submissionCount -= 1
    if (batch.size === 0) this.#submissions.delete(key)
  }

  #pendingShells(key: string, now: number): ShellSubmissions | undefined {
    const batch = this.#submissions.get(key)
    if (batch === undefined) return undefined
    for (const [id, pending] of batch) {
      if (pending.expiresMs < now || pending.ownerSignal.aborted) {
        this.#removeSubmission(key, batch, id)
      }
    }
    return batch.size === 0 ? undefined : batch
  }

  /** A wire-only proof for one authorized send, kept only if delivery becomes uncertain. */
  submitShell(call: CallContext, origin: Origin, ownerSignal: AbortSignal, deadlineMs: number) {
    const instance = call.agentInstance
    if (
      this.#ports.resultIndex == null ||
      instance === undefined ||
      !origin.nodeId ||
      !origin.storeId ||
      (origin.target.startsWith('ws:') && (!origin.root || !origin.registration))
    )
      return undefined
    const key = sourceOf(origin, call.agentId)
    const now = this.#ports.clock.now()
    const pending = this.#pendingShells(key, now)
    if (this.#submissionCount >= MAX_ENTRIES) {
      for (const scope of this.#submissions.keys()) this.#pendingShells(scope, now)
    }
    if (this.#submissionCount >= MAX_ENTRIES || (pending?.size ?? 0) >= MAX_RESULT_SUBMISSIONS) {
      throw new CoreError(
        'overloaded',
        'too many pending Shell results; inspect the target first',
        {
          dispatched: false,
        },
      )
    }
    const batch: ShellSubmissions = pending ?? new Map()
    const id = crypto.randomUUID().replaceAll('-', '')
    const retention = this.#retention(origin)
    const offer = {
      instance: new WeakRef(instance),
      ownerSignal,
      registration: origin.registration,
      expiresMs:
        now +
        deadlineMs +
        Math.min(retention.idleMs ?? IDLE_MS, retention.lifetimeMs ?? LIFETIME_MS),
      lost: false,
    }
    batch.set(id, offer)
    if (pending === undefined) this.#submissions.set(key, batch)
    this.#submissionCount += 1
    return {
      id,
      finish: (lost: boolean) => {
        if (lost && !ownerSignal.aborted) offer.lost = true
        else this.#removeSubmission(key, batch, id)
      },
    }
  }

  /** One owner-scoped metadata page per admission, or while a send is unresolved. */
  async recover(call: CallContext, target: ResolvedTarget, dispatch: Dispatch): Promise<void> {
    const origin = dispatch.origin
    if (this.#ports.resultIndex == null || !origin) return
    const generation = this.#generation(origin)
    if (generation === undefined) return
    const agent = call.agentId
    const key = sourceOf(origin, agent)
    const seen = this.#recovered.get(key)
    if (seen?.generation === generation && seen.inFlight) return
    const pending = this.#pendingShells(key, this.#ports.clock.now())
    let submissions: string[] | undefined
    if (
      pending &&
      call.agentInstance !== undefined &&
      origin.nodeId !== undefined &&
      this.#ports.shellLink?.(origin.nodeId)?.supports(CAPABILITY_SHELL_RESULT_RECOVERY)
    ) {
      for (const [id, offer] of pending) {
        if (
          offer.lost &&
          offer.instance.deref() === call.agentInstance &&
          offer.registration === origin.registration
        ) {
          submissions ??= []
          submissions.push(id)
        }
      }
    }
    const cache = seen !== undefined || this.#recovered.size < MAX_ENTRIES
    if (submissions === undefined && (seen?.generation === generation || !cache)) return
    const state = { generation, inFlight: true }
    this.#recovered.set(key, state)
    // An old link can fail after its replacement already completed recovery.
    const forget = () => {
      if (this.#recovered.get(key) === state) this.#recovered.delete(key)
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
        if (!origin.nodeId || !this.#identityValid(origin, target, generation)) {
          forget()
          return
        }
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
          {
            selector,
            ...(target.kind === 'workspace' ? { workspace: target.workspace } : {}),
            ...(submissions === undefined ? {} : { submissions }),
          },
          { agent, binding, deadlineMs: 2000, signal: call.signal },
        )
      }
      if (!this.#identityValid(origin, target, generation)) {
        forget()
        return
      }
      const matches = submissions === undefined ? undefined : page?.submissions
      if (page === undefined || (page.results.length === 0 && matches === undefined)) return
      const now = this.#ports.clock.now()
      const rows = this.#load(agent)
      const known = new Map(rows.map((row, index) => [row.source, index]))
      let changed: ResultEntry[] | undefined
      for (const item of page.results.slice(-64)) {
        if (!item.id || item.created_s <= 0) continue
        const source = sourceOf(origin, item.id)
        const index = known.get(source)
        // Ordinary provider metadata can update only previously registered addresses.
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
      let consumed: string[] | undefined
      if (pending && matches && submissions && currentShellAuthority(dispatch)) {
        let entries: ResultEntry[] | undefined
        for (const id of submissions) {
          const offer = pending.get(id)
          if (
            offer === undefined ||
            offer.ownerSignal.aborted ||
            offer.expiresMs < now ||
            !Object.hasOwn(matches, id)
          )
            continue
          const item = matches[id]
          if (!sealedSubmission(item)) continue
          const source = sourceOf(origin, item.id)
          if (!known.has(source)) {
            const entry = this.#entry(
              origin,
              item.id,
              source,
              {
                bytes: item.bytes,
                lines: item.lines,
                closed: true,
                createdMs: item.created_s * 1000,
              },
              now,
              Math.min(now, item.last_read_s * 1000),
            )
            if (!live(entry, now)) continue
            entries ??= (changed ?? rows).filter((row) => !resultEntryExpired(row, now))
            if (entries.length >= MAX_ENTRIES) break
            entries.push(entry)
            known.set(source, entries.length - 1)
          }
          consumed ??= []
          consumed.push(id)
        }
        changed = entries ?? changed
      }
      if (changed && !this.#save(agent, changed)) throw resultUnavailable()
      if (pending && consumed) {
        for (const id of consumed) this.#removeSubmission(key, pending, id)
      }
    } catch (error) {
      forget()
      if (!isSigilError(error) && !(error instanceof CoreError)) throw error
      call.log(`result metadata recovery unavailable: ${error.code}`)
    } finally {
      if (cache) state.inFlight = false
      else forget()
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
    const entry = this.#entry(origin, localId, source, facts, now, now)
    if (!live(entry, now)) return undefined
    entries.push(entry)
    return this.#save(agent, entries) ? entry.path : undefined
  }

  #entry(
    origin: Origin,
    localId: string,
    source: string,
    facts: ResultFacts,
    now: number,
    touchedMs: number,
  ): ResultEntry {
    return {
      ...origin,
      ...this.#retention(origin),
      path: crypto.randomUUID().replaceAll('-', ''),
      localId,
      source,
      createdMs: Math.min(now, facts.createdMs ?? now),
      touchedMs,
      bytes: facts.bytes,
      lines: facts.lines,
      closed: facts.closed,
    }
  }

  async list(agent: string, access?: SnapshotAccess): Promise<ResultInfo[]> {
    const visible: ResultInfo[] = []
    const preparations = new Map<string, Promise<boolean>>()
    for (const entry of this.#load(agent)) {
      // oxlint-disable-next-line no-await-in-loop -- each snapshot entry checks its own captured bindings
      if ((await this.#place(entry, agent, access, preparations)) === undefined) continue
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

  async resolve(
    agent: string,
    path: string,
    access?: SnapshotAccess,
  ): Promise<{ entry: ResultEntry; place: ResultPlace }> {
    const entry = this.#load(agent).find((row) => row.path === path)
    if (entry === undefined) throw resultUnavailable()
    const place = await this.#place(entry, agent, access, new Map())
    if (place === undefined) throw resultUnavailable()
    return { entry, place }
  }

  /** Reuse needs a currently readable sealed result, not just an offline listing. */
  canReuse(agent: string, path: string): boolean {
    if (this.#ports.access.get(agent) === undefined) return false
    try {
      const entry = this.#load(agent).find((row) => row.path === path)
      if (entry === undefined) return false
      const place = this.#placeSync(entry, agent)
      if (place === undefined) return false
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
      const place = this.#placeSync(update, agent)
      return place !== undefined && !('kind' in place) && place.node === node
        ? entry.path
        : undefined
    } catch (error) {
      if (error instanceof CoreError && error.code === 'gone') return undefined
      throw error
    }
  }
}

function currentShellAuthority(dispatch: Dispatch): boolean {
  try {
    dispatch.check()
    return true
  } catch (error) {
    if (!isSigilError(error) && !(error instanceof CoreError)) throw error
    return false
  }
}

function sealedSubmission(item: ResultInfo | null | undefined): item is ResultInfo {
  return (
    item != null &&
    item.closed &&
    typeof item.id === 'string' &&
    item.id.length > 0 &&
    Number.isSafeInteger(item.bytes) &&
    item.bytes >= 0 &&
    Number.isSafeInteger(item.lines) &&
    item.lines >= 0 &&
    Number.isSafeInteger(item.created_s) &&
    item.created_s > 0 &&
    Number.isSafeInteger(item.last_read_s) &&
    item.last_read_s >= item.created_s
  )
}

/** Only a definite provider miss retires a result; offline is recoverable. */
export function providerMiss(error: unknown): boolean {
  return (error instanceof CoreError || isSigilError(error)) && error.code === 'gone'
}

function snapshotBindingKey(binding: MemoryBinding): string {
  return JSON.stringify([
    binding.target.kind,
    binding.target.kind === 'global' ? '' : binding.target.node,
    binding.target.kind === 'workspace' ? binding.target.workspace : '',
    binding.nodeId ?? '',
    binding.root ?? '',
    binding.registration ?? '',
  ])
}

function completeStoredHostResult(stored: StoredHostResult): boolean {
  return (
    typeof stored.id === 'string' &&
    stored.id.length > 0 &&
    stored.closed &&
    stored.source_complete &&
    !stored.head_dropped &&
    !stored.partial_first_line &&
    stored.incomplete_reason === undefined &&
    Number.isSafeInteger(stored.bytes) &&
    stored.bytes >= 0 &&
    Number.isSafeInteger(stored.lines) &&
    stored.lines >= 0
  )
}
