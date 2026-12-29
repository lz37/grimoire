import { CoreError } from '#arcanist/domain/errors'
import { isRecord } from '#arcanist/domain/json'
import { formatTarget, parseTarget } from '#arcanist/domain/target'

import type { Json } from '#arcanist/domain/errors'
import type { ResolvedTarget, Target, WorkspaceLocator } from '#arcanist/domain/target'

/**
 * One agent's target permissions, as the closed `subagent.permissions` object
 * carries them.
 *
 * `allow` omitted means "no list narrows this caller"; an empty array means
 * "nothing". `deny` is always applied after `allow` and wins, so a deny item can
 * carve one workspace out of an allowed node without restating the allow list.
 * A node item covers that node's node-global layer and every workspace on it;
 * `global` is independent of both.
 */
export interface Permissions {
  readonly allow?: readonly Target[]
  readonly deny?: readonly Target[]
}

/** What one target's permission state is, before any existence check. */
export type TargetVerdict = 'allow' | 'deny' | 'unresolved'

/** The fields a permission object may carry; anything else is malformed. */
const FIELDS = ['allow', 'deny'] as const

/** Build one malformed-permissions failure; callers throw it so every path ends. */
function malformed(message: string, extra: Readonly<Record<string, Json>> = {}): CoreError {
  return new CoreError('target_invalid', `invalid permissions: ${message}`, {
    reason: 'malformed_permissions',
    ...extra,
  })
}

function parseRules(input: unknown, field: string): readonly Target[] {
  if (!Array.isArray(input)) throw malformed(`${field} must be an array`, { field })
  return input.map((item, index) => {
    try {
      return parseTarget(item)
    } catch (error) {
      if (!(error instanceof CoreError)) throw error
      throw malformed(`${field}[${index}] is not a target`, {
        field,
        index,
        problem: error.code,
      })
    }
  })
}

/**
 * Parse the closed `permissions` object.
 *
 * Declared names only (`allow`, `deny`), each an array of target strings in the
 * same grammar a call uses. Omitted and empty stay distinct: a missing `allow`
 * never becomes an empty allow list.
 */
export function parsePermissions(input: unknown): Permissions {
  if (!isRecord(input)) throw malformed('permissions must be an object')
  for (const key of Object.keys(input)) {
    if (!(FIELDS as readonly string[]).includes(key)) {
      throw malformed(`unknown field ${key}`, { field: key })
    }
  }
  return {
    ...(input.allow === undefined ? {} : { allow: parseRules(input.allow, 'allow') }),
    ...(input.deny === undefined ? {} : { deny: parseRules(input.deny, 'deny') }),
  }
}

/** How one rule relates to one target when the workspace node may be unknown. */
type Coverage = 'hit' | 'miss' | 'maybe'

/** Whether one rule covers one target; `node` is the workspace's resolved node. */
function coverage(rule: Target, target: Target, node: string | undefined): Coverage {
  if (rule.kind === 'global') return target.kind === 'global' ? 'hit' : 'miss'
  if (rule.kind === 'node') {
    if (target.kind === 'global') return 'miss'
    if (target.kind === 'node') return rule.node === target.node ? 'hit' : 'miss'
    if (node === undefined) return 'maybe'
    return rule.node === node ? 'hit' : 'miss'
  }
  return target.kind === 'workspace' && rule.workspace === target.workspace ? 'hit' : 'miss'
}

/**
 * Evaluate one target against one permission set.
 *
 * `unresolved` is the fail-closed answer for a workspace whose node is not known:
 * a node-scoped rule might cover it, so the decision is not provable without
 * revealing which node owns the name. Callers must treat it exactly like `deny`.
 */
export function evaluateTarget(
  permissions: Permissions,
  target: Target,
  node?: string,
): TargetVerdict {
  let denied = false
  let deniedMaybe = false
  for (const rule of permissions.deny ?? []) {
    const relation = coverage(rule, target, node)
    if (relation === 'hit') {
      denied = true
      break
    }
    if (relation === 'maybe') deniedMaybe = true
  }
  if (denied) return 'deny'

  if (permissions.allow !== undefined) {
    let allowed = false
    let allowedMaybe = false
    for (const rule of permissions.allow) {
      const relation = coverage(rule, target, node)
      if (relation === 'hit') {
        allowed = true
        break
      }
      if (relation === 'maybe') allowedMaybe = true
    }
    if (!allowed) return allowedMaybe ? 'unresolved' : 'deny'
  }

  return deniedMaybe ? 'unresolved' : 'allow'
}

/**
 * One refusal shape, identical for every denial and for every unprovable case.
 *
 * The reason a target was refused is itself information: saying "denied" for a
 * workspace that resolved on a forbidden node and "unresolved" for one that does
 * not exist would tell a caller which of the two is true. Only the target string
 * the caller already wrote travels back.
 */
function refusal(target: Target): CoreError {
  return new CoreError(
    'target_denied',
    `${formatTarget(target)} is outside this agent's permissions`,
    { target: formatTarget(target) },
  )
}

/**
 * Refuse one target unless its permission decision is `allow`.
 *
 * This answers permissions only; it neither looks a workspace up nor reports
 * whether a target exists. `node` is the workspace's known node, when there is
 * one; omitting it for a workspace makes any node-scoped rule fail closed.
 */
export function assertTargetAllowed(permissions: Permissions, target: Target, node?: string): void {
  const verdict = evaluateTarget(permissions, target, node)
  if (verdict !== 'allow') throw refusal(target)
}

