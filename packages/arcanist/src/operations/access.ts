import { requireAgentAccess } from '#arcanist/domain/access'
import { evaluateTarget } from '#arcanist/domain/permissions'

import type { AgentAccess } from '#arcanist/domain/access'
import type { NodeFilter, WorkspaceFilter } from '#arcanist/sources/types'
import type { OperationContext } from '#arcanist/tools/pipeline'
import type { ToolContext } from '#arcanist/tools/spec'

/** The call's known policy, or the one missing-record refusal. */
export function operationAccess(ctx: ToolContext): AgentAccess {
  return requireAgentAccess(ctx.access, ctx.agentId)
}

/** A node is visible only when the complete allow/deny algebra allows it. */
export function nodeFilter(ctx: OperationContext): NodeFilter {
  const { permissions } = operationAccess(ctx)
  return (node) => evaluateTarget(permissions, { kind: 'node', node }, node) === 'allow'
}

/**
 * Whether a node may contain at least one visible workspace.
 *
 * A workspace-only grant still needs its node's listing RPC. The empty name is
 * a symbolic non-enumerated workspace; explicit workspace grants are candidates
 * too. Every row is authorized again after the answer, so this test can only
 * reduce RPC fan-out, never widen the visible set.
 */
function mayListWorkspace(permissions: AgentAccess['permissions'], node: string): boolean {
  const candidates = new Set<string>()
  if (permissions.allow === undefined) {
    candidates.add('')
  } else {
    for (const rule of permissions.allow) {
      if (rule.kind === 'workspace') candidates.add(rule.workspace)
      if (rule.kind === 'node' && rule.node === node) candidates.add('')
    }
  }
  for (const workspace of candidates) {
    if (evaluateTarget(permissions, { kind: 'workspace', workspace }, node) === 'allow') return true
  }
  return false
}

/** Filter node RPCs first, then workspace rows, all before selector pagination. */
export function workspaceFilter(ctx: ToolContext): WorkspaceFilter {
  const original = operationAccess(ctx)
  const current = () => (ctx.dispatch?.access() ?? original).permissions
  return {
    node: (node) => mayListWorkspace(current(), node),
    workspace: (node, workspace) =>
      evaluateTarget(current(), { kind: 'workspace', workspace }, node) === 'allow',
  }
}
