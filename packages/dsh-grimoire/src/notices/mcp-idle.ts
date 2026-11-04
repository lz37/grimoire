/**
 * `mcp_idle_stopped`: the node ended an MCP server it had left unused.
 *
 * Reclamation is the node's own decision — `[mcp] idle_ms` — so nothing here asks
 * for it, retries it, or starts the server again. What this module owns is the
 * other half of the contract: turning one notice into one clearly labelled
 * user-source message, and delivering it to exactly the agents that could have
 * used that server, which are the ones whose grant covers the node.
 *
 * Two rules shape the delivery:
 *
 * - **the notice is injected, never followed up.** An agent that is idle did not
 *   ask anything, and waking it to learn about a server it is not using would be
 *   this plugin inventing work;
 * - **one reclaim is one message.** The node emits one notice per reclaimed
 *   server, so the frame itself is the once-only mark: a notice that names a kind
 *   this build does not know reaches nobody, and a known one reaches each covered
 *   agent exactly once.
 *
 * The payload is `unknown` on the wire because a notice's shape belongs to its
 * kind, so the fields are read here, one by one, and a malformed payload is
 * dropped rather than rendered into a sentence that would misdescribe it.
 */
import { NOTIFY_MCP_IDLE_STOPPED, type NodeNotice } from 'sigil'
import { type GrantSubject, grantForAgent, type GrantTable } from '#src/grant'

/** Label every injected idle-stop notice starts with. */
export const MCP_IDLE_STOPPED_LABEL = '[mcp idle stopped]'

/** One reclaim, as the notice describes it. */
export interface McpIdleStop {
  /** Registered workspace name the server belongs to. */
  readonly workspace: string
  /** Configured server name. */
  readonly server: string
  /** How long the server went unused before the node ended it. */
  readonly idleMs: number
}

/**
 * Read one notice as an idle-stop, or `undefined` when it is not one.
 *
 * A kind this build does not know, a payload that is not an object, and a field
 * of the wrong shape all yield `undefined`: a notice is information, and
 * misrendering one would be worse than staying quiet.
 * @param notice - one decoded `notify` frame.
 * @returns the reclaim it describes, or `undefined`.
 */
export function asMcpIdleStop(notice: NodeNotice): McpIdleStop | undefined {
  if (notice.kind !== NOTIFY_MCP_IDLE_STOPPED) return undefined
  const data = notice.data
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return undefined
  const record = data as Record<string, unknown>
  const workspace = record.workspace
  const server = record.server
  const idleMs = record.idle_ms
  if (typeof workspace !== 'string' || workspace.length === 0) return undefined
  if (typeof server !== 'string' || server.length === 0) return undefined
  if (typeof idleMs !== 'number' || !Number.isSafeInteger(idleMs) || idleMs < 0) return undefined
  return { workspace, server, idleMs }
}

/**
 * The one message one reclaim becomes.
 *
 * It names what happened and the exact action that undoes it, because the model
 * reading this has no other way to learn the node reclaimed anything. The tool
 * name and action are the ones the `res` tool actually exposes.
 * @param node - registry name of the node that reclaimed the server.
 * @param stop - the reclaim, as the notice described it.
 * @returns the message body an agent receives.
 */
export function mcpIdleStoppedText(node: string, stop: McpIdleStop): string {
  return (
    `${MCP_IDLE_STOPPED_LABEL} node ${node} stopped MCP server "${stop.server}" in workspace ` +
    `"${stop.workspace}" after ${stop.idleMs} ms without a request. Its tools answer ` +
    `\`mcp_unavailable\` with reason \`idle_stopped\` until it is started again: use the ` +
    `\`res\` tool with action \`mcp.start\`, ws \`res://ws/${node}/${stop.workspace}\` and ` +
    `servers ["${stop.server}"].`
  )
}

/** The narrow Agent face a notice is delivered through. */
export interface NoticeAgent extends GrantSubject {
  /** The Agent's own id, as grants and the installer key it. */
  readonly id: string
}

/** Everything one delivery needs. */
export interface McpIdleDelivery {
  /** Every live Agent, as the plugin sees them right now. */
  readonly agents: readonly NoticeAgent[]
  /** Deployment grant table. */
  readonly grants: GrantTable | undefined
  /** Registry name of the node that sent the notice. */
  readonly node: string
  /** The reclaim the notice described. */
  readonly stop: McpIdleStop
  /**
   * Deliver one labelled user-source message to one agent.
   *
   * This is the same injector the approval surface uses: the caller owns message
   * construction and the "agent already gone" case, and answers whether it
   * reached anybody.
   */
  readonly inject: (agentId: string, text: string) => boolean
}

/**
 * Deliver one idle-stop to every agent whose grant covers the node.
 *
 * The grant is resolved per agent, so a subagent inherits its parent's node only
 * when that is what the table says; an agent with no grant, or one that does not
 * name this node, is not told about a server it could not have used anyway.
 * @param delivery - the audience, the notice, and the injector.
 * @returns the ids of the agents the message reached.
 */
export function deliverMcpIdleStopped(delivery: McpIdleDelivery): string[] {
  const text = mcpIdleStoppedText(delivery.node, delivery.stop)
  const delivered: string[] = []
  for (const agent of delivery.agents) {
    // `grantForAgent` is the non-throwing read: an agent with no grant, or one
    // that does not name this node, is not told about a server it could not use.
    const covered =
      grantForAgent(agent, delivery.grants)?.nodes.some((entry) => entry.name === delivery.node) ??
      false
    if (!covered) continue
    if (!delivery.inject(agent.id, text)) continue
    delivered.push(agent.id)
  }
  return delivered
}
