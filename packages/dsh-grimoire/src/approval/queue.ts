/**
 * The plugin-scope store of protected changes waiting for a human.
 *
 * A subagent cannot ask the human itself — dsh's approval seam belongs to the
 * root agent's conversation — so a protected mutation it attempts is parked
 * here instead of being retried in a loop. The record is the whole request: the
 * landing action it authorizes (a replayed node call, or a write to the dsh-side
 * storage domain), the target's display address, a preview of what would change,
 * the model's reason, and who asked. Nothing here is durable, and nothing is
 * content: a preview is a description, never a copy of the file, and the reason
 * is one model-authored sentence that the seam (not this store) decides what to
 * do with.
 *
 * Two properties make the queue safe to leave running:
 *
 * - idempotency: the same call — same tool, target, landing action and
 *   requester — hashes to the same key, so repeating it returns the id that is
 *   already pending instead of parking a second copy and injecting a second
 *   notification;
 * - boundedness: at most {@link APPROVAL_PENDING_MAX_PER_AGENT} requests per
 *   requester and a {@link APPROVAL_PENDING_TTL_MS} lifetime, so a model that
 *   discovers a protected path cannot turn the queue into a leak.
 *
 * A record is removed when its owner goes away (the requester or the main agent
 * whose conversation could approve it), when the plugin unloads, when the
 * workspace it belongs to closes, and when it reaches a terminal decision. A
 * timeout is not a decision: the record stays pending, because the human may
 * still answer after the prompt expired.
 */
import { createHash, randomBytes } from 'node:crypto'
import type { ProcessCapability } from 'sigil'

/** How many pending requests one requester may have at once. */
export const APPROVAL_PENDING_MAX_PER_AGENT = 32

/** How long a pending request stays answerable. */
export const APPROVAL_PENDING_TTL_MS = 24 * 60 * 60 * 1000

/** The tools whose protected refusals are routed through this queue. */
export type ApprovalToolName = 'write' | 'edit' | 'delete'

/** Where one parked request stands. */
export type ApprovalState = 'pending' | 'rejected' | 'applied'

/** One protected change waiting for a decision. */
export interface ApprovalRequestRecord {
  /** Opaque request id, the value echoed on the wire as `approval`. */
  readonly id: string
  /** Idempotency key: the same call hashes to the same value. */
  readonly key: string
  /** The tool that was refused. */
  readonly tool: ApprovalToolName
  /** The landing action an approval authorizes, and the only thing it authorizes. */
  readonly apply: Apply
  /** The `res://fs` or `res://global` address the model wrote. */
  readonly displayPath: string
  /** Canonical target the node or the global layer named, or {@link displayPath}. */
  readonly canonicalPath: string
  /** What the change would do, in the refused tool's own vocabulary. */
  readonly preview: unknown
  /** The model's justification; required, never persisted elsewhere. */
  readonly reason: string
  /** Agent that made the refused call. */
  readonly requesterAgentId: string
  /** Root agent whose conversation can answer for it. */
  readonly mainAgentId?: string
  /** This record's state; always `pending` while it is stored. */
  readonly state: ApprovalState
  /** When the request was parked, in epoch milliseconds. */
  readonly createdAt: number
}

/**
 * The two landing actions one approval can authorize.
 *
 * There is no third: host files are not writable through this plugin, and a
 * global-layer file *is* a domain record. Keeping the action in the record is
 * what makes `forward` replay exactly what the human saw, with no second
 * interpretation of the original call.
 */
export type Apply = NodeFsApply | DomainApply

/** A change replayed on the node that refused it. */
export interface NodeFsApply {
  /** Discriminator: the change is a call on a node's own filesystem. */
  readonly kind: 'node-fs'
  /** Registry alias of the node the change targets. */
  readonly node: string
  /** Stable node identity, used to find the live link when the request is applied. */
  readonly nodeId?: string
  /** Wire method the parked request will re-issue, e.g. `fs.write`. */
  readonly method: string
  /** Exact wire parameters, without an `approval` field. */
  readonly params: unknown
  /** Grant roots the original call was authorized against. */
  readonly grantRoots: readonly string[]
  /** Process capabilities that travelled with the original call. */
  readonly grantCapabilities: readonly ProcessCapability[]
}

/** A write or removal on the dsh-side global layer's storage domain. */
export interface DomainApply {
  /** Discriminator: the change is a domain record write, not a node call. */
  readonly kind: 'domain'
  /** Storage domain the records live in; `grimoire_files` today. */
  readonly domain: string
  /** What the apply does to {@link keys}. */
  readonly op: 'write' | 'remove'
  /** The keys this apply touches: exactly one for a write, the bounded list for a removal. */
  readonly keys: readonly string[]
  /** Complete new body for `op: 'write'`; absent for a removal. */
  readonly value?: string
  /**
   * Version the write is held to: `undefined` is unconditional, `null` requires
   * the key to be absent, and a string requires exactly that current version.
   */
  readonly ifVersion?: string | null
}

