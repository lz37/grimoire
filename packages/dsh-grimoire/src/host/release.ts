import { describeError, isSigilError, METHOD_WORKSPACE_RELEASE, SigilError } from 'sigil'

import { journalRequired, releaseKey, requireJournal } from '#dsh-grimoire/storage/releases'

import type { SigilHub, WorkspaceReleaseResult } from 'sigil'

import type { DurableReleaseStore, ReleaseRecord } from '#dsh-grimoire/storage/releases'

/**
 * Graceful wait the host grants every node when a disposed Agent's leases end.
 *
 * It is a *wait* budget, not a cancellation: a node that is still draining
 * answers `closing` and finishes on its own. Thirty seconds covers a workspace
 * with language servers and MCP processes to shut down without holding dsh's
 * disposal open for longer than a conversation teardown can bear.
 */
export const WORKSPACE_RELEASE_TIMEOUT_MS = 30_000

/**
 * Transport budget for one release request.
 *
 * The native cleanup only waits for its own `timeout_ms`; this leaves the
 * answer time to cross the socket so a settled node is never cut off by the
 * link's own expiry and mistaken for an unreachable one.
 */
export const WORKSPACE_RELEASE_DEADLINE_MS = 60_000

/**
 * First delay before a release the node refused while still reachable is asked
 * again.
 */
export const WORKSPACE_RELEASE_RETRY_MIN_MS = 1_000

/** Ceiling for the doubling retry delay; a slow node is still retried. */
export const WORKSPACE_RELEASE_RETRY_MAX_MS = 30_000

/** What one Agent's disposal does to its workspace leases. */
export interface AgentWorkspaceReleaser {
  /**
   * Drop every lease one Agent holds on every node this host has admitted.
   *
   * Never rejects: a node that is offline, slow or failing is a logged fact,
   * because Agent disposal must not throw past its owner. A repeated call while
   * the first is in flight joins it.
   *
   * Offline nodes are remembered rather than skipped: the registry outlives its
   * links, so the release is retried when that node is admitted again. A node
   * that refuses while online is retried with a backoff. The returned promise
   * settles when the attempts this call started have answered; later retries
   * keep running in the background.
   */
  release(agentId: string): Promise<void>
  /**
   * Observe one workspace a successful release removed.
   *
   * The host workspace mirror is keyed by node identity and fenced by the
   * closed registration; a release bypasses the mirroring RPC, so the core
   * needs this fact to stop reporting a name the node already deleted without
   * erasing a reopened replacement.
   */
  onReleased(listener: (nodeId: string, name: string, registration: string) => void): void
  /** Confirmed release invalidates service usage even when other holders keep the workspace. */
  onUsageReleased(listener: (agent: string, nodeId: string) => void): void
  /**
   * Wait for every release attempt still on the wire and every storage write
   * still in flight. Safe to call repeatedly.
   */
  settle(): Promise<void>
  /**
   * Stop scheduling work because this plugin instance is going away.
   *
   * Clears this instance's timers and waiters without deleting durable release
   * records: a later host can still finish what this instance owed.
   */
  shutdown(): void
  /**
   * Hold a labelled call behind the release a disposed Agent still owes
   * this node, and behind a storage restore that is still reading records.
   * Returns synchronously if uncontended: a pending microtask here can let
   * the script seal admission before any of its direct calls get a slot.
   *
   * @param agentId - Agent the call is labelled with.
   * @param node - registry name the request addresses.
   * @param signal - caller cancellation, honoured while waiting.
   * @throws SigilError `node_offline` when the node cannot accept the open
   *   anyway, `cancelled` on caller cancellation, and `timeout` when the
   *   release or restore is still pending after one transport budget.
   */
  beforeUse(
    this: void,
    agentId: string,
    node: string,
    signal?: AbortSignal,
    budget?: number,
  ): Promise<void> | undefined
  /**
   * One node identity was just admitted: retry whatever is parked on it.
   * @param nodeId - node identity the admitted link carries.
   */
  nodeOnline(nodeId: string): void
  /**
   * Mark durable storage as restoring. Call synchronously before awaiting the
   * storage open; `beforeUse` and new release sends wait for the result.
   */
  beginStorageRestore(): void
  /**
   * Merge the durable outbox into this instance's pending releases.
   *
   * Never waits for a node: offline or not-yet-registered identities stay parked
   * for later admission. Conflict records are persisted paused and do not run.
   * Reconciliation still finishes conflict pauses after `shutdown`.
   */
  attachStorage(store: DurableReleaseStore): Promise<void>
  /**
   * End a restore without durability. With no error the original in-memory
   * behaviour resumes; with an error the failure is logged and opens fail closed
   * instead of treating a corrupt/unreadable outbox as empty.
   */
  storageUnavailable(error?: unknown): void
  /**
   * Detach storage: stop new attempts, wait for restore and storage writes
   * already started, then detach the store. Durable rows are left for a later
   * host.
   */
  detachStorage(): Promise<void>
}

