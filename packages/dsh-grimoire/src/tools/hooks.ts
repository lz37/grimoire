/**
 * The facts a generic remote tool reports, named without naming a listener.
 *
 * `res`, `write` and `edit` know one node and one request: they route the call,
 * return what it answered, and are done. They still owe one more sentence — that
 * a workspace was opened or closed, or that a mutation landed — to whoever wants
 * to react. This module is that seam and nothing else: it names the events and
 * forwards them, so a tool reports a fact without importing the consumer of it.
 *
 * Every event is a plain snapshot of a call that already succeeded. `link` is the
 * connection that call used, `node` is the registry name the caller wrote,
 * `nodeId` is the identity that connection reported (and therefore the identity
 * the fact belongs to), and `workspace` is the name the node itself answered
 * with. What happens next is the listener's business: nothing here starts work,
 * awaits anything, or changes a tool result.
 *
 * {@link reportMutation} is the adaptation both mutation tools share. It drops
 * the cases no listener could act on — no listener installed, no acting agent,
 * no workspace the node associated with the path — and reports the rest together
 * with the result path the node produced.
 */
import type { RemoteLink } from '#src/tools/remote'

/** One workspace the node registered, as `res open` answered. */
export interface WorkspaceOpenedEvent {
  /** The agent whose call opened it. */
  readonly agentId: string
  /** Registry name, used in messages and `res://ws` addresses. */
  readonly node: string
  /** Stable identity; the fact is filed under this, not under the name. */
  readonly nodeId: string
  /** The connection the open request used. */
  readonly link: RemoteLink
  /** Workspace name the node reported. */
  readonly workspace: string
  /** Canonical root the node reported. */
  readonly root: string
  /**
   * Grant roots the authorized open was confined to.
   *
   * Carried rather than re-resolved from `agentId` later: the open itself proved
   * this scope, so it is the one a follow-up probe uses. Never empty.
   */
  readonly grantRoots: readonly string[]
}

/** One `write`/`edit` the node associated with a workspace. */
export interface MutationSucceededEvent {
  readonly agentId: string
  readonly node: string
  readonly nodeId: string
  readonly link: RemoteLink
  readonly workspace: string
  /** Path the node reported for the file it changed. */
  readonly resultPath: string
  /**
   * Grant roots the authorized mutation was confined to.
   *
   * Same reason as {@link WorkspaceOpenedEvent.grantRoots}: the call that
   * succeeded is the authority on which roots may be probed afterwards.
   */
  readonly grantRoots: readonly string[]
}

/**
 * What the common tools call; implemented by whoever wants to observe them.
 *
 * The three calls are synchronous by contract: a listener that needs to do real
 * work starts it itself, and a tool never waits for it.
 */
export interface RemoteToolHooks {
  /** One workspace was registered by a successful `res open`. */
  workspaceOpened(event: WorkspaceOpenedEvent): void
  /** One open generation ended: `res close` or the node dropped the workspace. */
  workspaceClosed(nodeId: string, workspace: string): void
  /** One file was written or edited on a node-associated workspace. */
  mutationSucceeded(event: MutationSucceededEvent): void
}

/**
 * Report one successful `write`/`edit` to the installed hooks.
 *
 * The workspace is the one the call addressed (`ws/`) or the one the node
 * associated with an `abs/` path; without either there is nothing a listener can
 * reason about, so nothing is reported. Both tools report the same kind of fact
 * with the node's own result path, and neither looks at what a listener does
 * with it.
 * @param options - the hooks, the acting agent, the node, and the mutation.
 */
export function reportMutation(options: {
  readonly hooks: RemoteToolHooks | undefined
  readonly agentId: string | undefined
  readonly node: string
  readonly nodeId: string
  readonly link: RemoteLink
  readonly workspace: string | undefined
  readonly resultPath: string
  readonly grantRoots: readonly string[]
}): void {
  if (options.hooks === undefined || options.agentId === undefined) return
  if (options.workspace === undefined) return
  options.hooks.mutationSucceeded({
    agentId: options.agentId,
    node: options.node,
    nodeId: options.nodeId,
    link: options.link,
    workspace: options.workspace,
    resultPath: options.resultPath,
    grantRoots: options.grantRoots,
  })
}
