/**
 * In-memory node registry: the addressable state of every node this plugin has
 * ever admitted, keyed by `node_id` for identity and by registry `name` for
 * addressing.
 *
 * The registry is pure data. It owns no sockets, so online/offline transitions
 * are explicit calls the link makes — which is exactly what makes the
 * transition rules testable without a WebSocket anywhere in sight.
 *
 * Naming policy: a name has at most one record. An ONLINE holder keeps it and a
 * different `node_id` offering the same name is refused (the link closes 4007).
 * The same `node_id` reconnecting takes its own record over: the new connection
 * wins immediately and the old socket is closed 4003, which is the only way a
 * restarted or re-dialled node can come back without a manual registry edit. An
 * OFFLINE record is replaced when a different node asks for its name: the dead
 * record's name claim is stale metadata, and keeping both would make
 * `res://node/<name>` ambiguous.
 *
 * Every admission carries a generation number. Registry mutations are fenced by
 * it, so a link that was already replaced cannot mark its successor offline or
 * rewrite its `last_seen` when its own socket finally closes — the stale-close
 * case is decided here, by data, not by the order socket events happen to run.
 */
import type { Hello, NodeMeta } from './protocol.gen.js'
import { nodeNameMatcher } from './res-path.js'

/** The subset of a `hello` frame that becomes registry metadata. */
export type NodeIdentity = Pick<
  Hello,
  'node_id' | 'name' | 'os' | 'arch' | 'capabilities' | 'shells'
>

/** Outcome of admitting one handshaken node. */
export type AdmitResult =
  | {
      readonly ok: true
      readonly meta: NodeMeta
      /** Fencing token of this admission; older tokens can no longer mutate the record. */
      readonly generation: number
    }
  | { readonly ok: false; readonly reason: 'name_conflict' }

interface NodeRecord {
  identity: NodeIdentity
  status: 'online' | 'offline'
  lastSeen: string
  generation: number
}

/** Copy one record into the meta shape the tool returns. */
function snapshot(record: NodeRecord): NodeMeta {
  const { identity } = record
  return {
    node_id: identity.node_id,
    name: identity.name,
    os: identity.os,
    arch: identity.arch,
    status: record.status,
    capabilities: [...identity.capabilities],
    shells: { ...identity.shells },
    last_seen: record.lastSeen,
  }
}

/** Registry of admitted nodes, by id and by name. */
export class NodeRegistry {
  readonly #byId = new Map<string, NodeRecord>()
  readonly #byName = new Map<string, NodeRecord>()
  /** Monotonic admission counter; the fence every later mutation must present. */
  #generations = 0

  /**
   * Admit a node that has completed the handshake.
   *
   * The same `node_id` reconnecting replaces its own record in place: that is
   * the normal reconnect of a restarted node, and the previous link keeps the
   * generation it was admitted with, so it can no longer touch this one.
   * @param identity - registry fields from its `hello` frame.
   * @param at - instant of admission, recorded as `last_seen`.
   * @returns the new metadata and its fence, or the conflict reason.
   */
  admit(identity: NodeIdentity, at: Date): AdmitResult {
    const existing = this.#byId.get(identity.node_id)
    const owner = this.#byName.get(identity.name)
    // Only an online record held by a *different* node identity blocks the name.
    if (owner !== undefined && owner !== existing && owner.status === 'online') {
      return { ok: false, reason: 'name_conflict' }
    }
    if (existing !== undefined) this.#forget(existing)
    if (owner !== undefined && owner !== existing) this.#forget(owner)
    const record: NodeRecord = {
      identity: {
        ...identity,
        capabilities: [...identity.capabilities],
        shells: { ...identity.shells },
      },
      status: 'online',
      lastSeen: at.toISOString(),
      generation: ++this.#generations,
    }
    this.#byId.set(record.identity.node_id, record)
    this.#byName.set(record.identity.name, record)
    return { ok: true, meta: snapshot(record), generation: record.generation }
  }

  /**
   * Mark a node offline, keeping its metadata addressable.
   * @param nodeId - node identity.
   * @param generation - fence from the admission of the link reporting it.
   * @param at - instant of the transition, recorded as `last_seen`.
   * @returns whether a live record under that fence changed state.
   */
  markOffline(nodeId: string, generation: number, at: Date): boolean {
    const record = this.#fenced(nodeId, generation)
    if (record === undefined || record.status === 'offline') return false
    record.status = 'offline'
    record.lastSeen = at.toISOString()
    return true
  }

  /**
   * Refresh `last_seen` for a node that just showed a sign of life.
   * @param nodeId - node identity.
   * @param generation - fence from the admission of the link that saw it.
   * @param at - instant of the observation.
   * @returns whether the observing link still owns the record.
   */
  touch(nodeId: string, generation: number, at: Date): boolean {
    const record = this.#fenced(nodeId, generation)
    if (record === undefined) return false
    record.lastSeen = at.toISOString()
    return true
  }

  /** The record, but only while it still belongs to the presented admission. */
  #fenced(nodeId: string, generation: number): NodeRecord | undefined {
    const record = this.#byId.get(nodeId)
    return record === undefined || record.generation !== generation ? undefined : record
  }

  /** Metadata for one `node_id`. */
  get(nodeId: string): NodeMeta | undefined {
    const record = this.#byId.get(nodeId)
    return record === undefined ? undefined : snapshot(record)
  }

  /** Metadata for the record holding one registry name. */
  findByName(name: string): NodeMeta | undefined {
    const record = this.#byName.get(name)
    return record === undefined ? undefined : snapshot(record)
  }

  /**
   * Every record, online and offline, ordered by name.
   * @param glob - optional name glob; omitted selects everything.
   */
  list(glob?: string): NodeMeta[] {
    const matches = glob === undefined ? undefined : nodeNameMatcher(glob)
    return [...this.#byName.values()]
      .filter((record) => matches === undefined || matches(record.identity.name))
      .sort((left, right) =>
        left.identity.name < right.identity.name
          ? -1
          : left.identity.name > right.identity.name
            ? 1
            : 0,
      )
      .map((record) => snapshot(record))
  }

  /** Drop a record from both indexes. */
  #forget(record: NodeRecord): void {
    if (this.#byId.get(record.identity.node_id) === record) {
      this.#byId.delete(record.identity.node_id)
    }
    if (this.#byName.get(record.identity.name) === record) {
      this.#byName.delete(record.identity.name)
    }
  }
}
