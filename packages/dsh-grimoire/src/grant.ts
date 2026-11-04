/**
 * Per-Agent node grants: which nodes one Agent may address, and under which
 * path roots.
 *
 * A grant is declarative scope, not a cursor. It is chosen when the Agent is
 * created — by the deployment's `grants` table keyed by Agent preset or
 * identity — and it never changes while that Agent lives. Nothing here remembers
 * a previous call, an `open`ed workspace, or the last node an Agent happened to
 * use: a request is judged against the grant alone, so a node that was never
 * granted cannot become reachable by using it once.
 *
 * The table is read here and nowhere else. This module decides only whether an
 * Agent may address a node and which roots travel with that decision; weaved
 * canonicalizes the target, checks the grant roots first, and then applies its
 * own `deny_roots`. A denial raised here means the request never reaches the
 * wire at all.
 *
 * Path containment in {@link narrowGrant} is lexical on purpose. It compares
 * declared roots with declared roots, never a target with a root: only the node
 * can resolve what a path means (symlinks, case folding, drive-relative names),
 * so a lexical check is used solely to keep a subagent's declared grant inside
 * its parent's, and the node remains the enforcement boundary for real targets.
 * Parent segments are refused in both root sets, so lexical prefix comparison
 * cannot be widened by `/srv/proj/../etc`.
 */
import { SigilError } from 'sigil'
import type { ProcessCapability } from 'sigil'

/**
 * One node and the roots an Agent may reach on it.
 *
 * A node name is the registry alias the model already writes in
 * `res://fs/<node>/...`, not a `node_id`: a grant names a deployment slot, so a
 * reinstall under the same alias keeps the grant and a renamed node does not
 * inherit it.
 */
export interface GrantNode {
  /** Registry name of the granted node. */
  readonly name: string
  /**
   * Absolute path roots granted on that node, in the node's own spelling.
   *
   * Weaved canonicalizes both the root and the target before comparing, so this
   * side does not normalize them beyond rejecting values that cannot be a root:
   * relative paths, and any root spelling a `..` segment. An empty list grants
   * no path on the node, while the node itself remains addressable by name for
   * actions that take no path (`list`, `status`, `close`, `mcp.*`, `call`).
   */
  readonly roots: readonly string[]
  /**
   * Process-start capabilities granted on that node. Path roots never imply
   * these: a grant that can read and write a directory still cannot start a
   * shell, language server, or MCP server unless the capability is named here.
   * Omitted means none.
   */
  readonly capabilities?: readonly ProcessCapability[]
}

/** The nodes one Agent may reach, and the roots within each. */
export interface Grant {
  readonly nodes: readonly GrantNode[]
}

/**
 * Grants by Agent key, plus the `default` entry used by an Agent that has no
 * keyed grant.
 *
 * Keys are compared against an Agent's preset name first and its id second. A
 * preset entry therefore covers every Agent composed from it; only an Agent
 * with no preset entry can be keyed individually by id. The value is plain
 * data: it is configuration, never mutable state.
 */
export type GrantTable = Readonly<Record<string, Grant>>

/**
 * The narrow Agent face grant resolution needs.
 *
 * A live dsh `Agent` satisfies this structurally: the session header carries the
 * preset name and the durable `parentSession`, while `ctx.agents.get` resolves
 * that parent link to a live subject. Tests may pass `parentAgent` directly.
 */
export interface GrantSubject {
  /** Session-backed Agent identity; the second lookup key. */
  readonly id: string
  /** Live parent Agent, when the caller can supply it directly. */
  readonly parentAgent?: GrantSubject
  /** Agent-scoped context, used to resolve a durable parent session. */
  readonly ctx?: unknown
  /** The live session, when this subject has one. */
  readonly session?: {
    readonly header?: {
      /** Preset this Agent was created from, the preferred lookup key. */
      readonly agentPreset?: string
      /** Durable parent session, when this Agent is a subagent. */
      readonly parentSession?: string
      /** Session origin, distinguishing a fork from a subagent. */
      readonly origin?: string
      /** Delegation depth, also marks a subagent session. */
      readonly delegationDepth?: number
    }
  }
}

