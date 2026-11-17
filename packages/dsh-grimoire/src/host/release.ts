import { describeError, isSigilError, METHOD_WORKSPACE_RELEASE, SigilError } from 'sigil'

import type { SigilHub, WorkspaceReleaseResult } from 'sigil'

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
 *
 * A transient refusal is not a lost lease, and there is no second disposal that
 * would retry it for us: the work has to stay in this table until the node
 * accepts it. A fixed short delay would be a poll, so each consecutive refusal
 * doubles the wait up to {@link WORKSPACE_RELEASE_RETRY_MAX_MS}.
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
   * The host workspace mirror is keyed by node identity; a release bypasses the
   * mirroring RPC, so the core needs this fact to stop reporting a name the node
   * already deleted.
   */
  onReleased(listener: (nodeId: string, name: string) => void): void
  /**
   * Wait for every release attempt still on the wire. Safe to call repeatedly.
   *
   * This is the plugin-unload wait, so it observes attempts, not retries: a
   * release parked on an offline node is not going to answer without a plugin
   * that could receive it.
   */
  settle(): Promise<void>
  /**
   * Stop scheduling work because this plugin instance is going away.
   *
   * The hub is closed at the same moment, so no retry could be delivered:
   * pending entries are dropped and their {@link beforeOpen} waiters are
   * released, while attempts already on the wire settle on their own.
   */
  shutdown(): void
  /**
   * Hold one `workspace.open` behind the release a disposed Agent still owes
   * this node.
   *
   * The node keys every lease by the caller's Agent string, so a replacement
   * Agent that reuses a disposed Agent's id would acquire the same holder a
   * stale release is about to drop. Waiting here is what makes the retry safe:
   * the open cannot reach the node before the release it is ordered behind.
   * @param agentId - Agent the open is labelled with.
   * @param node - registry name the request addresses.
   * @param signal - caller cancellation, honoured while waiting.
   * @throws SigilError `node_offline` when the node cannot accept the open
   *   anyway, `cancelled` on caller cancellation, and `timeout` when the
   *   release is still pending after one transport budget.
   */
  beforeOpen(agentId: string, node: string, signal?: AbortSignal): Promise<void>
  /**
   * One node identity was just admitted: retry whatever is parked on it.
   * @param nodeId - node identity the admitted link carries.
   */
  nodeOnline(nodeId: string): void
}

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
  /** Resolves when this entry leaves the table, however it leaves. */
  readonly done: Promise<void>
  readonly resolveDone: () => void
  finished: boolean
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
 * registry no longer holds is dropped instead of being aimed at whoever took
 * the name.
 * @param options - the hub to fan out over and where failures are reported.
 * @returns the releaser the disposal path, the `workspace.open` gate, and the
 *   plugin's teardown share.
 */
