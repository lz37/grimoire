import { CoreError } from '#arcanist/domain/errors'
import { resolveScope } from '#arcanist/domain/scope'
import { formatTarget } from '#arcanist/domain/target'
import { operationAccess } from '#arcanist/operations/access'
import { textProduced } from '#arcanist/render/text'

import type { Scope } from '#arcanist/domain/scope'
import type { Target } from '#arcanist/domain/target'
import type { Operation, OperationContext } from '#arcanist/tools/pipeline'

/** Resolve a node/ws contract target through the existing binding semantics. */
export function operationScope(ctx: OperationContext): Scope {
  const target = ctx.target
  if (target?.kind === 'node') return resolveScope({ node: target.node }, ctx.bindings)
  if (target?.kind === 'workspace') {
    return resolveScope({ node: target.node, workspace: target.workspace }, ctx.bindings)
  }
  throw new CoreError('node_required', 'this operation needs a node or workspace target')
}

/** Store the target spelling, not the workspace's current resolution. */
function defaultValue(target: OperationContext['target']): Target | undefined {
  if (target?.kind === 'workspace') {
    return { kind: 'workspace', workspace: target.workspace }
  }
  return target
}

/**
 * Read the caller's saved default without resolving or probing it.
 *
 * The record is the answer: a closed workspace or an offline node stays
 * spelled exactly as it was saved, and a later call still authorizes it.
 */
export const getDefaultTarget: Operation = async (_args, ctx) => {
  const target = operationAccess(ctx).defaultTarget
  const formatted = target === undefined ? null : formatTarget(target)
  return textProduced(
    { target: formatted },
    formatted === null ? 'default target not set' : `default target: ${formatted}`,
  )
}

/** Replace or clear the caller's persisted default after target authorization. */
export const setDefaultTarget: Operation = async (_args, ctx) => {
  operationAccess(ctx)
  const target = defaultValue(ctx.target)
  await ctx.setDefaultTarget(target)
  const formatted = target === undefined ? null : formatTarget(target)
  return textProduced(
    { target: formatted },
    formatted === null ? 'default target cleared' : `default target: ${formatted}`,
  )
}