/** Whether a path spells any parent directory segment. */
function hasParentSegment(value: string): boolean {
  return value.split(/[\\/]/).some((segment) => segment === '..')
}

/** Whether a value has the shape of one absolute path root. */
function isAbsoluteRoot(value: string): boolean {
  if (value.length === 0 || hasParentSegment(value)) return false
  // POSIX or UNC.
  if (value.startsWith('/') || value.startsWith('\\')) return true
  // Windows drive-absolute; a bare `C:` is drive-relative and is not a root.
  return /^[A-Za-z]:[/\\]/.test(value)
}

/**
 * Validate one grant body and return its immutable projection.
 *
 * Anything malformed yields `undefined`, which every caller reads as "no
 * grant" — never as a wider one. Duplicate node names are refused rather than
 * merged: two entries for one node are an ambiguous declaration, and merging
 * them would silently widen the set of roots.
 *
 * @param value - runtime value from config or Agent options.
 * @returns the validated grant, or `undefined` when it is not one.
 */
export function asGrant(value: unknown): Grant | undefined {
  if (typeof value !== 'object' || value === null || !('nodes' in value)) return undefined
  const nodes = value.nodes
  if (!Array.isArray(nodes)) return undefined
  const seen = new Set<string>()
  const accepted: GrantNode[] = []
  for (const node of nodes as readonly unknown[]) {
    if (typeof node !== 'object' || node === null) return undefined
    if (!('name' in node) || !('roots' in node)) return undefined
    const { name, roots } = node
    if (typeof name !== 'string' || name.length === 0) return undefined
    if (!Array.isArray(roots)) return undefined
    if (seen.has(name)) return undefined
    const acceptedRoots: string[] = []
    for (const root of roots as readonly unknown[]) {
      if (typeof root !== 'string' || !isAbsoluteRoot(root)) return undefined
      if (!acceptedRoots.includes(root)) acceptedRoots.push(root)
    }
    const declaredCapabilities = 'capabilities' in node ? node.capabilities : []
    if (!Array.isArray(declaredCapabilities)) return undefined
    if (
      !declaredCapabilities.every(
        (capability) => capability === 'shell' || capability === 'lsp' || capability === 'mcp',
      )
    ) {
      return undefined
    }
    seen.add(name)
    accepted.push({
      name,
      roots: acceptedRoots,
      ...(declaredCapabilities.length === 0
        ? {}
        : { capabilities: [...new Set(declaredCapabilities as readonly ProcessCapability[])] }),
    })
  }
  return { nodes: accepted }
}

/** One keyed table entry, validated as a whole. */
function tableGrant(grants: GrantTable, key: string | undefined): Grant | undefined {
  if (key === undefined) return undefined
  const entry = grants[key]
  return entry === undefined ? undefined : asGrant(entry)
}

/** One Agent's table lookup before the parent intersection. */
interface GrantChoice {
  /** The entry's projection, or undefined when absent or malformed. */
  readonly grant: Grant | undefined
  /** Whether a preset or id key existed, even if malformed. */
  readonly keyed: boolean
}

/**
 * Resolve one Agent's own table entry, without considering its parent.
 *
 * @param agent - live Agent or a minimal subject.
 * @param grants - deployment grant table.
 * @returns the projection and whether a keyed entry was present.
 */
function ownGrant(agent: GrantSubject | undefined, grants: GrantTable): GrantChoice {
  if (agent === undefined) return { grant: tableGrant(grants, 'default'), keyed: false }

  const preset = agent.session?.header?.agentPreset
  if (preset !== undefined) {
    const keyed = tableGrant(grants, preset)
    if (keyed !== undefined || grants[preset] !== undefined) return { grant: keyed, keyed: true }
  }
  const own = tableGrant(grants, agent.id)
  if (own !== undefined || grants[agent.id] !== undefined) return { grant: own, keyed: true }
  return { grant: tableGrant(grants, 'default'), keyed: false }
}

