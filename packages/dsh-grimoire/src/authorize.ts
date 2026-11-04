/**
 * The dsh half of one authorization decision: which node a call reaches, the
 * roots it may use there, and the process capabilities it may start.
 *
 * Authorization has two stages, and each has exactly one owner. The dsh stage
 * is this module: it reads the deployment's grant table, picks the entry that
 * applies to the calling Agent (including a subagent's narrowed intersection),
 * and answers with declaration strings only. The weaved stage is the node: it
 * canonicalizes every path, applies the workspace policy, and decides the
 * protected surface. The node's verdict is the authoritative one — a root that
 * this stage allows is only a candidate, and the node refuses a canonical target
 * outside it. Nothing here inspects a filesystem, guesses a case, or resolves a
 * symlink; those belong to the machine that owns the path.
 *
 * Every tool used to spell those three pieces out itself — resolve the node,
 * `grantRootsFor`, `processCapabilitiesFor` — in its own order, and a tool that
 * forgot one step looked identical to a tool that decided it did not need it.
 * This is now the only place the three are combined, so a call site declares
 * what it needs and the decision lives here.
 *
 * The order is deliberate. A name that is unregistered or offline is a routing
 * failure the model can act on, so it is reported before any grant verdict; the
 * rootless name-addressed calls then check membership alone, and a path-bearing
 * or process-starting call checks what it must have before a frame is built. All
 * of it happens before the request, so an Agent that was never granted a node
 * learns that without the node hearing anything.
 */
import type { ProcessCapability } from 'sigil'
import {
  assertNodeGrant,
  assertProcessGrant,
  grantRootsFor,
  processCapabilitiesFor,
  type GrantSubject,
} from '#src/grant'
import { resolveRemoteNode, type RemoteNode, type RemoteNodeDeps } from '#src/tools/remote'

/**
 * The narrow execution face authorization reads: the calling Agent.
 *
 * A dsh tool run satisfies this structurally, because the grant table is keyed
 * by the Agent the run carries. A tool whose execution spells the caller
 * differently passes that caller as `agent` — the field name is the grant
 * resolution input, not the audit label that rides the frame.
 */
export interface AuthorizeExec {
  /** The calling Agent; `undefined` falls back to the table's `default` entry. */
  readonly agent?: GrantSubject | undefined
}

/** What one call needs from the dsh stage, beyond the name it addresses. */
export interface AuthorizeNeeds {
  /**
   * Whether the call sends a filesystem path, so the grant must include at least
   * one root. Default `true`, the fail-closed direction: a path-bearing call
   * that forgot to declare this is refused rather than sent with no roots.
   */
  readonly paths?: boolean
  /**
   * Process capabilities this call starts, asserted before any frame.
   *
   * Path roots do not imply these, so a call that starts a process names it.
   */
  readonly require?: readonly ProcessCapability[]
  /**
   * Whether the call needs a resolved, live node. Default `true`.
   *
   * A call that pins its own node identity — an aggregate search root, resolved
   * from a plan by `node_id` — grants `false`, so the decision stays a grant
   * verdict and the caller keeps ownership of which identity it addresses.
   */
  readonly link?: boolean
}

/** What travels with one authorized request. */
export interface AuthorizedGrants {
  /**
   * The granted roots this call is confined to, or `[]` when it declared
   * `paths: false`.
   *
   * An empty list means "this call carries no path": there is nothing to send,
   * and a frame must not spell it as an empty wire restriction. A path-bearing
   * call never ends up empty — a grant without roots is denied below.
   */
  readonly grantRoots: readonly string[]
  /** Process capabilities the node granted this Agent, for a starting call. */
  readonly grantCapabilities: readonly ProcessCapability[]
}

/** One authorized call: the node to reach plus what travels with the frame. */
export interface AuthorizedCall extends AuthorizedGrants {
  readonly node: RemoteNode
}

/**
 * Decide one call at the dsh stage.
 *
 * @param deps - registry, live links, and the deployment grant table.
 * @param exec - the running call; only its `agent` is read.
 * @param name - registry name of the node taken from the address.
 * @param needs - whether the call sends a path, starts a process, or pins its
 *   own node identity.
 * @returns the node to reach and the roots and capabilities that travel with it.
 * @throws HarnessError `node_unknown` or `node_offline` for a call that needs a
 *   link, or `SigilError` `grant_denied` with its structured `data` when the
 *   Agent has no grant, no entry for this node, no roots for a path, or lacks a
 *   required process capability.
 */
export function authorizeCall(
  deps: RemoteNodeDeps,
  exec: AuthorizeExec,
  name: string,
  needs: AuthorizeNeeds & { readonly link: false },
): AuthorizedGrants
export function authorizeCall(
  deps: RemoteNodeDeps,
  exec: AuthorizeExec,
  name: string,
  needs?: AuthorizeNeeds,
): AuthorizedCall
export function authorizeCall(
  deps: RemoteNodeDeps,
  exec: AuthorizeExec,
  name: string,
  needs: AuthorizeNeeds = {},
): AuthorizedCall | AuthorizedGrants {
  const agent = exec.agent
  const paths = needs.paths !== false
  const required = needs.require ?? []
  // A call that sends on a link resolves it first: an unregistered name, an
  // offline node, and a registry entry that outlived its socket are the three
  // answers the model can act on, and none of them falls back to this machine.
  const node = needs.link === false ? undefined : resolveRemoteNode(deps, name)
  // Roots and capabilities each start from the node entry, so a call that checks
  // neither still has to check membership: a name-addressed action needs the
  // node in the grant even though it sends no path and starts no process.
  if (!paths && required.length === 0) assertNodeGrant(agent, deps.grants, name)
  // A process-starting call asks for its capability before the roots: the
  // capability is the narrower door, and a grant that opens neither should
  // report the one the model has to ask for.
  for (const capability of required) assertProcessGrant(agent, deps.grants, name, capability)
  const grantRoots = paths ? grantRootsFor(agent, deps.grants, name) : []
  const grantCapabilities = processCapabilitiesFor(agent, deps.grants, name)
  return node === undefined
    ? { grantRoots, grantCapabilities }
    : { node, grantRoots, grantCapabilities }
}
