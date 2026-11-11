import { resolveScope } from '#arcanist/domain/scope'

import type { Scope } from '#arcanist/domain/scope'
import type { ToolContext } from '#arcanist/tools/spec'

interface ScopeFields {
  readonly node?: string
  readonly workspace?: string
}

/** Resolve when the call or the anchor names a scope; otherwise leave it open. */
export function optionalScope(input: ScopeFields, ctx: ToolContext): Scope | undefined {
  if (
    input.node === undefined &&
    input.workspace === undefined &&
    ctx.anchor.node === undefined &&
    ctx.anchor.workspace === undefined
  ) {
    return undefined
  }
  return resolveScope(input, ctx.anchor, ctx.bindings)
}

/** Resolve a scope that the operation cannot do without. */
export function requiredScope(input: ScopeFields, ctx: ToolContext): Scope {
  return resolveScope(input, ctx.anchor, ctx.bindings)
}