/** Whether a durable row has been committed, is still being written, or never existed. */
type JournalState = 'memory' | 'uncommitted' | 'committed'

/** One node identity an Agent still owes a release on. */
interface PendingRelease {
  readonly agent: string
  readonly nodeId: string
  /** Registry alias the last attempt addressed; refreshed on every attempt. */
  node: string
  /** Consecutive attempts, the exponent of the retry backoff. */
  attempts: number
  timer: NodeJS.Timeout | undefined
  /** The attempt currently on the wire, if any. */
  wire: Promise<void> | undefined
  /** Resolves when this entry leaves the active table, however it leaves. */
  readonly done: Promise<void>
  readonly resolveDone: () => void
  finished: boolean
  /** The persisted intent's state; memory entries need no storage write. */
  journal: JournalState
  /** The active-row write currently publishing this entry, if any. */
  commit: Promise<boolean> | undefined
}

/** Create one active entry with an unresolved settlement promise. */
function makeEntry(
  agent: string,
  nodeId: string,
  node: string,
  journal: JournalState,
): PendingRelease {
  const done = Promise.withResolvers<void>()
  return {
    agent,
    nodeId,
    node,
    attempts: 0,
    timer: undefined,
    wire: undefined,
    done: done.promise,
    resolveDone: () => done.resolve(),
    finished: false,
    journal,
    commit: undefined,
  }
}

/**
 * Only refusals that say nothing about the lease's fate can be retried.
 * A missing identity, a missing workspace, an authorization failure, or a bad
 * frame is final; repeating the same request would not change its answer.
 */
function transient(error: unknown): boolean {
  if (!isSigilError(error)) return true
  switch (error.code) {
    case 'node_offline':
    case 'node_degraded':
    case 'timeout':
    case 'overloaded':
    case 'gone':
      return true
    default:
      return false
  }
}

/** One persisted release parked until the Agent is disposed again. */
interface PausedRelease {
  readonly agent: string
  readonly nodeId: string
  node: string
}

/** A record and its conflict marker key, for durable pause reconciliation. */
interface ConflictPause {
  readonly key: string
  readonly record: ReleaseRecord
}

/**
 * The releases one plugin instance issues after disposing an Agent.
 *
 * The node owns the leases, so the host can only ask: one `workspace.release`
 * per node names the disposed Agent explicitly, which is the same identity
 * `workspace.open` recorded. Nothing here is model-facing and nothing here
 * grants workspace access — a release only ends leases the Agent already held.
 * Plugin unload is deliberately not a trigger for a release: an Agent survives a
 * reload, so its leases must too.
 *
 * The table is keyed by `node_id`, not by alias: a renamed or replaced machine
 * is a different set of leases, so a release parked on an identity that the
 * registry no longer holds is kept for that identity rather than aimed at
 * whoever took the name. Without durable storage the historical in-memory
 * behaviour is preserved and carries no cross-restart guarantee.
 * @param options - the hub to fan out over and where failures are reported.
 * @returns the releaser the disposal path, the `workspace.open` gate, and the
 *   plugin's teardown share.
 */
