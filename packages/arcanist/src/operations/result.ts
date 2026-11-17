import { CoreError } from '#arcanist/domain/errors'
import { optionalStrings, requiredString } from '#arcanist/operations/args'
import { READ_CAPABILITIES } from '#arcanist/selection/capabilities'
import { assertSelector } from '#arcanist/selection/schema'

import type { ResultPlace } from '#arcanist/sources/types'
import type { Operation, OperationContext } from '#arcanist/tools/pipeline'
import type { OperationTable } from '#arcanist/tools/registry'

/**
 * The place one result call reads from, decided by its already-resolved target.
 *
 * A node target names that node's provider, a workspace target names the node
 * the workspace resolved to, and `global` names the deployment's host provider.
 * Nothing is re-resolved here and nothing is widened: the pipeline has already
 * authorized the target, and a global call never becomes a node call.
 */
function resultPlace(ctx: OperationContext): ResultPlace {
  const target = ctx.target
  if (target === undefined) {
    throw new CoreError('node_required', 'this operation needs a target')
  }
  if (target.kind === 'global') return { kind: 'global' }
  if (target.kind === 'workspace') {
    return { node: target.node, workspace: target.workspace }
  }
  return { node: target.node }
}

/**
 * `result.list`: the stored results this caller still has in one place.
 *
 * The provider owns the bytes, the numbering and the page, so the operation
 * forwards the item selector unchanged. `target` decides the provider: a node or
 * workspace answers from the node that holds the results, `global` from the
 * host's own execution results. Global files never enter this listing.
 */
export const resultList: Operation = async (args, ctx) => {
  const place = resultPlace(ctx)
  const selector = optionalStrings(args, 'selector')
  assertSelector(READ_CAPABILITIES['result.list'], selector)
  return ctx.results.list(place, selector, 'flat')
}

/**
 * `result.read`: one stored result, paged by the selected provider.
 *
 * A logical selector (including `raw`) travels to the provider untouched — this
 * call never parses a range, it asks the provider to render the page. The
 * contract declares no budget of its own, so the flat call passes none; the
 * internal optional `maxBytes` stays available to the grouped consumer until it
 * is retired.
 */
export const resultRead: Operation = async (args, ctx) => {
  const place = resultPlace(ctx)
  const selector = optionalStrings(args, 'selector')
  assertSelector(READ_CAPABILITIES['result.read'], selector)
  return ctx.results.read(place, requiredString(args, 'id'), { selector }, 'flat')
}

/** The P3 result adapters, keyed by the contract adapter names that select them. */
export const resultOperations: OperationTable = {
  'result.list': resultList,
  'result.read': resultRead,
}