export function createAgentWorkspaceReleaser(options: {
  readonly hub: SigilHub
  readonly log: (message: string) => void
}): AgentWorkspaceReleaser {
  /** Every Agent that still owes a release, by Agent id and then node identity. */
  const pending = new Map<string, Map<string, PendingRelease>>()
  /** The disposal round currently being awaited, so a repeat joins it. */
  const rounds = new Map<string, Promise<void>>()
  /** Every attempt on the wire, for {@link settle}. */
  const wires = new Set<Promise<void>>()
  /** Hosts that drop a name once a release reports the workspace closed. */
  const releaseListeners = new Set<(nodeId: string, name: string) => void>()
  let closed = false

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

  /**
   * Whether a refusal may be retried.
   *
   * Only the failures that say nothing about the lease's fate are retried: an
   * unreachable link, a busy or degraded node, a link-level expiry, and an
   * error shape this host cannot classify. `node_unknown` (the registry no
   * longer holds the identity), `ws_unknown`, `unauthorized`, and a bad frame
   * are final — asking again would repeat the same answer forever.
   */
  const transient = (error: unknown): boolean => {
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

  /** Report what one answered release did, keeping each failure visible. */
  const report = (entry: PendingRelease, result: WorkspaceReleaseResult | undefined): void => {
    const rows = result?.workspaces
    if (!Array.isArray(rows)) {
      // A node that answered outside the contract is a failed release, not a
      // second exception thrown at the disposal that is already committed.
      options.log(
        `sigil: workspace release for agent ${entry.agent} got no workspace list from ${entry.node}`,
      )
      return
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
      for (const listener of releaseListeners) {
        try {
          listener(entry.nodeId, row.name)
        } catch (error) {
          options.log(
            `sigil: workspace release mirror update failed for ${entry.node}/${row.name}: ${describeError(error)}`,
          )
        }
      }
    }
  }

  /**
   * Ask again later, doubling from the minimum to the cap.
   *
   * A node that is still online but refused has to be retried from a timer:
   * there is no event for "it is healthy again". Reconnection is an event, and
   * {@link nodeOnline} starts those attempts immediately instead.
   */
  const retryLater = (entry: PendingRelease): void => {
    if (closed || entry.finished || entry.timer !== undefined) return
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
      if (entry.finished) return
      report(entry, result)
      // The answer is the end of this entry: the lease is gone (or the node says
      // why a cleanup could not confirm, which asking again would not change).
      finish(entry)
    } catch (error) {
      if (entry.finished) return
      options.log(
        `sigil: workspace release for agent ${entry.agent} failed on ${entry.node}: ${describeError(error)}${
          transient(error) ? '; retrying' : ''
        }`,
      )
      if (!transient(error)) {
        finish(entry)
        return
      }
      // The hub decides "offline" from the registry, so a retry while it still
      // says online is a race worth a backoff; otherwise the admission event is
      // the next possible attempt and a timer would only poll a known-dead node.
      const meta = options.hub.registry.get(entry.nodeId)
      if (meta === undefined) {
        finish(entry)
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
   */
  const start = (entry: PendingRelease): void => {
    if (closed || entry.finished || entry.wire !== undefined) return
    const meta = options.hub.registry.get(entry.nodeId)
    if (meta === undefined) {
      // The identity left the registry: there is nothing left to address, and
      // the leases died with the machine that held them.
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

  const release = (agentId: string): Promise<void> => {
    if (closed) return Promise.resolve()
    const running = rounds.get(agentId)
    if (running !== undefined) return running
    const bucket = pending.get(agentId) ?? new Map<string, PendingRelease>()
    const created: PendingRelease[] = []
    // Register every identity the registry holds before the first frame leaves.
    // A replacement Agent that reuses this id is gated on this table, and an
    // offline node is registered too — the disposal cannot ask it now, but the
    // registry outlives the link, so it is asked when it comes back.
    for (const meta of options.hub.registry.list()) {
      if (bucket.has(meta.node_id)) continue
      const done = Promise.withResolvers<void>()
      const entry: PendingRelease = {
        agent: agentId,
        nodeId: meta.node_id,
        node: meta.name,
        attempts: 0,
        timer: undefined,
        wire: undefined,
        done: done.promise,
        resolveDone: done.resolve,
        finished: false,
      }
      bucket.set(meta.node_id, entry)
      created.push(entry)
    }
    if (bucket.size === 0) return Promise.resolve()
    pending.set(agentId, bucket)
    const round = Promise.allSettled(
      created.map((entry) => {
        start(entry)
        return entry.wire ?? Promise.resolve()
      }),
    ).then(() => undefined)
    rounds.set(agentId, round)
    void round.finally(() => {
      if (rounds.get(agentId) === round) rounds.delete(agentId)
    })
    return round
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

  const onReleased = (listener: (nodeId: string, name: string) => void): void => {
    releaseListeners.add(listener)
  }

  const beforeOpen = async (agentId: string, node: string, signal?: AbortSignal): Promise<void> => {
    const bucket = pending.get(agentId)
    if (bucket === undefined || bucket.size === 0) return
    const meta = options.hub.registry.findByName(node)
    if (meta === undefined) return
    const entry = bucket.get(meta.node_id)
    if (entry === undefined || entry.finished) return
    if (meta.status !== 'online') {
      // The open could not succeed on an unreachable node either, and waiting
      // for a reconnect would turn a fast refusal into a hung tool call.
      throw new SigilError('node_offline', `node ${node} is offline`)
    }
    await waitFor(entry.done, signal, `workspace release for agent ${agentId} on ${node}`)
  }

  const settle = async (): Promise<void> => {
    // A new attempt may start while an earlier one settles (a backoff firing, a
    // reconnect), so take another snapshot until nothing is left on the wire.
    for (;;) {
      const current = [...wires]
      if (current.length === 0) return
      await Promise.allSettled(current)
    }
  }

  const shutdown = (): void => {
    if (closed) return
    closed = true
    for (const bucket of pending.values()) {
      for (const entry of bucket.values()) finish(entry)
    }
    pending.clear()
    rounds.clear()
  }

  return { release, settle, shutdown, beforeOpen, nodeOnline, onReleased }
}

/** Wait for one promise with a caller cancellation and a finite budget. */
async function waitFor(
  done: Promise<void>,
  signal: AbortSignal | undefined,
  what: string,
): Promise<void> {
  if (signal?.aborted === true)
    throw new SigilError('cancelled', `cancelled while waiting for ${what}`)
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
  }, WORKSPACE_RELEASE_DEADLINE_MS)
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
