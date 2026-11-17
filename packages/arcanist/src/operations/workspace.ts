import { workspaceFilter } from '#arcanist/operations/access'
import { optionalString, optionalStrings, requiredString } from '#arcanist/operations/args'
import { operationScope } from '#arcanist/operations/scope'
import { READ_CAPABILITIES } from '#arcanist/selection/capabilities'
import { assertSelector } from '#arcanist/selection/schema'

import type { Operation } from '#arcanist/tools/pipeline'
import type { OperationTable } from '#arcanist/tools/registry'

export const workspaceList: Operation = async (args, ctx) => {
  const selector = optionalStrings(args, 'selector')
  assertSelector(READ_CAPABILITIES['workspace.list'], selector)
  const node = ctx.target?.kind === 'node' ? ctx.target.node : undefined
  return ctx.workspace.list(node, selector, workspaceFilter(ctx))
}

export const workspaceOpen: Operation = async (args, ctx) => {
  const scope = operationScope(ctx)
  return ctx.workspace.open(
    scope.node,
    requiredString(args, 'path'),
    optionalString(args, 'name'),
    true,
  )
}

export const workspaceClose: Operation = async (_args, ctx) => {
  const scope = operationScope(ctx)
  if (scope.workspace === undefined) throw new Error('workspace target resolved without a name')
  // P8 adds the lease hold and graceful timeout; the current port owns unbind.
  return ctx.workspace.close(scope.node, scope.workspace, true)
}

export const workspaceStatus: Operation = async (args, ctx) => {
  const selector = optionalStrings(args, 'selector')
  assertSelector(READ_CAPABILITIES['workspace.status'], selector)
  const scope = operationScope(ctx)
  if (scope.workspace === undefined) throw new Error('workspace target resolved without a name')
  // The node's `workspace.status` request is unchanged; the merged service page
  // and its continuation are this side's projection of that one answer. `[]`
  // asks for the default first page, while a legacy caller passing no selector
  // at all keeps the whole split projection.
  return ctx.workspace.status(scope.node, scope.workspace, selector ?? [])
}

export const workspaceOperations: OperationTable = {
  'workspace.list': workspaceList,
  'workspace.open': workspaceOpen,
  'workspace.close': workspaceClose,
  'workspace.status': workspaceStatus,
}