/** Everything one park operation needs. */
export interface ApprovalRequestInput {
  readonly tool: ApprovalToolName
  readonly apply: Apply
  readonly displayPath: string
  readonly canonicalPath: string
  readonly preview: unknown
  readonly reason: string
  readonly requesterAgentId: string
  readonly mainAgentId?: string
}

/** The outcome of parking one request. */
export interface ApprovalEnqueueResult {
  /** The record that is pending now: the existing one, or the new one. */
  readonly record: ApprovalRequestRecord
  /** Whether this call created it; false means an identical request already was. */
  readonly created: boolean
}

/** Clock and bounds, injectable so a test does not have to wait one out. */
export interface ApprovalQueueOptions {
  /** Current time in epoch milliseconds; defaults to `Date.now`. */
  readonly now?: () => number
  /** Maximum pending requests per requester. */
  readonly maxPerAgent?: number
  /** Pending lifetime in milliseconds. */
  readonly ttlMs?: number
}

/** Whether a value is a non-null, non-array object. */
function isRecordObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Serialize one parameter object for the idempotency key.
 *
 * The key must distinguish requests that would do different things, so the
 * serialization is the exact JSON the wire would carry. A value that cannot be
 * serialized falls back to its string form rather than throwing: the key only
 * has to be stable for one process, and this side built the parameters itself.
 *
 * @param params - the wire parameters of the refused call.
 * @returns one stable string for hashing.
 */
function paramsKey(params: unknown): string {
  try {
    return JSON.stringify(params) ?? String(params)
  } catch {
    return String(params)
  }
}

/**
 * The idempotency key of one request.
 *
 * Everything that would change what the queued call does is included, and the
 * requesting agent is included so two agents asking for the same change are two
 * requests: one may be approved while the other is not, and each belongs to its
 * own conversation.
 *
 * The node identity is deliberately *not* in the key: a node that reconnects with
 * a new `nodeId` is the same target, and the pending request must still be the
 * one the model is told about. The same call hashes the same way before and
 * after that reconnect.
 *
 * @param input - the request being parked.
 * @returns hex SHA-256 of the canonical tuple.
 */
export function requestKey(input: ApprovalRequestInput): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        input.tool,
        input.displayPath,
        applyKey(input.apply),
        input.requesterAgentId,
      ]),
    )
    .digest('hex')
}

/** The landing action, as the part of a request that decides what would happen. */
function applyKey(apply: Apply): string {
  return apply.kind === 'node-fs'
    ? JSON.stringify([apply.kind, apply.node, paramsKey(apply.params)])
    : JSON.stringify([
        apply.kind,
        apply.domain,
        apply.op,
        apply.keys,
        apply.value ?? null,
        apply.ifVersion ?? null,
      ])
}

/** A copy of the landing action, so the record owns its own lists. */
function snapshotApply(apply: Apply): Apply {
  return apply.kind === 'node-fs'
    ? {
        ...apply,
        grantRoots: [...apply.grantRoots],
        grantCapabilities: [...apply.grantCapabilities],
      }
    : { ...apply, keys: [...apply.keys] }
}

/** A request's workspace, when it was addressed through one. */
function workspaceOf(record: ApprovalRequestRecord): string | undefined {
  if (record.apply.kind !== 'node-fs') return undefined
  const params = record.apply.params
  if (!isRecordObject(params)) return undefined
  const workspace = params.workspace
  return typeof workspace === 'string' ? workspace : undefined
}

/** The in-memory queue. One instance lives for the plugin's whole lifetime. */
export class ApprovalQueue {
  readonly #records = new Map<string, ApprovalRequestRecord>()
  /** Key → id, for the pending record that currently claims that key. */
  readonly #byKey = new Map<string, string>()
  readonly #now: () => number
  readonly #maxPerAgent: number
  readonly #ttlMs: number

  constructor(options: ApprovalQueueOptions = {}) {
    this.#now = options.now ?? Date.now
    this.#maxPerAgent = options.maxPerAgent ?? APPROVAL_PENDING_MAX_PER_AGENT
    this.#ttlMs = options.ttlMs ?? APPROVAL_PENDING_TTL_MS
  }

  /** How many requests are pending right now, after pruning expired ones. */
  get size(): number {
    this.#prune()
    return this.#records.size
  }

  /**
   * Park one request, or return the identical one already pending.
   *
   * @param input - the refused call.
   * @returns the pending record and whether this call created it.
   */
  enqueue(input: ApprovalRequestInput): ApprovalEnqueueResult {
    this.#prune()
    const key = requestKey(input)
    const existingId = this.#byKey.get(key)
    if (existingId !== undefined) {
      const existing = this.#records.get(existingId)
      if (existing !== undefined) return { record: existing, created: false }
      this.#byKey.delete(key)
    }
    this.#evictOldest(input.requesterAgentId)
    const id = this.#freshId()
    const record: ApprovalRequestRecord = {
      id,
      key,
      tool: input.tool,
      apply: snapshotApply(input.apply),
      displayPath: input.displayPath,
      canonicalPath: input.canonicalPath,
      preview: input.preview,
      reason: input.reason,
      requesterAgentId: input.requesterAgentId,
      ...(input.mainAgentId === undefined ? {} : { mainAgentId: input.mainAgentId }),
      state: 'pending',
      createdAt: this.#now(),
    }
    this.#records.set(id, record)
    this.#byKey.set(key, id)
    return { record, created: true }
  }

