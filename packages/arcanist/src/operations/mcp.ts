import { CoreError } from '#arcanist/domain/errors'
import {
  optionalObject,
  optionalString,
  optionalStrings,
  requiredNumber,
  requiredString,
} from '#arcanist/operations/args'
import { operationScope } from '#arcanist/operations/scope'
import { READ_CAPABILITIES } from '#arcanist/selection/capabilities'
import { assertSelector } from '#arcanist/selection/schema'

import type { OperationContext, ValidatedArgs } from '#arcanist/tools/pipeline'
import type { Produced } from '#arcanist/tools/produced'
import type { OperationTable } from '#arcanist/tools/registry'

/**
 * List the tool summaries one target exposes.
 *
 * `selector` pages tool summaries, so it names exactly one server; the node
 * enforces the same rule, and answering it here keeps the failure a local
 * `bad_frame` instead of a round trip.
 *
 * A `global` target runs on the host plane, which the deployment either mounted
 * or did not: an absent host runtime is `mcp_unavailable`, never a node call.
 * Node and workspace targets keep their existing RPC path and wire parameters.
 */
export async function mcpList(args: ValidatedArgs, ctx: OperationContext): Promise<Produced> {
  const server = optionalString(args, 'server')
  const selector = optionalStrings(args, 'selector')
  assertSelector(READ_CAPABILITIES['mcp.list'], selector)
  if (selector !== undefined && server === undefined) {
    throw new CoreError('bad_frame', 'list selector needs server', {
      reason: 'target_required',
      field: 'selector',
    })
  }
  if (ctx.target?.kind === 'global') return ctx.mcp.hostList(server, selector, 'flat')
  return ctx.mcp.list(operationScope(ctx), server, selector, 'flat')
}

/** List the resources one MCP server exposes. */
export async function mcpResources(args: ValidatedArgs, ctx: OperationContext): Promise<Produced> {
  const server = requiredString(args, 'server')
  const selector = optionalStrings(args, 'selector')
  assertSelector(READ_CAPABILITIES['mcp.resources'], selector)
  if (ctx.target?.kind === 'global') return ctx.mcp.hostResources(server, selector, 'flat')
  return ctx.mcp.resources(operationScope(ctx), server, selector, 'flat')
}

/**
 * Read one resource by URI.
 *
 * The selector pages the resource's own text, so the node answers with the page
 * itself and never stores a result to read separately.
 */
export async function mcpResource(args: ValidatedArgs, ctx: OperationContext): Promise<Produced> {
  const server = requiredString(args, 'server')
  const uri = requiredString(args, 'uri')
  const selector = optionalStrings(args, 'selector')
  assertSelector(READ_CAPABILITIES['mcp.resource.text'], selector)
  if (ctx.target?.kind === 'global') {
    return ctx.mcp.hostResource(server, uri, selector, undefined, 'flat')
  }
  return ctx.mcp.resource(operationScope(ctx), server, uri, selector, undefined, 'flat')
}

/**
 * Describe one tool a server exposes, including its input schema.
 *
 * The node answers one rendered document — argument type and raw schema — and
 * the host pages that static text; nothing here stores it as a result.
 */
export async function mcpToolDescribe(
  args: ValidatedArgs,
  ctx: OperationContext,
): Promise<Produced> {
  const server = requiredString(args, 'server')
  const tool = requiredString(args, 'tool')
  const selector = optionalStrings(args, 'selector')
  assertSelector(READ_CAPABILITIES['mcp.tool_describe'], selector)
  // `[]` asks for the default first page so an omitted selector still pages;
  // a legacy caller that passes no selector keeps the whole document.
  const page = selector ?? []
  if (ctx.target?.kind === 'global') return ctx.mcp.hostDescribe(server, tool, page, 'flat')
  return ctx.mcp.describe(operationScope(ctx), server, tool, page, 'flat')
}

/**
 * Call one tool a server exposes.
 *
 * `arguments` is the upstream tool's own JSON object, passed through unchanged:
 * the node validates it against the tool's schema, not this layer.
 *
 * A `global` target runs on the host plane and carries the contract's required
 * millisecond `timeout` plus the caller's signal, so the host cancels the
 * upstream request itself. Node and workspace targets carry the same budget as
 * the Sigil request deadline and caller signal; the node maps expiry or request
 * withdrawal to the MCP cancellation notification and timeout result.
 */
export async function mcpToolCall(args: ValidatedArgs, ctx: OperationContext): Promise<Produced> {
  const server = requiredString(args, 'server')
  const tool = requiredString(args, 'tool')
  const callArgs = optionalObject(args, 'arguments') ?? {}
  const timeout = requiredNumber(args, 'timeout')
  if (ctx.target?.kind === 'global') {
    return ctx.mcp.hostCall(
      server,
      tool,
      callArgs,
      {
        timeout,
        signal: ctx.signal,
        agent: ctx.agentId,
      },
      'flat',
    )
  }
  return ctx.mcp.call(operationScope(ctx), server, tool, callArgs, undefined, 'flat', {
    deadlineMs: timeout,
    signal: ctx.signal,
  })
}

/**
 * Reload one MCP server, or every configured server when none is named.
 *
 * The node reconciles its trusted configuration; the host reconciles the fixed
 * trusted plugin map. On both planes `timeout` bounds only this caller's wait:
 * accepted reload work continues and a later call joins the same server job.
 */
export async function mcpReload(args: ValidatedArgs, ctx: OperationContext): Promise<Produced> {
  const server = optionalString(args, 'server')
  const timeout = requiredNumber(args, 'timeout')
  if (ctx.target?.kind === 'global') return ctx.mcp.hostReload(server, timeout)
  return ctx.mcp.reload(operationScope(ctx), server, timeout)
}

export const mcpOperations: OperationTable = {
  'mcp.list': mcpList,
  'mcp.resources': mcpResources,
  'mcp.resource': mcpResource,
  'mcp.tool_describe': mcpToolDescribe,
  'mcp.tool_call': mcpToolCall,
  'mcp.reload': mcpReload,
}
