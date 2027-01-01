import { isNodeAlias, nodeNameMatcher } from '#sigil/names'
import { MAX_DESCRIPTION_SUMMARY_BYTES } from '#sigil/protocol.gen'

import type { Hello, NodeMeta, ResultRetention } from '#sigil/protocol.gen'

/**
 * The subset of a `hello` frame that becomes registry metadata.
 *
 * `agents_root` rides along because it is the only fact that addresses the
 * node's own agent tier — the agent-state root plus `AGENTS.md` and `skills/` —
 * and it is optional on the wire: a platform without a writable agent state
 * simply has no node tier, and the registry must be able to say so rather than
 * invent a path. It is deliberately not part of {@link snapshot}: node metadata
 * is the frozen protocol shape, and a node's state root is an address, not a
 * listing field.
 *
 * `result_retention` rides along for the same reason: it is the node's own
 * result-store policy, read through {@link NodeRegistry.resultRetention} while
 * the identity is live, never a `node_info` field.
 */
export type NodeIdentity = Pick<
  Hello,
  | 'node_id'
  | 'name'
  | 'os'
  | 'arch'
  | 'capabilities'
  | 'shells'
  | 'default_workdir'
  | 'shell_limits'
  | 'description'
  | 'machine'
  | 'agents_root'
  | 'result_retention'
>

/**
 * An offline record that an admission superseded, because it held the same
 * registry name.
 *
 * The record itself is gone by the time this is returned — the name points at
 * the new node — so the fact that a *different* node used to answer to that
 * name survives only here. An observer that dropped the old name's address from
 * its own state, or that has to announce the swap, reads it from this value.
 */
export interface NodeReplacement {
  /** Registry name whose offline holder was dropped. */
  name: string
  /** `node_id` of the offline holder that lost the name. */
  previousNodeId: string
  /** `node_id` of the node that holds the name now. */
  nodeId: string
}

/** Outcome of admitting one handshaken node. */
export type AdmitResult =
  | {
      readonly ok: true
      readonly meta: NodeMeta
      /** Fencing token of this admission; older tokens can no longer mutate the record. */
      readonly generation: number
      /** Present only when this admission displaced an offline holder of its name. */
      readonly replacement?: NodeReplacement
    }
  | { readonly ok: false; readonly reason: 'name_conflict' | 'invalid_name' }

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
    description_summary: summary(identity.description),
    machine: identity.machine,
  }
}

/**
 * Project a node description into the one line a list row carries.
 *
 * A list of nodes must stay one line per node, so the row keeps the first
 * non-empty line, trimmed, bounded by {@link MAX_DESCRIPTION_SUMMARY_BYTES} UTF-8
 * bytes; the registry keeps the whole `hello.description`, and the `node` tool
 * answers from it, not from a listing field.
 * Truncation walks code points, so a multi-byte character is never cut in half —
 * the row is text, and a broken sequence would render as a replacement character
 * that is not in the node's notes.
 *
 * @param description - the node's notes text from its `hello`.
 * @returns the summary line, or `""` when the node configured no text.
 */
function summary(description: string): string {
  // `String#trim` decides what "empty" means, so a line of spaces, tabs, CRs,
  // NBSP or a BOM prefix is not the first line the row keeps.
  for (const line of description.split('\n')) {
    const candidate = line.trim()
    if (candidate.length === 0) continue
    if (Buffer.byteLength(candidate, 'utf8') <= MAX_DESCRIPTION_SUMMARY_BYTES) return candidate
    let bytes = 0
    let end = 0
    for (const char of candidate) {
      const size = Buffer.byteLength(char, 'utf8')
      if (bytes + size > MAX_DESCRIPTION_SUMMARY_BYTES) break
      bytes += size
      end += char.length
    }
    return candidate.slice(0, end)
  }
  return ''
}

/**
 * The offline holder of the name this admission takes, if it takes one from
 * anybody.
 *
 * A name can only be taken from a record that is both offline and held by a
 * different `node_id`: an online holder is a conflict, and the same `node_id`
 * is a reconnect or a rename rather than a replacement.
 *
 * @param owner - record currently holding the requested name, if any.
 * @param existing - record currently holding the requesting `node_id`, if any.
 * @param identity - the identity being admitted.
 * @returns the displaced holder, or `undefined` when nobody was displaced.
 */
function displaced(
  owner: NodeRecord | undefined,
  existing: NodeRecord | undefined,
  identity: NodeIdentity,
): NodeReplacement | undefined {
  // The same record is a reconnect or a rename: it displaces nobody.
  if (owner === undefined || owner === existing) return undefined
  if (owner.status !== 'offline' || owner.identity.node_id === identity.node_id) return undefined
  return {
    name: identity.name,
    previousNodeId: owner.identity.node_id,
    nodeId: identity.node_id,
  }
}

