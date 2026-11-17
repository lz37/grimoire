import { CoreError } from '#arcanist/domain/errors'
import { nodeFilter } from '#arcanist/operations/access'
import { optionalStrings } from '#arcanist/operations/args'
import { READ_CAPABILITIES } from '#arcanist/selection/capabilities'
import { assertSelector } from '#arcanist/selection/schema'

import type { Operation } from '#arcanist/tools/pipeline'
import type { OperationTable } from '#arcanist/tools/registry'

/** `node.list`: every node the registry knows, one row per node. */
export const nodeList: Operation = async (args, ctx) => {
  const selector = optionalStrings(args, 'selector')
  assertSelector(READ_CAPABILITIES['node.list'], selector)
  return ctx.node.list(selector, nodeFilter(ctx))
}

/**
 * `node.info`: describe the global host or exactly one node.
 *
 * The target is already resolved and authorized, so a call that may not address
 * a node never reaches the registry. The selector pages the description text
 * only: identity and metadata come back complete, and the continuation is the
 * same `node_info` target with the next selector.
 *
 * The global target answers from what the host really has, not from files or a
 * borrowed node row: when the global layer holds no description the page is
 * empty rather than invented prose.
 */
export const nodeInfo: Operation = async (args, ctx) => {
  const selector = optionalStrings(args, 'selector')
  assertSelector(READ_CAPABILITIES['node.info'], selector)
  // The flat tool's omitted selector asks for the target's default first page,
  // not the whole document: `[]` is how that reaches the source, while a legacy
  // caller that passes nothing at all keeps the whole projection.
  const page = selector ?? []
  const target = ctx.target
  if (target?.kind === 'global') return ctx.node.global(page)
  if (target?.kind !== 'node') {
    throw new CoreError('node_required', 'node_info describes the global host or one node')
  }
  return ctx.node.info(target.node, page)
}

/** The P3 node adapters, keyed by the contract adapter names that select them. */
export const nodeOperations: OperationTable = {
  'node.list': nodeList,
  'node.info': nodeInfo,
}