/** Whether a value has the minimum identity a parent recursion needs. */
function isGrantSubject(value: unknown): value is GrantSubject {
  return typeof value === 'object' && value !== null && typeof Reflect.get(value, 'id') === 'string'
}

/**
 * Whether a subject is a subagent rather than a root or a forked root.
 *
 * Exported for the approval path: a subagent cannot speak for the human's
 * conversation, so it must not be routed to the approval seam.
 *
 * @param agent - the subject to classify.
 * @returns whether it is a subagent.
 */
export function isSubagent(agent: GrantSubject): boolean {
  const header = agent.session?.header
  return (
    agent.parentAgent !== undefined ||
    header?.origin === 'subagent' ||
    header?.delegationDepth !== undefined
  )
}

/**
 * Resolve a subagent's live parent from the agent registry, or from an explicit
 * test subject.
 *
 * Exported for the approval path, which walks this link to the root agent whose
 * conversation can answer for a parked request.
 *
 * @param agent - the subject whose parent is wanted.
 * @returns the parent subject, or undefined for a root or an unresolvable link.
 */
export function parentSubject(agent: GrantSubject): GrantSubject | undefined {
  if (agent.parentAgent !== undefined) return agent.parentAgent
  const header = agent.session?.header
  const parentSession = header?.parentSession
  if (parentSession === undefined) return undefined
  if (header?.origin !== 'subagent' && header?.delegationDepth === undefined) return undefined
  if (typeof agent.ctx !== 'object' || agent.ctx === null) return undefined
  const agents: unknown = Reflect.get(agent.ctx, 'agents')
  if (typeof agents !== 'object' || agents === null) return undefined
  const get: unknown = Reflect.get(agents, 'get')
  if (typeof get !== 'function') return undefined
  const parent: unknown = Reflect.apply(get, agents, [parentSession])
  return isGrantSubject(parent) ? parent : undefined
}

/**
 * Resolve the grant that applies to one Agent.
 *
 * Precedence is fixed: a table entry under the Agent's preset name, then one
 * under its id, then the table's `default`. A keyed entry that exists but is
 * malformed fails closed instead of falling through to a broader one.
 *
 * A subagent is additionally intersected with its live parent's grant. It may
 * inherit the parent's grant when it has no matching entry of its own, but it
 * can never widen it; a malformed child entry also fails closed rather than
 * borrowing the parent.
 *
 * @param agent - live Agent or a minimal subject; `undefined` means a call with
 *   no caller identity, which can only receive the table default.
 * @param grants - deployment grant table; absent or empty grants nothing by key.
 * @returns the applicable grant, or `undefined` when the Agent has none.
 */
export function grantForAgent(
  agent: GrantSubject | undefined,
  grants: GrantTable | undefined,
): Grant | undefined {
  if (grants === undefined) return undefined
  const choice = ownGrant(agent, grants)
  if (agent === undefined || !isSubagent(agent)) return choice.grant
  const parent = parentSubject(agent)
  if (parent === undefined) return undefined
  if (choice.keyed && choice.grant === undefined) return undefined
  const parentGrant = grantForAgent(parent, grants)
  if (parentGrant === undefined) return undefined
  return choice.grant === undefined ? parentGrant : narrowGrant(parentGrant, choice.grant)
}

/** Strip trailing separators, keeping a bare root (`/`, `\`) meaningful. */
function withoutTrailingSeparators(root: string): string {
  let end = root.length
  while (end > 1 && (root[end - 1] === '/' || root[end - 1] === '\\')) end -= 1
  return root.slice(0, end)
}

