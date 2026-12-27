import { reloadTimeoutMs } from 'arcanist'
import { isNodeName, NOTIFY_MCP_IDLE_STOPPED } from 'sigil'

import type { NodeNotice } from 'sigil'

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
 *
 * The payload is `unknown` on the wire because a notice's shape belongs to its
 * kind, so the fields are read here, one by one, and a malformed payload is
 * dropped rather than rendered into a sentence that would misdescribe it.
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
  if (typeof workspace !== 'string' || !isNodeName(workspace)) return undefined
  if (typeof server !== 'string' || server.length === 0) return undefined
  if (typeof idleMs !== 'number' || !Number.isSafeInteger(idleMs) || idleMs < 0) return undefined
  return { workspace, server, idleMs }
}

/**
 * The one message one reclaim becomes.
 *
 * It names what happened and the exact call that undoes it, because the model
 * reading this has no other way to learn the node reclaimed anything. The tool
 * names and fields are the ones the model's surface actually exposes: `mcp` with
 * `action: "start"` over a node, workspace and server, and `workspace` with the
 * node and name when that workspace has to be listed or reopened first.
 * @param node - registry name of the node that reclaimed the server.
 * @param stop - the reclaim, as the notice described it.
 * @returns the message body an agent receives.
 */
export function mcpIdleStoppedText(node: string, stop: McpIdleStop): string {
  return (
    `${MCP_IDLE_STOPPED_LABEL} node ${node} stopped MCP server "${stop.server}" in workspace ` +
    `"${stop.workspace}" after ${stop.idleMs} ms without a request. Its tools answer ` +
    `\`mcp_unavailable\` with reason \`idle_stopped\` until it is started again: call ` +
    `\`mcp_reload { target: ${JSON.stringify(`ws:${stop.workspace}`)}, server: ${JSON.stringify(stop.server)}, timeout: ${reloadTimeoutMs('mcp')} }\`. ` +
    `If that workspace is no longer open, find it with \`ws_ls\` and reopen it with ` +
    `\`ws_open { target: ${JSON.stringify(`node:${node}`)}, path: "..." }\`.`
  )
}