/**
 * Authorize one target and return it with the workspace node decided.
 *
 * Authorization always runs before existence is reported. A denied or
 * unprovable target answers `target_denied` whether or not it exists, so an
 * unauthorized caller cannot tell a hidden workspace from a missing one. Only an
 * authorized target can surface `target_invalid` for an unknown or ambiguous
 * workspace name.
 */
export function authorizeTarget(
  permissions: Permissions,
  target: Target,
  locator: WorkspaceLocator,
): ResolvedTarget {
  if (target.kind === 'global') {
    assertTargetAllowed(permissions, target)
    return { kind: 'global' }
  }
  if (target.kind === 'node') {
    assertTargetAllowed(permissions, target)
    return { kind: 'node', node: target.node }
  }

  const location = locator.locate(target.workspace)
  const node = location.kind === 'unique' ? location.node : undefined
  assertTargetAllowed(permissions, target, node)

  if (location.kind === 'unique') {
    return { kind: 'workspace', node: location.node, workspace: target.workspace }
  }
  if (location.kind === 'unknown') {
    throw new CoreError('target_invalid', `workspace ${target.workspace} is not open on any node`, {
      reason: 'workspace_unknown',
      workspace: target.workspace,
    })
  }
  throw new CoreError(
    'target_invalid',
    `workspace ${target.workspace} is reported by several nodes`,
    { reason: 'workspace_ambiguous', workspace: target.workspace, nodes: [...location.nodes] },
  )
}

/**
 * One symbolic target: a shape whose coverage stands for a whole class.
 *
 * An absent `node` means "a node no rule names", and an absent `workspace`
 * means "a workspace name no rule names". Both are exact representatives, not
 * wildcards: no node or workspace rule can match them, which is precisely how
 * every unnamed target behaves.
 */
interface SymbolicTarget {
  readonly kind: Target['kind']
  readonly node?: string
  readonly workspace?: string
}

function coversSymbol(rule: Target, target: SymbolicTarget): boolean {
  if (rule.kind === 'global') return target.kind === 'global'
  if (rule.kind === 'node') {
    return target.kind !== 'global' && target.node !== undefined && rule.node === target.node
  }
  return (
    target.kind === 'workspace' &&
    target.workspace !== undefined &&
    rule.workspace === target.workspace
  )
}

function allows(permissions: Permissions, target: SymbolicTarget): boolean {
  if (
    permissions.allow !== undefined &&
    !permissions.allow.some((rule) => coversSymbol(rule, target))
  ) {
    return false
  }
  return !(permissions.deny ?? []).some((rule) => coversSymbol(rule, target))
}

/**
 * Every target class the two sets can distinguish.
 *
 * Rules only name finitely many nodes and workspaces, so coverage is constant
 * within one class: `global`, each named node (also standing for its unnamed
 * workspaces), an unnamed node (also standing for an unnamed workspace on it),
 * each named workspace on an unnamed node, and each named workspace on each named
 * node. Checking these covers every possible target.
 */
function* symbolicTargets(...sets: readonly Permissions[]): Iterable<SymbolicTarget> {
  const nodes = new Set<string>()
  const workspaces = new Set<string>()
  for (const permissions of sets) {
    for (const rules of [permissions.allow, permissions.deny]) {
      for (const rule of rules ?? []) {
        if (rule.kind === 'node') nodes.add(rule.node)
        if (rule.kind === 'workspace') workspaces.add(rule.workspace)
      }
    }
  }
  const namedNodes = [...nodes].toSorted((left, right) =>
    left < right ? -1 : left > right ? 1 : 0,
  )
  const namedWorkspaces = [...workspaces].toSorted((left, right) =>
    left < right ? -1 : left > right ? 1 : 0,
  )

  yield { kind: 'global' }
  yield { kind: 'node' }
  for (const node of namedNodes) yield { kind: 'node', node }
  for (const workspace of namedWorkspaces) {
    yield { kind: 'workspace', workspace }
    for (const node of namedNodes) yield { kind: 'workspace', node, workspace }
  }
}

function describeSymbolic(target: SymbolicTarget): string {
  if (target.kind === 'global') return 'global'
  const node = target.node ?? '*'
  return target.kind === 'node' ? `node:${node}` : `ws:${target.workspace ?? '*'} on node:${node}`
}

/** Whether every target the child allows is also allowed by the parent. */
export function isPermissionsSubset(parent: Permissions, child: Permissions): boolean {
  for (const target of symbolicTargets(parent, child)) {
    if (allows(child, target) && !allows(parent, target)) return false
  }
  return true
}

/** Compare effective authority, rather than the spelling or order of rules. */
export function arePermissionsEqual(left: Permissions, right: Permissions): boolean {
  if (left === right) return true
  for (const target of symbolicTargets(left, right)) {
    if (allows(left, target) !== allows(right, target)) return false
  }
  return true
}

/**
 * Refuse child permissions that reach beyond the parent's.
 *
 * A child allow list may narrow the parent's, and a child deny list may shrink
 * further; neither can widen. The first target class that the child allows and
 * the parent does not is reported as `target_denied`.
 */
export function assertPermissionsSubset(parent: Permissions, child: Permissions): void {
  for (const target of symbolicTargets(parent, child)) {
    if (!allows(child, target) || allows(parent, target)) continue
    throw new CoreError('target_denied', 'child permissions exceed the parent permissions', {
      reason: 'permissions_not_subset',
      target: describeSymbolic(target),
    })
  }
}
