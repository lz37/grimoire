import { CoreError } from '#arcanist/domain/errors'

/** A node alias, as the registry reports it. */
export type NodeName = string

/** A workspace alias, unique within one node. */
export type WorkspaceName = string

/** One resolved call target. `root` is the workspace's real path, when bound. */
export interface Scope {
  readonly node: NodeName
  readonly workspace?: WorkspaceName
  readonly root?: string
}

/** What resolution needs from the workspace bindings. */
export interface Bindings {
  /** Nodes that currently hold a binding for `workspace`. */
  nodesFor(workspace: WorkspaceName): readonly NodeName[]
  /** Real absolute root of one binding. */
  root(node: NodeName, workspace: WorkspaceName): string
}

/** The fields a tool call may carry. */
export interface ScopeInput {
  readonly node?: NodeName
  readonly workspace?: WorkspaceName
}

/**
 * Resolve one call's node/workspace.
 *
 * Explicit fields only; the default target is resolved by the contract pipeline
 * before an operation reaches this helper.
 *
 * A workspace-only request is resolved against the connected nodes: one match
 * is used, several are `ws_ambiguous`, none is `ws_unknown`. A node-only
 * request has no root. Neither field means `node_required`.
 *
 * The core never resolves paths against the filesystem. It only decides which
 * `(node, workspace)` pair a call means and, when a workspace is named, which
 * real root the binding table reports.
 */
export function resolveScope(input: ScopeInput, bindings: Bindings): Scope {
  const { node, workspace } = input

  if (node === undefined && workspace === undefined) {
    throw new CoreError('node_required', 'pass a target or set a default target')
  }

  if (node === undefined) {
    const candidates = bindings.nodesFor(workspace as WorkspaceName)
    if (candidates.length === 0) {
      throw new CoreError('ws_unknown', `workspace ${workspace} is not open on any node`)
    }
    if (candidates.length > 1) {
      throw new CoreError('ws_ambiguous', `workspace ${workspace} exists on several nodes`, {
        candidates: [...candidates],
      })
    }
    return {
      node: candidates[0],
      workspace,
      root: bindings.root(candidates[0], workspace as WorkspaceName),
    }
  }

  return {
    node,
    workspace,
    root: workspace === undefined ? undefined : bindings.root(node, workspace),
  }
}
