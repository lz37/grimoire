import { optionalStrings, requiredString } from '#arcanist/operations/args'
import { operationScope } from '#arcanist/operations/scope'
import { READ_CAPABILITIES } from '#arcanist/selection/capabilities'
import { assertSelector } from '#arcanist/selection/schema'

import type { Operation } from '#arcanist/tools/pipeline'
import type { OperationTable } from '#arcanist/tools/registry'

/**
 * `result.list`: the stored results this caller still has on one node.
 *
 * The node owns the bytes, the numbering and the page, so the operation forwards
 * the item selector unchanged. `operationScope` refuses the global target: the
 * caller's global result store is not part of the current surface.
 */
export const resultList: Operation = async (args, ctx) => {
  const scope = operationScope(ctx)
  const selector = optionalStrings(args, 'selector')
  assertSelector(READ_CAPABILITIES['result.list'], selector)
  return ctx.results.list(scope, selector)
}

/**
 * `result.read`: one stored result, paged by the selected provider.
 *
 * A logical selector (including `raw`) travels to the node untouched — this call
 * never parses a range, it asks the provider to render the page.
 */
export const resultRead: Operation = async (args, ctx) => {
  const scope = operationScope(ctx)
  const selector = optionalStrings(args, 'selector')
  assertSelector(READ_CAPABILITIES['result.read'], selector)
  return ctx.results.read(scope, requiredString(args, 'id'), { selector })
}

/** The P3 result adapters, keyed by the contract adapter names that select them. */
export const resultOperations: OperationTable = {
  'result.list': resultList,
  'result.read': resultRead,
}
