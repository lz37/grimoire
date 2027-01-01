import { describeError, isSigilError } from 'sigil'

import { isRecord } from '#arcanist/domain/json'
import { workspaceFilter } from '#arcanist/operations/access'
import {
  optionalString,
  optionalStrings,
  requiredNumber,
  requiredString,
} from '#arcanist/operations/args'
import { operationScope } from '#arcanist/operations/scope'
import { READ_CAPABILITIES } from '#arcanist/selection/capabilities'
import { assertSelector } from '#arcanist/selection/schema'
import { unobservedOpen } from '#arcanist/sources/workspace'
import { McpStartup } from '#arcanist/tools/advisory'
import { agentIdentity } from '#arcanist/tools/spec'

import type { McpServerState, ProtocolError } from 'sigil'

import type { Json } from '#arcanist/domain/errors'
import type { Advisory } from '#arcanist/tools/advisory'
import type { Operation } from '#arcanist/tools/pipeline'
import type { Produced } from '#arcanist/tools/produced'
import type { OperationTable } from '#arcanist/tools/registry'
import type { ToolContext } from '#arcanist/tools/spec'

export const workspaceList: Operation = async (args, ctx) => {
  const selector = optionalStrings(args, 'selector')
  assertSelector(READ_CAPABILITIES['workspace.list'], selector)
  const node = ctx.target?.kind === 'node' ? ctx.target.node : undefined
  return ctx.workspace.list(node, selector, workspaceFilter(ctx))
}

/** One opened summary as a record, the shape the open projection produces. */
type OpenSummary = { readonly [key: string]: Json }

/** The configured MCP server names an open summary declared, in its order. */
function declaredMcpServers(summary: OpenSummary): string[] {
  const declared = summary['mcp']
  if (!Array.isArray(declared)) return []
  return declared.filter((server): server is string => typeof server === 'string')
}

/**
 * What to report for the configured servers when the start request itself failed.
 *
 * Nothing per server was observed: the call never answered, so no row may claim
 * a running state. `degraded` is the same status the node reports for a server
 * whose start failed, and the error is the request's own code and message —
 * a transport failure or the deadline it hit — never a synthesized one.
 */
function unreportedStartup(servers: readonly string[], error: unknown): McpServerState[] {
  const failure: ProtocolError = isSigilError(error)
    ? {
        code: error.code,
        message: error.message,
        ...(error.data === undefined ? {} : { data: error.data }),
      }
    : { code: 'mcp_unavailable', message: describeError(error) }
  return servers.map((server) => ({ server, status: 'degraded', error: failure }))
}

/**
 * Ask the node to start every configured MCP server, once.
 *
 * A request that never answered cannot turn a successful open into a failure:
 * the node already holds the alias and this Agent's lease. Silence would leave
 * the caller holding a lease with no word about the servers it asked to start,
 * so the request's own failure is reported against every configured server; a
 * workspace with nothing configured stays silent.
 */
async function startMcpServers(
  ctx: ToolContext,
  node: string,
  workspace: string,
  summary: OpenSummary,
): Promise<Advisory | undefined> {
  let started: Produced
  try {
    started = await ctx.mcp.control({ node, workspace }, 'start')
  } catch (error) {
    const configured = declaredMcpServers(summary)
    return configured.length === 0
      ? undefined
      : new McpStartup(unreportedStartup(configured, error))
  }
  const value = started.value
  if (!isRecord(value) || !Array.isArray(value.servers)) {
    throw new Error('MCP start returned no server statuses')
  }
  const servers: readonly unknown[] = value.servers
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- mcp.start returns typed server states before the source projects them into Produced.value.
  const states = servers as readonly McpServerState[]
  return states.length === 0 ? undefined : new McpStartup(states)
}

export async function openWorkspaceWithMcp(
  ctx: ToolContext,
  node: string,
  path: string,
  name?: string,
  enforceUniqueName?: boolean,
) {
  // One Agent holds one lease per workspace: the identity the call already has
  // travels with the open, so a later close and a disposal release agree.
  const agent = agentIdentity(ctx.agentId)
  const opened = await ctx.workspace.open(node, path, name, {
    ...(enforceUniqueName === undefined ? {} : { enforceUniqueName }),
    ...(agent === undefined ? {} : { agent }),
  })
  const summary = opened.value
  if (typeof summary !== 'object' || summary === null || Array.isArray(summary)) {
    throw new Error('workspace open returned no summary')
  }
  const workspaceName = summary['name']
  if (typeof workspaceName !== 'string')
    throw new Error('workspace open returned no workspace name')
  const addressable = workspaceFilter(ctx).workspace(node, workspaceName)
  const startup = await startMcpServers(ctx, node, workspaceName, summary)
  // The observation follows the start attempt on every path, including a
  // workspace with no configured server and a start request that failed: it
  // reports the state the open actually led to. A failed observation keeps the
  // successful open and says the current status was not obtained; the pre-start
  // snapshot is never presented as current.
  try {
    const observed = await ctx.workspace.observe(node, workspaceName, addressable)
    // The open's own trailing parts — the Agent's context push — ride beside
    // the observed body; only the receipt the body states is replaced.
    const advisories = [...(opened.advisories ?? []), ...(observed.advisories ?? [])]
    const receipt: Produced = {
      ...observed,
      ...(opened.parts === undefined ? {} : { parts: opened.parts }),
      ...(advisories.length === 0 ? {} : { advisories }),
    }
    return startup === undefined
      ? receipt
      : { ...receipt, advisories: [...(receipt.advisories ?? []), startup] }
  } catch (error) {
    const kept = unobservedOpen(node, workspaceName, opened, error, addressable)
    return startup === undefined
      ? kept
      : { ...kept, advisories: [...(kept.advisories ?? []), startup] }
  }
}

export const workspaceOpen: Operation = async (args, ctx) =>
  openWorkspaceWithMcp(
    ctx,
    operationScope(ctx).node,
    requiredString(args, 'path'),
    optionalString(args, 'name'),
    true,
  )

export const workspaceClose: Operation = async (args, ctx) => {
  const scope = operationScope(ctx)
  if (scope.workspace === undefined) throw new Error('workspace target resolved without a name')
  // The contract supplies its default wait budget only on omission; an explicit
  // value is the caller's own budget, and the node's refusal or timeout answer
  // is returned unchanged.
  const agent = agentIdentity(ctx.agentId)
  return ctx.workspace.close(scope.node, scope.workspace, {
    timeoutMs: requiredNumber(args, 'timeout_ms'),
    coordinateOpen: true,
    ...(agent === undefined ? {} : { agent }),
  })
}

export const workspaceStatus: Operation = async (args, ctx) => {
  const selector = optionalStrings(args, 'selector')
  assertSelector(READ_CAPABILITIES['workspace.status'], selector)
  const scope = operationScope(ctx)
  if (scope.workspace === undefined) throw new Error('workspace target resolved without a name')
  return ctx.workspace.status(scope.node, scope.workspace, selector ?? [])
}

export const workspaceOperations: OperationTable = {
  'workspace.list': workspaceList,
  'workspace.open': workspaceOpen,
  'workspace.close': workspaceClose,
  'workspace.status': workspaceStatus,
}
