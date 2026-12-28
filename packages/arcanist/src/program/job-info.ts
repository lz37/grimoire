import { CONTRACTS } from '#arcanist/contracts/catalog'
import { requiredString } from '#arcanist/operations/args'
import { operationScope } from '#arcanist/operations/scope'
import { executeContract } from '#arcanist/tools/pipeline'

import type { Arcanist } from '#arcanist/runtime/types'
import type { Operation } from '#arcanist/tools/pipeline'
import type { CallContext } from '#arcanist/tools/spec'

// Inspection and termination take the same node-control address and opaque ID.
// This contract is private to the bridge; it must never enter the flat catalog.
const contract = { ...CONTRACTS.find(({ adapter }) => adapter === 'job.kill')!, adapter: 'job.get' }

const inspect: Operation = (args, ctx) =>
  ctx.job.get({ node: operationScope(ctx).node, id: requiredString(args, 'id') })

export function inspectBridgeJob(
  core: Arcanist,
  call: CallContext,
  args: { readonly target: string; readonly id: unknown },
) {
  return executeContract(contract, inspect, args, core.contextFor(call), core.targetStages)
}