  /** One pending request by id, or undefined when it is gone or decided. */
  get(id: string): ApprovalRequestRecord | undefined {
    this.#prune()
    return this.#records.get(id)
  }

  /**
   * Pending requests one main agent can decide.
   *
   * Ordered oldest first, which is the order a human would want to answer them
   * in.
   */
  list(mainAgentId: string): readonly ApprovalRequestRecord[] {
    this.#prune()
    return [...this.#records.values()]
      .filter((record) => record.mainAgentId === mainAgentId)
      .sort((a, b) => a.createdAt - b.createdAt)
  }

  /** Every pending request, for diagnostics and tests. */
  all(): readonly ApprovalRequestRecord[] {
    this.#prune()
    return [...this.#records.values()]
  }

  /** How many requests one requester has pending. */
  pendingCount(requesterAgentId: string): number {
    this.#prune()
    let count = 0
    for (const record of this.#records.values()) {
      if (record.requesterAgentId === requesterAgentId) count += 1
    }
    return count
  }

  /**
   * Mark one request rejected and forget it.
   *
   * @param id - the request to reject.
   * @returns the record that was rejected, or undefined when nothing was pending.
   */
  reject(id: string): ApprovalRequestRecord | undefined {
    return this.#take(id)
  }

  /**
   * Mark one request applied and forget it.
   *
   * @param id - the request that was applied.
   * @returns the record that was applied, or undefined when nothing was pending.
   */
  markApplied(id: string): ApprovalRequestRecord | undefined {
    return this.#take(id)
  }

  /**
   * Drop every request that belongs to one agent, as requester or decision
   * maker.
   *
   * Called when an agent is disposed: a later agent reusing the id must not
   * inherit a request it never made and cannot see.
   *
   * @param agentId - the disposed agent.
   * @returns the records that were dropped.
   */
  discardAgent(agentId: string): readonly ApprovalRequestRecord[] {
    const dropped: ApprovalRequestRecord[] = []
    for (const record of this.#records.values()) {
      if (record.requesterAgentId === agentId || record.mainAgentId === agentId) {
        dropped.push(record)
      }
    }
    for (const record of dropped) this.#forget(record.id)
    return dropped
  }

  /**
   * Drop every pending request for one node, or one workspace on it.
   *
   * A closed workspace can no longer be the target of an approved change, and a
   * request naming it would fail only after the human answered. Passing no
   * workspace drops every request for the node.
   *
   * @param node - registry alias of the node.
   * @param workspace - workspace name, when the discard is scoped to one.
   * @returns the records that were dropped.
   */
  discard(node: string, workspace?: string): readonly ApprovalRequestRecord[] {
    const dropped: ApprovalRequestRecord[] = []
    for (const record of this.#records.values()) {
      // A domain record belongs to the dsh-side global layer, not to any node, so
      // closing a node's workspace cannot invalidate it.
      if (record.apply.kind !== 'node-fs' || record.apply.node !== node) continue
      if (workspace !== undefined && workspaceOf(record) !== workspace) continue
      dropped.push(record)
    }
    for (const record of dropped) this.#forget(record.id)
    return dropped
  }

  /** Forget every request; the plugin is unloading. */
  dispose(): void {
    this.#records.clear()
    this.#byKey.clear()
  }

  /** Remove one pending record and its key claim. */
  #take(id: string): ApprovalRequestRecord | undefined {
    this.#prune()
    const record = this.#records.get(id)
    if (record === undefined) return undefined
    this.#forget(id)
    return record
  }

  /** Remove one record by id. */
  #forget(id: string): void {
    const record = this.#records.get(id)
    if (record === undefined) return
    this.#records.delete(id)
    if (this.#byKey.get(record.key) === id) this.#byKey.delete(record.key)
  }

  /** Drop every request older than the pending lifetime. */
  #prune(): void {
    const cutoff = this.#now() - this.#ttlMs
    for (const record of this.#records.values()) {
      if (record.createdAt <= cutoff) this.#forget(record.id)
    }
  }

  /** Keep one requester at the bound by dropping its oldest pending requests. */
  #evictOldest(requesterAgentId: string): void {
    const owned = [...this.#records.values()]
      .filter((record) => record.requesterAgentId === requesterAgentId)
      .sort((a, b) => a.createdAt - b.createdAt)
    for (const record of owned.slice(0, Math.max(0, owned.length - this.#maxPerAgent + 1))) {
      this.#forget(record.id)
    }
  }

  /** One id no stored record claims: 96 random bits, base64url, never parsed. */
  #freshId(): string {
    let id = randomBytes(12).toString('base64url')
    while (this.#records.has(id)) id = randomBytes(12).toString('base64url')
    return id
  }
}