/**
 * Registry of admitted nodes, by id and by name.
 *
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
 * the node alias ambiguous. That swap is reported as a `replacement` fact
 * on the successful admission, because the displaced `node_id` is unrecoverable
 * once the name points at its successor.
 *
 * Every admission carries a generation number. Registry mutations are fenced by
 * it, so a link that was already replaced cannot mark its successor offline or
 * rewrite its `last_seen` when its own socket finally closes — the stale-close
 * case is decided here, by data, not by the order socket events happen to run.
 */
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
   * @returns the new metadata and its fence — plus the displaced offline holder
   * of the name, if this admission took the name from one — or the conflict
   * reason.
   */
  admit(identity: NodeIdentity, at: Date): AdmitResult {
    if (!isNodeAlias(identity.name)) {
      return { ok: false, reason: 'invalid_name' }
    }
    const existing = this.#byId.get(identity.node_id)
    const owner = this.#byName.get(identity.name)
    // Only an online record held by a *different* node identity blocks the name.
    if (owner !== undefined && owner !== existing && owner.status === 'online') {
      return { ok: false, reason: 'name_conflict' }
    }
    // Read the fact while the record is still here: once `#forget` runs, the
    // name points at the successor and the previous holder's id is gone.
    const replacement = displaced(owner, existing, identity)
    if (existing !== undefined) this.#forget(existing)
    if (owner !== undefined && owner !== existing) this.#forget(owner)
    const record: NodeRecord = {
      identity: {
        ...identity,
        capabilities: [...identity.capabilities],
        shells: { ...identity.shells },
        ...(identity.shell_limits ? { shell_limits: { ...identity.shell_limits } } : {}),
        ...(identity.result_retention === undefined
          ? {}
          : { result_retention: { ...identity.result_retention } }),
      },
      status: 'online',
      lastSeen: at.toISOString(),
      generation: ++this.#generations,
    }
    this.#byId.set(record.identity.node_id, record)
    this.#byName.set(record.identity.name, record)
    const admission = {
      ok: true as const,
      meta: snapshot(record),
      generation: record.generation,
    }
    return replacement === undefined ? admission : { ...admission, replacement }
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

  /** A reconnect changes this fence even if both the node and its store are unchanged. */
  onlineGeneration(nodeId: string): number | undefined {
    const record = this.#byId.get(nodeId)
    return record?.status === 'online' ? record.generation : undefined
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
   * The full description text of the record holding one registry name.
   *
   * This is the full description body behind the node alias, and the
   * reason the registry keeps the whole `hello` rather than only its summary:
   * the text is read from what the handshake carried, without a round trip, so
   * an offline node still answers with the notes it published when it last
   * connected.
   *
   * @param name - registry name.
   * @returns the node's description, or undefined when no record holds the name.
   */
  description(name: string): string | undefined {
    return this.#byName.get(name)?.identity.description
  }

  /**
   * The absolute agent-state root one node reported, if it reported one.
   *
   * This is the only thing that addresses the node tier
   * (the agent-state root's `AGENTS.md` and its `skills/` index), so
   * an absent value means that tier does not exist on that platform — not that
   * the root is somewhere this side could guess. It is read from the admitted
   * identity, so an offline record still answers with what it last published.
   *
   * @param nodeId - node identity the fact belongs to.
   * @returns the target-native absolute path, or undefined when the node has none.
   */
  agentsRoot(nodeId: string): string | undefined {
    return this.#byId.get(nodeId)?.identity.agents_root
  }

  /** Advertised policy, not an authorization decision. Do not expose binary paths. */
  shellFacts(nodeId: string) {
    const identity = this.#byId.get(nodeId)?.identity
    if (!identity) return undefined
    const shells = Object.keys(identity.shells).filter((name) => identity.shells[name]?.available)
    shells.sort()
    return {
      defaultWorkdir: identity.default_workdir,
      shellLimits: identity.shell_limits && { ...identity.shell_limits },
      shells,
    }
  }

  /**
   * The result-store retention policy one live node advertised in `hello`.
   *
   * Only an online record answers: a node's retention governs results it is
   * currently producing, and an offline or unknown identity has no live policy
   * to apply. The value is a copy, so a caller cannot rewrite registry state.
   *
   * @param nodeId - node identity the policy belongs to.
   * @returns the advertised limits, or undefined when unknown, offline, or absent.
   */
  resultRetention(nodeId: string): ResultRetention | undefined {
    const record = this.#byId.get(nodeId)
    if (record === undefined || record.status !== 'online') return undefined
    const retention = record.identity.result_retention
    return retention === undefined ? undefined : { ...retention }
  }

  /**
   * Every record, online and offline, ordered by name.
   * @param glob - optional name glob; omitted selects everything.
   */
  list(glob?: string): NodeMeta[] {
    const matches = glob === undefined ? undefined : nodeNameMatcher(glob)
    const records = [...this.#byName.values()].filter(
      (record) => matches === undefined || matches(record.identity.name),
    )
    records.sort((left, right) =>
      left.identity.name < right.identity.name
        ? -1
        : left.identity.name > right.identity.name
          ? 1
          : 0,
    )
    return records.map((record) => snapshot(record))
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