/**
 * Whether one declared root lies at or below another, lexically.
 *
 * The comparison is on segment boundaries, so `/srv/proj` does not contain
 * `/srv/project`. Case is preserved: this narrows declared configuration and is
 * never the check that protects a real target — weaved canonicalizes against the
 * node's filesystem for that.
 *
 * @param root - the enclosing declared root.
 * @param candidate - the declared root that must fit inside it.
 * @returns whether `candidate` is at or under `root`.
 */
function rootContains(root: string, candidate: string): boolean {
  // A parent segment inside either declared root would make a raw prefix
  // comparison meaningless (`/srv/proj/../etc` starts with `/srv/proj`). Grants
  // are validated on the way in; this second check keeps a directly constructed
  // Grant from widening the intersection.
  if (hasParentSegment(root) || hasParentSegment(candidate)) return false
  const base = withoutTrailingSeparators(root)
  if (base === '/') return candidate.startsWith('/')
  if (base === '\\') return candidate.startsWith('\\')
  if (candidate === base) return true
  if (!candidate.startsWith(base)) return false
  const next = candidate[base.length]
  return next === '/' || next === '\\'
}

/**
 * Intersect a child Agent's grant with its parent's.
 *
 * A subagent may only receive what its parent holds, so every child node must
 * exist in the parent and every child root must lie inside one parent root.
 * Nodes and roots that do not fit are dropped — never widened to a parent root,
 * which would turn "narrow this" into "grant the whole parent scope".
 *
 * @param parent - grant of the creating Agent.
 * @param child - requested grant for the new Agent.
 * @returns the intersection, or `undefined` when it grants nothing.
 */
export function narrowGrant(parent: Grant, child: Grant): Grant | undefined {
  const nodes: GrantNode[] = []
  for (const childNode of child.nodes) {
    const parentNode = parent.nodes.find((node) => node.name === childNode.name)
    if (parentNode === undefined) continue
    const roots = childNode.roots.filter(
      (root) =>
        isAbsoluteRoot(root) &&
        parentNode.roots.some((parentRoot) => rootContains(parentRoot, root)),
    )
    const parentCapabilities = parentNode.capabilities ?? []
    const capabilities = (childNode.capabilities ?? []).filter((capability) =>
      parentCapabilities.includes(capability),
    )
    if (roots.length === 0 && capabilities.length === 0) continue
    nodes.push({
      name: childNode.name,
      roots,
      ...(capabilities.length === 0 ? {} : { capabilities }),
    })
  }
  return nodes.length === 0 ? undefined : { nodes }
}

/** Model-facing denial detail, kept stable for tests and diagnostics. */
export interface GrantDenial {
  /** Node name the call was refused on. */
  readonly node: string
  /** Why the Agent cannot address that node. */
  readonly reason: 'no_grant' | 'node_not_granted'
}

/**
 * Resolve one node the Agent is granted, without requiring any path roots.
 *
 * Name-addressed actions (`list`, `status`, `close`, `mcp.*`, `call`) address a
 * node and no target, so a grant entry with an empty root list still permits
 * them. Path-bearing calls use {@link grantRootsFor}, which adds the roots
 * requirement.
 *
 * @param agent - the calling Agent, as dsh supplies it on the execution.
 * @param grants - deployment grant table.
 * @param node - registry name of the node the call resolved to.
 * @returns the granted entry, roots included even when empty.
 * @throws SigilError `grant_denied` with `{ node, reason: 'no_grant' }` when the
 *   Agent has no grant at all, or `{ node, reason: 'node_not_granted' }` when the
 *   grant does not name this node.
 */
export function grantNodeFor(
  agent: GrantSubject | undefined,
  grants: GrantTable | undefined,
  node: string,
): GrantNode {
  const grant = grantForAgent(agent, grants)
  const who = agent === undefined ? 'the caller' : `agent ${agent.id}`
  if (grant === undefined) {
    throw new SigilError(
      'grant_denied',
      `${who} has no node grant, so it cannot reach node ${node}; assign a grant before using this node`,
      { data: { node, reason: 'no_grant' } satisfies GrantDenial },
    )
  }
  const entry = grant.nodes.find((granted) => granted.name === node)
  if (entry === undefined) {
    throw new SigilError(
      'grant_denied',
      `${who} is not granted node ${node}; assign this node to the Agent's grant before using it`,
      { data: { node, reason: 'node_not_granted' } satisfies GrantDenial },
    )
  }
  return entry
}