export function createAgentWorkspaceReleaser(options: {
  readonly hub: SigilHub
  readonly log: (message: string) => void
  /** Host home interlock. An in-memory embedding has no persistent deployment. */
  readonly journalMarker?: string
}): AgentWorkspaceReleaser {
  /** Every Agent that still owes an active release, by Agent id and node identity. */
  const pending = new Map<string, Map<string, PendingRelease>>()
  /** Persisted intents parked by a generation conflict or a final refusal. */
  const paused = new Map<string, Map<string, PausedRelease>>()
  /** The disposal round currently being awaited, so a repeat joins it. */
  const rounds = new Map<string, Promise<void>>()
  /** Every attempt on the wire, for {@link settle}. */
  const wires = new Set<Promise<void>>()
  /** Every storage write started by this instance, for detach/settle. */
  const storageWrites = new Set<Promise<void>>()
  /** Hosts that drop a name once a release reports the workspace closed. */
  const releaseListeners = new Set<(nodeId: string, name: string, registration: string) => void>()
  const usageListeners = new Set<(agent: string, nodeId: string) => void>()
  /**
   * Opens this instance allowed while durable storage was not yet restored.
   * A persisted row for such a key is a generation conflict: the open may have
   * acquired a new holder under the same Agent string, so the old release must
   * not run over it.
   */
  const preMountOpens = new Set<string>()
  let trackPreMountOpens = true
  let requiresStorage = false
  let closed = false
  let storage: DurableReleaseStore | undefined
  let storageBroken = false
  let storageGeneration = 0
  let restoreError: string | undefined
  let restoring: { readonly promise: Promise<void>; readonly resolve: () => void } | undefined
  /** The restore currently attaching, so detach can wait for its writes. */
  let attaching: Promise<void> | undefined

  /** Drop one entry and release whoever is waiting on it. Idempotent. */
  const finish = (entry: PendingRelease): void => {
    if (entry.finished) return
    entry.finished = true
    if (entry.timer !== undefined) {
      clearTimeout(entry.timer)
      entry.timer = undefined
    }
    const bucket = pending.get(entry.agent)
    if (bucket !== undefined) {
      bucket.delete(entry.nodeId)
      if (bucket.size === 0) pending.delete(entry.agent)
    }
    entry.resolveDone()
  }

  /** Remember a paused intent for the Agent's next real disposal. */
  const addPaused = (record: PausedRelease): void => {
    let bucket = paused.get(record.agent)
    if (bucket === undefined) {
      bucket = new Map()
      paused.set(record.agent, bucket)
    }
    bucket.set(record.nodeId, record)
  }

  /** Forget one paused intent once it is activated or no longer applies. */
  const removePaused = (agent: string, nodeId: string): void => {
    const bucket = paused.get(agent)
    if (bucket === undefined) return
    bucket.delete(nodeId)
    if (bucket.size === 0) paused.delete(agent)
  }

  /** Begin a restore gate if one is not already open. */
  const beginStorageRestore = (): void => {
    if (closed) return
    restoreError = undefined
    if (restoring !== undefined) return
    const gate = Promise.withResolvers<void>()
    restoring = { promise: gate.promise, resolve: gate.resolve }
  }

  /** Release every waiter held by the restore gate. */
  const endRestoreGate = (): void => {
    const gate = restoring
    restoring = undefined
    // An absent facility is not an empty journal. Keep admission fenced on a
    // persistent deployment across detach or an unsuccessful service mount.
    if (requiresStorage && storage === undefined && restoreError === undefined && !closed) {
      beginStorageRestore()
    }
    gate?.resolve()
  }

  /** Report a durable storage failure and stop all new attempts. */
  const storageFailure = (message: string): void => {
    options.log(`sigil: ${message}; stopping new workspace release attempts`)
    storageBroken = true
    for (const bucket of pending.values()) {
      for (const entry of bucket.values()) {
        if (entry.timer === undefined) continue
        clearTimeout(entry.timer)
        entry.timer = undefined
      }
    }
  }

  /** Track one storage write so detach and settle can wait for it. */
  const trackWrite = async (write: Promise<void>): Promise<void> => {
    storageWrites.add(write)
    try {
      await write
    } finally {
      storageWrites.delete(write)
    }
  }

  /** Durably write one record through an explicit store. */
  const persistTo = async (
    store: DurableReleaseStore,
    record: ReleaseRecord,
    action: string,
  ): Promise<boolean> => {
    try {
      await trackWrite(store.put(record))
      return true
    } catch (error) {
      storageFailure(
        `${action} for agent ${record.agent} on node ${record.nodeId} failed: ${describeError(error)}`,
      )
      return false
    }
  }

  /** Durably write one record, reporting a failure loudly and stopping attempts. */
  const persist = async (record: ReleaseRecord, action: string): Promise<boolean> => {
    const store = storage
    if (store === undefined) {
      options.log(
        `sigil: cannot ${action} for agent ${record.agent} on node ${record.nodeId}: durable storage is detached`,
      )
      return false
    }
    return persistTo(store, record, action)
  }

  /** Delete one confirmed record; failure keeps the entry gated for replay. */
  const removeRecord = async (entry: PendingRelease): Promise<boolean> => {
    const store = storage
    if (store === undefined) {
      options.log(
        `sigil: workspace release for agent ${entry.agent} on node ${entry.node} was confirmed but durable storage is detached; keeping the record`,
      )
      return false
    }
    try {
      await trackWrite(store.remove(entry.agent, entry.nodeId))
      return true
    } catch (error) {
      storageFailure(
        `deleting workspace release for agent ${entry.agent} on node ${entry.nodeId} failed: ${describeError(error)}`,
      )
      return false
    }
  }

  /**
   * Report what one answered release did, keeping each failure visible.
   * @returns whether the answer named this Agent and carried well-formed rows,
   *   i.e. whether the node confirmed it processed the release.
   */
  const report = (entry: PendingRelease, result: WorkspaceReleaseResult | undefined): boolean => {
    const answer: unknown = result
    if (
      typeof answer !== 'object' ||
      answer === null ||
      Array.isArray(answer) ||
      !('agent' in answer) ||
      answer.agent !== entry.agent
    ) {
      options.log(
        `sigil: workspace release for agent ${entry.agent} got an answer for another agent from ${entry.node}`,
      )
      return false
    }
    if (!('workspaces' in answer)) {
      options.log(
        `sigil: workspace release for agent ${entry.agent} got no workspace list from ${entry.node}`,
      )
      return false
    }
    const rawRows: unknown = answer.workspaces
    if (!Array.isArray(rawRows)) {
      options.log(
        `sigil: workspace release for agent ${entry.agent} got no workspace list from ${entry.node}`,
      )
      return false
    }
    const rows: Array<{
      readonly name: string
      readonly outcome: 'closed' | 'released' | 'closing' | 'failed'
      readonly registration?: string
      readonly reason?: string
    }> = []
    for (const raw of rawRows) {
      if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
        options.log(
          `sigil: workspace release for agent ${entry.agent} got a malformed workspace row from ${entry.node}`,
        )
        return false
      }
      const name: unknown = Reflect.get(raw, 'name')
      const outcome: unknown = Reflect.get(raw, 'outcome')
      const registration: unknown = Reflect.get(raw, 'registration')
      const reason: unknown = Reflect.get(raw, 'reason')
      if (
        typeof name !== 'string' ||
        (outcome !== 'closed' &&
          outcome !== 'released' &&
          outcome !== 'closing' &&
          outcome !== 'failed') ||
        (registration !== undefined && typeof registration !== 'string') ||
        (reason !== undefined && typeof reason !== 'string')
      ) {
        options.log(
          `sigil: workspace release for agent ${entry.agent} got a malformed workspace row from ${entry.node}`,
        )
        return false
      }
      rows.push({
        name,
        outcome,
        ...(registration === undefined ? {} : { registration }),
        ...(reason === undefined ? {} : { reason }),
      })
    }
    for (const row of rows) {
      if (row.outcome === 'failed') {
        options.log(
          `sigil: workspace release for agent ${entry.agent} could not close ${entry.node}/${row.name}: ${
            row.reason ?? 'cleanup did not confirm'
          }`,
        )
        continue
      }
      // `closed` is the only outcome whose binding is already gone; `released`
      // means another holder remains, `closing`/`failed` leave it addressable.
      if (row.outcome !== 'closed') continue
      const registration = row.registration
      if (registration === undefined) {
        // Without the closed registration there is no fence against a reopened
        // workspace under the same name: keep the mirror entry, fail safe.
        options.log(
          `sigil: workspace release for agent ${entry.agent} closed ${entry.node}/${row.name} without a registration; not updating the mirror`,
        )
        continue
      }
      for (const listener of releaseListeners) {
        try {
          listener(entry.nodeId, row.name, registration)
        } catch (error) {
          options.log(
            `sigil: workspace release mirror update failed for ${entry.node}/${row.name}: ${describeError(error)}`,
          )
        }
      }
    }
    return true
  }

  /**
   * Publish one active durable row and fence dispatch on that commit.
   *
   * A node acknowledgement or reconnect may arrive while the write is still in
   * flight; neither may run until this promise says the row exists.
   */
  const commitEntry = (
    entry: PendingRelease,
    storeOverride?: DurableReleaseStore,
  ): Promise<boolean> => {
    if (entry.journal === 'memory' || entry.journal === 'committed') {
      return Promise.resolve(true)
    }
    if (entry.commit !== undefined) return entry.commit
    const store = storeOverride ?? storage
    if (closed || storageBroken) return Promise.resolve(false)
    if (store === undefined) {
      options.log(
        `sigil: cannot register workspace release for agent ${entry.agent} on node ${entry.nodeId}: durable storage is detached`,
      )
      return Promise.resolve(false)
    }
    const commit = persistTo(
      store,
      { agent: entry.agent, nodeId: entry.nodeId, node: entry.node, paused: false },
      'register workspace release',
    )
      .then((ok) => {
        if (ok) {
          entry.journal = 'committed'
          start(entry)
        }
        return ok
      })
      .finally(() => {
        if (entry.commit === commit) entry.commit = undefined
      })
    entry.commit = commit
    return commit
  }

  /**
   * Park one durable entry as paused: no retry, no stale replay after restart.
   * Only the Agent's next real disposal activates it again. If the pause cannot
   * be persisted the gate stays closed over the still-active durable row.
   */
  const pauseEntry = async (entry: PendingRelease, reason: string): Promise<void> => {
    if (entry.journal === 'memory') {
      finish(entry)
      return
    }
    if (entry.journal === 'uncommitted') {
      const committed = await commitEntry(entry)
      if (!committed) {
        options.log(
          `sigil: workspace release for agent ${entry.agent} on ${entry.node} could not finish registration before pausing; keeping the open gate closed`,
        )
        return
      }
      if (entry.finished || closed) return
    }
    if (entry.journal !== 'committed' || storage === undefined || storageBroken) {
      options.log(
        `sigil: workspace release for agent ${entry.agent} on ${entry.node} cannot be paused durably; keeping the open gate closed`,
      )
      return
    }
    options.log(
      `sigil: workspace release for agent ${entry.agent} on ${entry.node} paused: ${reason}`,
    )
    const ok = await persist(
      { agent: entry.agent, nodeId: entry.nodeId, node: entry.node, paused: true },
      'pause workspace release',
    )
    if (!ok) {
      options.log(
        `sigil: workspace release for agent ${entry.agent} on ${entry.node} pause write failed; keeping the open gate closed`,
      )
      return
    }
    if (entry.finished || closed) return
    addPaused({ agent: entry.agent, nodeId: entry.nodeId, node: entry.node })
    finish(entry)
  }

  /**
   * Ask again later, doubling from the minimum to the cap.
   *
   * A node that is still online but refused has to be retried from a timer:
   * there is no event for "it is healthy again". Reconnection is an event, and
   * {@link nodeOnline} starts those attempts immediately instead.
   */
  const retryLater = (entry: PendingRelease): void => {
    if (closed || storageBroken || entry.finished || entry.timer !== undefined) return
    const delay = Math.min(
      WORKSPACE_RELEASE_RETRY_MIN_MS * 2 ** Math.max(0, entry.attempts - 1),
      WORKSPACE_RELEASE_RETRY_MAX_MS,
    )
    const timer = setTimeout(() => {
      entry.timer = undefined
      start(entry)
    }, delay)
    timer.unref?.()
    entry.timer = timer
  }

  /** One release request, with its own retry decision. */
  const attempt = async (entry: PendingRelease): Promise<void> => {
    try {
      const result = await options.hub.request<WorkspaceReleaseResult>(
        entry.node,
        METHOD_WORKSPACE_RELEASE,
        { agent: entry.agent, timeout_ms: WORKSPACE_RELEASE_TIMEOUT_MS },
        { agent: entry.agent, deadlineMs: WORKSPACE_RELEASE_DEADLINE_MS },
      )
      if (entry.finished || closed) return
      const confirmed = report(entry, result)
      if (!confirmed) {
        await pauseEntry(entry, 'node answered with an invalid workspace release result')
        return
      }
      for (const listener of usageListeners) {
        try {
          listener(entry.agent, entry.nodeId)
        } catch (error) {
          options.log(`sigil: release observer failed: ${describeError(error)}`)
        }
      }
      if (entry.journal !== 'memory') {
        if (entry.journal === 'uncommitted') {
          const committed = await commitEntry(entry)
          if (!committed || entry.finished || closed) return
        }
        // The row must be gone before a same-id open can pass the gate; a
        // failed delete keeps the row for an idempotent replay next start.
        const deleted = await removeRecord(entry)
        if (!deleted) return
      }
      finish(entry)
    } catch (error) {
      if (entry.finished || closed) return
      options.log(
        `sigil: workspace release for agent ${entry.agent} failed on ${entry.node}: ${describeError(error)}${
          transient(error) ? '; retrying' : ''
        }`,
      )
      if (!transient(error)) {
        await pauseEntry(entry, `node refused the release: ${describeError(error)}`)
        return
      }
      if (entry.journal === 'uncommitted') {
        const committed = await commitEntry(entry)
        if (!committed || entry.finished || closed) return
      }
      // The hub decides "offline" from the registry, so a retry while it still
      // says online is a race worth a backoff; otherwise the admission event is
      // the next possible attempt and a timer would only poll a known-dead node.
      const meta = options.hub.registry.get(entry.nodeId)
      if (meta === undefined) {
        // A durable row outlives the registry: a cold start has not admitted
        // the node yet. Keep waiting for the same identity, never a same-name
        // replacement. Without durability the historical drop applies.
        if (entry.journal === 'memory') finish(entry)
        return
      }
      if (meta.status === 'online') retryLater(entry)
    }
  }

  /**
   * Start the next attempt for one entry, if one is possible now.
   *
   * Single-flight per entry: a reconnect, a timer, and a repeated disposal can
   * all arrive together, and they must not become duplicate release storms.
   * Durable entries do not dispatch until their own active row is committed.
   */
  const start = (entry: PendingRelease): void => {
    if (closed || storageBroken || entry.finished || entry.wire !== undefined) return
    if (restoring !== undefined) return
    if (entry.journal === 'uncommitted') return
    if (entry.journal !== 'memory' && storage === undefined) return
    const meta = options.hub.registry.get(entry.nodeId)
    if (meta === undefined) {
      if (entry.journal !== 'memory') {
        // A restored row waits for the same node identity to be admitted.
        return
      }
      // The identity left the registry: there is nothing left to address, and
      // the leases died with the machine that held it.
      options.log(
        `sigil: workspace release for agent ${entry.agent} dropped: ${entry.node} is no longer registered`,
      )
      finish(entry)
      return
    }
    entry.node = meta.name
    if (meta.status !== 'online') return
    entry.attempts += 1
    const wire = attempt(entry).finally(() => {
      if (entry.wire === wire) entry.wire = undefined
      wires.delete(wire)
    })
    entry.wire = wire
    wires.add(wire)
  }

  /** Start every active entry that can make progress now (never awaits them). */
  const startAll = (): void => {
    for (const bucket of pending.values()) {
      for (const entry of bucket.values()) start(entry)
    }
  }

  const release = (agentId: string): Promise<void> => {
    if (closed) return Promise.resolve()
    const running = rounds.get(agentId)
    if (running !== undefined) return running
    const round = runRelease(agentId)
    rounds.set(agentId, round)
    void round.finally(() => {
      if (rounds.get(agentId) === round) rounds.delete(agentId)
    })
    return round
  }

  const runRelease = async (agentId: string): Promise<void> => {
    // A restore must merge stored intents before this disposal can decide what
    // is new and what is already persisted.
    for (let gate = restoring; gate !== undefined; gate = restoring) {
      // oxlint-disable-next-line no-await-in-loop -- The active restore gate can be replaced while we wait for the previous one.
      await gate.promise
    }
    if (closed) return
    if (storageBroken) {
      options.log(
        `sigil: cannot register workspace release for agent ${agentId}: durable storage is unavailable`,
      )
      return
    }
    const bucket = pending.get(agentId) ?? new Map<string, PendingRelease>()
    const created: PendingRelease[] = []
    const pausedByEntry = new Map<PendingRelease, string>()

    // A real disposal is the one event that lifts a paused conflict and lets a
    // fresh release be registered for the same (agent, node) key.
    const pausedBucket = paused.get(agentId)
    if (pausedBucket !== undefined) {
      for (const record of pausedBucket.values()) {
        const existing = bucket.get(record.nodeId)
        if (existing !== undefined) {
          if (existing.finished) continue
          if (existing.journal === 'memory') {
            removePaused(agentId, record.nodeId)
            continue
          }
          existing.journal = 'uncommitted'
          pausedByEntry.set(existing, record.nodeId)
          continue
        }
        const journal: JournalState = storage === undefined ? 'memory' : 'uncommitted'
        const entry = makeEntry(agentId, record.nodeId, record.node, journal)
        bucket.set(record.nodeId, entry)
        created.push(entry)
        if (journal === 'memory') removePaused(agentId, record.nodeId)
        else pausedByEntry.set(entry, record.nodeId)
      }
    }

    // Register every identity the registry holds before the first frame leaves.
    // A replacement Agent that reuses this id is gated on this table, and an
    // offline node is registered too — the disposal cannot ask it now, but the
    // registry outlives the link, so it is asked when it comes back.
    for (const meta of options.hub.registry.list()) {
      if (bucket.has(meta.node_id)) continue
      const journal: JournalState = storage === undefined ? 'memory' : 'uncommitted'
      const entry = makeEntry(agentId, meta.node_id, meta.name, journal)
      bucket.set(meta.node_id, entry)
      created.push(entry)
    }
    if (bucket.size === 0) return
    pending.set(agentId, bucket)

    // Commit every uncommitted entry synchronously; each write publishes its
    // own entry and fences dispatch independently of the other nodes.
    const toCommit = [...bucket.values()].filter(
      (entry) => !entry.finished && entry.journal === 'uncommitted',
    )
    const commits = toCommit.map((entry) => ({
      entry,
      commit: commitEntry(entry).then((ok) => {
        if (!ok) return
        const nodeId = pausedByEntry.get(entry)
        if (nodeId === undefined) return
        removePaused(agentId, nodeId)
        pausedByEntry.delete(entry)
      }),
    }))

    const waits: Promise<void>[] = []
    for (const entry of created) {
      if (entry.journal !== 'memory') continue
      start(entry)
      if (entry.wire !== undefined) waits.push(entry.wire)
    }
    for (const { entry, commit } of commits) {
      waits.push(
        commit.then(() => {
          if (entry.journal !== 'committed' || entry.finished) return undefined
          // The commit already started this entry once; only join its wire so
          // a refusal's backoff timer is not bypassed by a second start.
          return entry.wire ?? Promise.resolve()
        }),
      )
    }
    if (waits.length > 0) await Promise.allSettled(waits)
  }

  const nodeOnline = (nodeId: string): void => {
    if (closed) return
    for (const bucket of pending.values()) {
      const entry = bucket.get(nodeId)
      if (entry === undefined) continue
      if (entry.timer !== undefined) {
        clearTimeout(entry.timer)
        entry.timer = undefined
      }
      // A fresh admission is a fresh chance: the next refusal backs off from
      // the minimum rather than from whatever the last link left behind.
      entry.attempts = 0
      start(entry)
    }
  }

  const onReleased = (
    listener: (nodeId: string, name: string, registration: string) => void,
  ): void => {
    releaseListeners.add(listener)
  }

  const beforeUse = (
    agentId: string,
    node: string,
    signal?: AbortSignal,
    budget = WORKSPACE_RELEASE_DEADLINE_MS,
  ): Promise<void> | undefined => {
    if (closed) return undefined
    // Recheck the alias and restore after every wait, on one absolute deadline.
    function hold(done: Promise<void>, what: string): Promise<void> {
      const deadline = Date.now() + Math.min(budget, WORKSPACE_RELEASE_DEADLINE_MS)
      return waitFor(done, signal, what, deadline).then(() =>
        beforeUse(agentId, node, signal, deadline - Date.now()),
      )
    }
    if (restoring !== undefined) return hold(restoring.promise, 'workspace release recovery')
    if (restoreError !== undefined) {
      return Promise.reject(
        new SigilError('upstream_error', `workspace release recovery failed: ${restoreError}`),
      )
    }
    const meta = options.hub.registry.findByName(node)
    if (meta === undefined) return undefined
    const entry = pending.get(agentId)?.get(meta.node_id)
    if (entry === undefined || entry.finished) {
      // An older journal row must pause, not replay over a pre-mount open.
      if (trackPreMountOpens && meta.status === 'online') {
        preMountOpens.add(releaseKey(agentId, meta.node_id))
      }
      // A replacement Agent's later disposal must start a new round.
      rounds.delete(agentId)
      return undefined
    }
    if (meta.status !== 'online') {
      return Promise.reject(new SigilError('node_offline', `node ${node} is offline`))
    }
    return hold(entry.done, `workspace release for agent ${agentId} on ${node}`)
  }

  const storageUnavailable = (error?: unknown): void => {
    if (closed) return
    storageGeneration += 1
    storage = undefined
    trackPreMountOpens = true
    if (error !== undefined) {
      restoreError = describeError(error)
      storageBroken = true
      options.log(
        `sigil: workspace release storage is unavailable: ${restoreError}; durable releases stay stopped`,
      )
    }
    endRestoreGate()
    if (error === undefined) startAll()
  }

  const attachStorage = (store: DurableReleaseStore): Promise<void> => {
    beginStorageRestore()
    const generation = ++storageGeneration
    const task = runAttach(store, generation)
    attaching = task
    void task.finally(() => {
      if (attaching === task) attaching = undefined
    })
    return task
  }

  const runAttach = async (store: DurableReleaseStore, generation: number): Promise<void> => {
    let loaded: readonly ReleaseRecord[]
    try {
      loaded = store.records()
      if (options.journalMarker !== undefined) {
        requireJournal(options.journalMarker)
        requiresStorage = true
      }
    } catch (error) {
      options.log(`sigil: cannot restore workspace releases: ${describeError(error)}`)
      storageUnavailable(error)
      return
    }
    if (generation !== storageGeneration) return
    if (!closed) {
      storage = store
      storageBroken = false
      restoreError = undefined
    }

    const toCommit = new Set<PendingRelease>()
    const activatedPauses = new Map<PendingRelease, string>()
    const conflictWrites: ConflictPause[] = []

    for (const record of loaded) {
      const meta = options.hub.registry.get(record.nodeId)
      const nodeName = meta?.name ?? record.node
      const existing = pending.get(record.agent)?.get(record.nodeId)
      if (existing !== undefined && !existing.finished) {
        // A disposal in this instance already owes this key; merge the stored
        // row into the same entry (a paused row is activated by that disposal).
        if (closed) continue
        existing.node = nodeName
        removePaused(record.agent, record.nodeId)
        if (record.paused) {
          existing.journal = 'uncommitted'
          toCommit.add(existing)
          activatedPauses.set(existing, record.nodeId)
        } else if (existing.journal === 'memory') {
          existing.journal = 'committed'
        } else if (existing.journal === 'uncommitted') {
          toCommit.add(existing)
        }
        continue
      }
      const key = releaseKey(record.agent, record.nodeId)
      const conflict = trackPreMountOpens && preMountOpens.has(key)
      if (conflict || record.paused) {
        if (conflict && record.paused) {
          // Already paused durably: this marker no longer needs to fence it.
          preMountOpens.delete(key)
        } else if (conflict) {
          conflictWrites.push({
            key,
            record: {
              agent: record.agent,
              nodeId: record.nodeId,
              node: nodeName,
              paused: true,
            },
          })
        }
        if (!closed) addPaused({ agent: record.agent, nodeId: record.nodeId, node: nodeName })
        continue
      }
      if (closed) continue
      const entry = makeEntry(record.agent, record.nodeId, nodeName, 'committed')
      let bucket = pending.get(record.agent)
      if (bucket === undefined) {
        bucket = new Map()
        pending.set(record.agent, bucket)
      }
      bucket.set(record.nodeId, entry)
    }

    // Pending entries created before the domain arrived have no stored row yet.
    if (!closed) {
      for (const bucket of pending.values()) {
        for (const entry of bucket.values()) {
          if (entry.finished) continue
          if (entry.journal === 'memory') entry.journal = 'uncommitted'
          if (entry.journal === 'uncommitted') toCommit.add(entry)
        }
      }
    }

    let failed = false
    // Start every independent write before awaiting any of them. Conflict
    // pauses still drain after shutdown; network dispatch never starts there.
    const pausePromises = conflictWrites.map(({ key, record }) =>
      persistTo(store, record, 'pause conflicting workspace release').then((ok) => {
        if (ok) {
          preMountOpens.delete(key)
        } else {
          failed = true
          if (!closed) restoreError ??= 'could not persist a conflicting release pause'
        }
        return ok
      }),
    )
    const commitPromises = closed
      ? []
      : [...toCommit].map((entry) => {
          const commit = commitEntry(entry, store)
          return commit.then((ok) => {
            if (ok) {
              const nodeId = activatedPauses.get(entry)
              if (nodeId !== undefined) {
                removePaused(entry.agent, nodeId)
                activatedPauses.delete(entry)
              }
            } else {
              failed = true
              if (!closed) restoreError ??= 'could not commit a recalled release record'
            }
            return ok
          })
        })
    await Promise.allSettled([...pausePromises, ...commitPromises])
    if (closed || generation !== storageGeneration) return
    if (failed) {
      endRestoreGate()
      return
    }

    // Persisted state is merged; opens from here on see the real outbox.
    preMountOpens.clear()
    trackPreMountOpens = false
    endRestoreGate()
    startAll()
  }

  const detachStorage = async (): Promise<void> => {
    const current = storage
    const pendingAttach = attaching
    storageGeneration += 1
    storage = undefined
    trackPreMountOpens = true
    endRestoreGate()
    for (const bucket of pending.values()) {
      for (const entry of bucket.values()) {
        if (entry.timer === undefined) continue
        clearTimeout(entry.timer)
        entry.timer = undefined
      }
    }
    // A restore must stop touching the store before the last storage writes
    // finish and the domain is closed. It finishes conflict-pause writes even
    // when the detach raced it.
    if (pendingAttach !== undefined) await Promise.allSettled([pendingAttach])
    for (;;) {
      const writes = [...storageWrites]
      if (writes.length === 0) break
      // oxlint-disable-next-line no-await-in-loop -- A settling write can enqueue more work; drain it before detaching the store.
      await Promise.allSettled(writes)
    }
    current?.detach()
  }

  const settle = async (): Promise<void> => {
    // A new attempt may start while an earlier one settles (a backoff firing, a
    // reconnect), so take another snapshot until nothing is left on the wire.
    for (;;) {
      const current = [...wires, ...storageWrites]
      if (current.length === 0) return
      // oxlint-disable-next-line no-await-in-loop -- Recheck for new attempts and writes once this snapshot settles.
      await Promise.allSettled(current)
    }
  }

  const shutdown = (): void => {
    if (closed) return
    closed = true
    endRestoreGate()
    for (const bucket of pending.values()) {
      for (const entry of bucket.values()) finish(entry)
    }
    pending.clear()
    paused.clear()
    rounds.clear()
  }

  if (options.journalMarker !== undefined) {
    try {
      requiresStorage = journalRequired(options.journalMarker)
      if (requiresStorage) beginStorageRestore()
    } catch (error) {
      storageUnavailable(error)
    }
  }

  return {
    release,
    settle,
    shutdown,
    beforeUse,
    nodeOnline,
    onReleased,
    onUsageReleased(listener) {
      usageListeners.add(listener)
    },
    beginStorageRestore,
    attachStorage,
    storageUnavailable,
    detachStorage,
  }
}

