import { CoreError } from '#arcanist/domain/errors'
import { nodeFilter } from '#arcanist/operations/access'
import { optionalStrings } from '#arcanist/operations/args'
import { READ_CAPABILITIES } from '#arcanist/selection/capabilities'
import { assertNoSelector, assertSelector } from '#arcanist/selection/schema'

import type { Operation } from '#arcanist/tools/pipeline'
import type { OperationTable } from '#arcanist/tools/registry'

/** `node.list`: every node the registry knows, one row per node. */
export const nodeList: Operation = async (args, ctx) => {
  const selector = optionalStrings(args, 'selector')
  assertSelector(READ_CAPABILITIES['node.list'], selector)
  return ctx.node.list(selector, nodeFilter(ctx))
}

/**
 * `node.info`: describe exactly one node.
 *
 * The contract also offers the global target, but the current surface has no
 * global description source: `node` listed nodes and described a named one, and
 * nothing in `GlobalSource` answers "what is this host". Refusing keeps the call
 * honest instead of dressing the global host up as a node.
 *
 * The declared selector is likewise not implemented yet: the node source
 * answers the whole record in one reply and has no page to continue, so a
 * selector is refused exactly as the grouped tool refused it.
 */
export const nodeInfo: Operation = async (args, ctx) => {
  const target = ctx.target
  assertNoSelector('node.info', optionalStrings(args, 'selector'))
  if (target?.kind !== 'node') {
    throw new CoreError(
      'node_required',
      'node_info describes one node; the global host has no description source',
    )
  }
  return ctx.node.info(target.node)
}

/** The P3 node adapters, keyed by the contract adapter names that select them. */
export const nodeOperations: OperationTable = {
  'node.list': nodeList,
  'node.info': nodeInfo,
}