/**
 * Require that an Agent may address one node by name.
 *
 * The membership-only form of {@link grantNodeFor}: no roots are required, so
 * this is the check for actions that send no path.
 *
 * @param agent - the calling Agent.
 * @param grants - deployment grant table.
 * @param node - registry name of the node.
 * @throws SigilError `grant_denied` with the same `data` as {@link grantNodeFor}.
 */
export function assertNodeGrant(
  agent: GrantSubject | undefined,
  grants: GrantTable | undefined,
  node: string,
): void {
  grantNodeFor(agent, grants, node)
}

/**
 * Resolve the roots one call may use on one node, or refuse it locally.
 *
 * This is the local authorization decision for a path-bearing call: the Agent's
 * grant must exist and must name the node with at least one root. An empty root
 * list grants no path, so it is reported as `node_not_granted` rather than sent
 * as an empty wire restriction.
 *
 * @param agent - the calling Agent, as dsh supplies it on the execution.
 * @param grants - deployment grant table.
 * @param node - registry name of the node the call resolved to.
 * @returns the granted roots for that node.
 * @throws SigilError `grant_denied` with `{ node, reason }` in `data`.
 */
export function grantRootsFor(
  agent: GrantSubject | undefined,
  grants: GrantTable | undefined,
  node: string,
): readonly string[] {
  const entry = grantNodeFor(agent, grants, node)
  if (entry.roots.length === 0) {
    const who = agent === undefined ? 'the caller' : `agent ${agent.id}`
    throw new SigilError(
      'grant_denied',
      `${who} is granted node ${node} without any path roots, so it cannot address a file there`,
      { data: { node, reason: 'node_not_granted' } satisfies GrantDenial },
    )
  }
  return entry.roots
}

/** Model-facing denial detail for a missing process-start capability. */
export interface ProcessGrantDenial {
  /** Node name the call was refused on. */
  readonly node: string
  /** Stable discriminator for this denial class. */
  readonly reason: 'process_not_granted'
  /** Capability the call needed. */
  readonly capability: ProcessCapability
}

/**
 * Resolve the process-start capabilities granted on one node.
 *
 * Path roots do not imply these. An entry without a `capabilities` list grants
 * none, so callers that start a process must use {@link assertProcessGrant}
 * before building the request.
 *
 * @param agent - the calling Agent.
 * @param grants - deployment grant table.
 * @param node - registry name of the node.
 * @returns the granted capabilities, or an empty list.
 */
export function processCapabilitiesFor(
  agent: GrantSubject | undefined,
  grants: GrantTable | undefined,
  node: string,
): readonly ProcessCapability[] {
  return grantNodeFor(agent, grants, node).capabilities ?? []
}

/**
 * Require one process-start capability on a node.
 *
 * @param agent - the calling Agent.
 * @param grants - deployment grant table.
 * @param node - registry name of the node.
 * @param capability - capability the request will need.
 * @throws SigilError `grant_denied` when the node grant lacks it.
 */
export function assertProcessGrant(
  agent: GrantSubject | undefined,
  grants: GrantTable | undefined,
  node: string,
  capability: ProcessCapability,
): void {
  if (processCapabilitiesFor(agent, grants, node).includes(capability)) return
  const who = agent === undefined ? 'the caller' : `agent ${agent.id}`
  throw new SigilError(
    'grant_denied',
    `${who} is not granted the ${capability} process capability on node ${node}`,
    { data: { node, reason: 'process_not_granted', capability } satisfies ProcessGrantDenial },
  )
}
