import { optionalStrings, requiredString } from '#arcanist/operations/args'
import { operationScope } from '#arcanist/operations/scope'
import { READ_CAPABILITIES } from '#arcanist/selection/capabilities'
import { assertSelector } from '#arcanist/selection/schema'

import type { Operation } from '#arcanist/tools/pipeline'
import type { OperationTable } from '#arcanist/tools/registry'

/**
 * `job.list`: background jobs on one target.
 *
 * The contract accepts several targets and an omitted list meaning "every
 * visible target"; the current job port lists one scope. Those multi-target
 * semantics belong to the target routing stage that resolves `targets` into the
 * call's target, so the operation lists exactly the one scope it was handed.
 */
export const jobList: Operation = async (args, ctx) => {
  const scope = operationScope(ctx)
  const selector = optionalStrings(args, 'selector')
  assertSelector(READ_CAPABILITIES['job.list'], selector)
  return ctx.job.list(scope, selector)
}

/**
 * `job.kill`: stop one background job.
 *
 * Job ids live on the node, not in a workspace, so only the resolved node name
 * travels — the same input the grouped tool built. The stored result survives the
 * kill and is read with `result_read`.
 */
export const jobKill: Operation = async (args, ctx) => {
  const scope = operationScope(ctx)
  return ctx.job.kill({ node: scope.node, id: requiredString(args, 'id') })
}

/** The P3 job adapters, keyed by the contract adapter names that select them. */
export const jobOperations: OperationTable = {
  'job.list': jobList,
  'job.kill': jobKill,
}
