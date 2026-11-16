import { CoreError } from '#arcanist/domain/errors'
import { resolveScope } from '#arcanist/domain/scope'

import type { Scope } from '#arcanist/domain/scope'
import type { OperationContext } from '#arcanist/tools/pipeline'

/** Resolve a node/ws contract target through the existing binding semantics. */
export function operationScope(ctx: OperationContext): Scope {
  const target = ctx.target
  if (target.kind === 'node') return resolveScope({ node: target.node }, {}, ctx.bindings)
  if (target.kind === 'workspace') {
    return resolveScope({ workspace: target.workspace }, {}, ctx.bindings)
  }
  throw new CoreError('node_required', 'this operation needs a node or workspace target')
}
