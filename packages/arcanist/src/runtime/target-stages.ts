import { requireAgentAccess } from '#arcanist/domain/access'
import { CoreError } from '#arcanist/domain/errors'
import { authorizeTarget } from '#arcanist/domain/permissions'
import { selectTarget } from '#arcanist/domain/target'
import { controlId } from '#arcanist/runtime/unseen-servant'

import type { TargetKinds, ToolContract } from '#arcanist/contracts/types'
import type { Json } from '#arcanist/domain/errors'
import type { WorkspaceLocator } from '#arcanist/domain/target'
import type { ContractStages, ValidatedArgs } from '#arcanist/tools/pipeline'
import type { ToolContext } from '#arcanist/tools/spec'

/** Read one declared target path without interpreting the value as a string yet. */
function atPath(args: ValidatedArgs, path: readonly string[]): Json | undefined {
  let value: Json | undefined = args
  for (const segment of path) {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
    value = value[segment]
  }
  return value
}

/**
 * The primary call target; array-item targets are not it.
 *
 * A declaration whose path descends through `[]` names one target per item — a
 * job reference, or a permission rule — never the call's single target. Such
 * contracts resolve no target here and let their operation authorize each item.
 * Subagent keeps its top-level `default_target`, which is a real call default.
 */
function primaryTarget(contract: ToolContract): TargetKinds | undefined {
  const direct = contract.targetKinds.filter((declaration) => !declaration.path.includes('[]'))
  return (
    direct.find(
      (declaration) => declaration.path.length === 1 && declaration.path[0] === 'target',
    ) ?? direct[0]
  )
}

/** An explicit target string after schema validation, or an omitted target. */
function explicitTarget(args: ValidatedArgs, declaration: TargetKinds): string | undefined {
  const value = atPath(args, declaration.path)
  if (value === undefined) return undefined
  if (typeof value !== 'string') throw new Error('validated target is not a string')
  return value
}

/** Whether omission means no target, rather than the caller's current default. */
function omissionIsBare(contract: ToolContract, args: ValidatedArgs): boolean {
  return (
    (contract.adapter === 'workspace.list' || contract.adapter === 'default_target.set') &&
    args['target'] === undefined
  )
}

/**
 * The production target stages, closed over the one global workspace mirror.
 *
 * `node_ls`, `get_default_target`, and an unfiltered `ws_ls` have no single
 * target. `set_default_target` with an omitted target clears rather than
 * resolving the old default, and `get_default_target` reads Agent state without
 * resolving, authorizing, or looking up any target. Every other declaration
 * selects the explicit value or the call's captured default.
 */
export function createTargetStages(locator: WorkspaceLocator): ContractStages {
  return {
    resolveTarget(contract: ToolContract, args: ValidatedArgs, ctx: ToolContext) {
      const access = requireAgentAccess(ctx.access, ctx.agentId)
      // `result` is a read-only resource space, not an execution target: it
      // never reads or replaces the Agent's default target. The operation
      // routes and authorizes the original authority itself.
      if (contract.adapter === 'fs.read' && args['target'] === 'result') return undefined
      if (contract.adapter === 'transfer.run') return undefined
      if (
        (contract.adapter === 'job.kill' || contract.adapter === 'job.get') &&
        typeof args.id === 'string' &&
        controlId(args.id)
      ) {
        if (args.target !== undefined || ctx.bridge || contract.adapter === 'job.get')
          throw new CoreError(
            'target_invalid',
            'Controller jobs take only {id} on the initiating Agent',
          )
        return undefined
      }
      const declaration = primaryTarget(contract)
      if (declaration === undefined || omissionIsBare(contract, args)) return undefined
      const explicit = explicitTarget(args, declaration)
      const fallback = contract.adapter === 'default_target.set' ? undefined : access.defaultTarget
      return selectTarget(explicit, fallback, declaration.kinds)
    },

    authorizeTarget(_contract, _args, ctx, target) {
      const access = requireAgentAccess(ctx.access, ctx.agentId)
      return target === undefined ? undefined : authorizeTarget(access.permissions, target, locator)
    },
  }
}
