import { CoreError } from '#arcanist/domain/errors'
import {
  optionalObject,
  optionalString,
  optionalStrings,
  requiredString,
} from '#arcanist/operations/args'
import { operationScope } from '#arcanist/operations/scope'
import { READ_CAPABILITIES } from '#arcanist/selection/capabilities'
import { assertSelector } from '#arcanist/selection/schema'

import type { OperationContext, ValidatedArgs } from '#arcanist/tools/pipeline'
import type { Produced } from '#arcanist/tools/produced'
import type { OperationTable } from '#arcanist/tools/registry'

/**
 * List the tool summaries one node or workspace exposes.
 *
 * `selector` pages tool summaries, so it names exactly one server; the node
 * enforces the same rule, and answering it here keeps the failure a local
 * `bad_frame` instead of a round trip.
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
  return ctx.mcp.list(operationScope(ctx), server, selector)
}

/** List the resources one MCP server exposes. */
export async function mcpResources(args: ValidatedArgs, ctx: OperationContext): Promise<Produced> {
  const server = requiredString(args, 'server')
  const selector = optionalStrings(args, 'selector')
  assertSelector(READ_CAPABILITIES['mcp.resources'], selector)
  return ctx.mcp.resources(operationScope(ctx), server, selector)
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
  return ctx.mcp.resource(operationScope(ctx), server, uri, selector)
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
  return ctx.mcp.describe(operationScope(ctx), server, tool, selector ?? [])
}

/**
 * Call one tool a server exposes.
 *
 * `arguments` is the upstream tool's own JSON object, passed through unchanged:
 * the node validates it against the tool's schema, not this layer. The contract
 * also requires `timeout`, a cancel budget for the upstream call; the current
 * port carries no per-call budget, so this call runs under the request deadline
 * and nothing here races it or leaves an unowned request behind.
 */
export async function mcpToolCall(args: ValidatedArgs, ctx: OperationContext): Promise<Produced> {
  const server = requiredString(args, 'server')
  const tool = requiredString(args, 'tool')
  const callArgs = optionalObject(args, 'arguments') ?? {}
  return ctx.mcp.call(operationScope(ctx), server, tool, callArgs)
}

/**
 * Reload one MCP server, or every configured server when none is named.
 *
 * The node replaces the selected servers' processes from the configuration it
 * already holds: a stopped server is started and a running one is restarted, so
 * the lifecycle half of a reload is real. Re-reading and reconciling the
 * configuration is not an RPC the node has, and the contract's required
 * `timeout` is a caller-wait budget with accepted work continuing past it; the
 * lifecycle port has neither, and nothing here invents them.
 */
export async function mcpReload(args: ValidatedArgs, ctx: OperationContext): Promise<Produced> {
  const server = optionalString(args, 'server')
  return ctx.mcp.control(operationScope(ctx), 'restart', server)
}

export const mcpOperations: OperationTable = {
  'mcp.list': mcpList,
  'mcp.resources': mcpResources,
  'mcp.resource': mcpResource,
  'mcp.tool_describe': mcpToolDescribe,
  'mcp.tool_call': mcpToolCall,
  'mcp.reload': mcpReload,
}