/** Wait for one promise with a caller cancellation and one absolute deadline. */
async function waitFor(
  done: Promise<void>,
  signal: AbortSignal | undefined,
  what: string,
  deadline: number,
): Promise<void> {
  if (signal?.aborted === true)
    throw new SigilError('cancelled', `cancelled while waiting for ${what}`)
  const remaining = deadline - Date.now()
  if (remaining <= 0) {
    throw new SigilError(
      'timeout',
      `${what} is still pending after ${WORKSPACE_RELEASE_DEADLINE_MS}ms`,
    )
  }
  const cancelled = Promise.withResolvers<never>()
  const expired = Promise.withResolvers<never>()
  const onAbort = (): void => {
    cancelled.reject(new SigilError('cancelled', `cancelled while waiting for ${what}`))
  }
  const timer = setTimeout(() => {
    expired.reject(
      new SigilError(
        'timeout',
        `${what} is still pending after ${WORKSPACE_RELEASE_DEADLINE_MS}ms`,
      ),
    )
  }, remaining)
  timer.unref?.()
  signal?.addEventListener('abort', onAbort, { once: true })
  try {
    await Promise.race([done, cancelled.promise, expired.promise])
  } finally {
    // The winner settles the race; the two `never` promises that lost are left
    // pending, and their timer and listener go away so neither can reject into
    // an await nobody holds any more.
    clearTimeout(timer)
    signal?.removeEventListener('abort', onAbort)
  }
}
