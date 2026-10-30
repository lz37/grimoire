/**
 * `res search` scope planning: the model's scope becomes concrete roots, and
 * nothing else happens.
 *
 * A scope is a `res://fs/<node>/ws/<workspace>[/<path>]` or
 * `res://fs/<node>/abs/<path>` address, or a list of them. Only the node and
 * workspace segments are name globs (`*` any run, `?` one character); the path
 * tail is literal, and an `abs` root is a whole target path, so neither may be
 * widened by a wildcard. A wildcard in the wrong place is `scope_invalid`, not
 * a guess: silently treating a pattern as literal would search something the
 * model did not ask for.
 *
 * Planning is pure: it reads the node registry and the workspace mirror, and
 * returns roots. No node is contacted, no request is built, and an over-budget
 * scope fails before the fan-out has a chance to run. That is what lets the
 * budget be a hard pre-condition instead of a truncation of live requests.
 *
 * Budgets count machines, not patterns:
 *
 * - `maxMachines` caps the distinct nodes the final roots touch, whether they
 *   came from a wildcard or from explicitly listed roots.
 * - `fraction` caps that at `max(1, ceil(online * fraction))`, so a small
 *   cluster still allows one machine; `null` disables the proportional cap.
 * - the caller's `limit` only tightens: the effective cap is the smallest of
 *   the three.
 * - `maxRootsPerMachine` separately caps how many roots ONE node contributes
 *   through a workspace wildcard. Explicit roots do not consume that quota,
 *   because they were named by the model rather than expanded by us.
 *
 * Expansion is over every registered node, offline ones included: an offline
 * node's mirrored workspaces are still roots the model asked for, and the
 * fan-out reports them under `skipped` instead of this planner hiding them.
 * Duplicates are dropped by `(node, workspace, path)`, and roots are sorted by
 * node, then workspace, then path, so two identical scopes always produce the
 * same plan.
 */
import { SigilError } from '#src/errors'
import { FS_FORM_ABS, FS_FORM_WS, RES_FS_ROOT, parseFsSearchPath } from '#src/tools/fs/path'
import { isNameGlob, isWorkspaceName, nodeNameMatcher } from '#src/resources/res-path'
import type { NodeRegistry } from '#src/sigil/registry'
import type { WorkspaceCatalog } from '#src/resources/workspace-catalog'

/** Machine budget for one `res search` call. */
export interface SearchScopeConfig {
  /** Distinct nodes one call may involve. */
  readonly maxMachines: number
  /** Share of the online machines one call may involve; `null` disables it. */
  readonly fraction: number | null
  /** Roots one node may contribute through a workspace wildcard. */
  readonly maxRootsPerMachine: number
}

/** One concrete root a fan-out can send `search.*` to. */
export interface PlannedSearchRoot {
  /** Registry name of the node the root lives on. */
  readonly node: string
  /** Identity of that node when the plan was made. */
  readonly nodeId: string
  /** Workspace the path is relative to, absent for an absolute root. */
  readonly workspace?: string
  /** Workspace-relative root (`"src/api"`, `"."`) or target-native absolute path. */
  readonly path: string
  /** Whether a workspace wildcard produced this root. */
  readonly fromWorkspaceWildcard: boolean
}

/** A finished scope: what to search, and the budget it was admitted under. */
export interface SearchPlan {
  /** Deduplicated roots, ordered by node, workspace, then path. */
  readonly roots: readonly PlannedSearchRoot[]
  /** Effective machine cap the plan was admitted under. */
  readonly limit: number
  /** Distinct nodes the roots touch. */
  readonly matchedMachines: number
  /** Nodes the registry reports online when the plan was made. */
  readonly onlineMachines: number
}

/**
 * One scope entry, classified by which segments are patterns.
 *
 * The distinction is what makes the catalog optional: an exact workspace name
 * is a valid root whether or not the mirror has heard of it, while a workspace
 * glob can only expand over mirrored names.
 */
type ScopeSelection =
  | { readonly kind: 'abs'; readonly node: string; readonly path: string }
  | {
      readonly kind: 'ws'
      readonly node: string
      readonly workspace: string
      readonly path: string
    }
  | {
      readonly kind: 'node-glob'
      readonly nodeGlob: string
      readonly workspace: string
      readonly path: string
    }
  | {
      readonly kind: 'ws-glob'
      readonly node: string
      readonly workspaceGlob: string
      readonly path: string
    }
  | {
      readonly kind: 'glob'
      readonly nodeGlob: string
      readonly workspaceGlob: string
      readonly path: string
    }

/** One expanded root before deduplication. */
interface Candidate {
  readonly node: string
  readonly nodeId: string
  readonly workspace: string | undefined
  readonly path: string
  readonly fromWorkspaceWildcard: boolean
}

const SCOPE_PREFIX = `${RES_FS_ROOT}/`
const WILDCARD = /[*?]/u
const HINT_EMPTY =
  'no node or workspace matched the scope; check node names with res list and workspace names with res://ws/<node>'
const HINT_MACHINES =
  'narrow the node glob, name explicit roots, or raise maxMachines / fraction in the search settings'
const HINT_ROOTS =
  'name the workspaces you need explicitly, or raise maxRootsPerMachine in the search settings'

/**
 * Refuse one scope entry.
 * @param message - what is wrong, in terms of the address the model wrote.
 */
function refuseScope(message: string): never {
  throw new SigilError('scope_invalid', message)
}

/**
 * Resolve the path after a workspace segment exactly as `fs.*` would.
 *
 * The tail is checked against a probe address with literal names because the
 * real node and workspace segments may be globs, and the grammar of the tail
 * does not depend on which names they resolve to: a NUL, an absolute head, or
 * a `..` segment is refused here rather than once per expanded workspace.
 *
 * @param tail - everything after `ws/<workspace>`, still URI-spelled.
 * @returns `"."` for the workspace root, else the tail exactly as written.
 */
function workspaceRootPath(tail: string): string {
  const probe = tail.length === 0 ? `${RES_FS_ROOT}/n/ws/w` : `${RES_FS_ROOT}/n/ws/w/${tail}`
  const parsed = parseFsSearchPath(probe)
  if (!parsed.ok) {
    refuseScope(
      `the path after the workspace segment is not usable inside a workspace: ${parsed.detail}`,
    )
  }
  return parsed.target.path
}

/**
 * Parse one `ws/` scope entry.
 * @param node - the node segment, already known to be a name or name glob.
 * @param segments - the entry split after `res://fs/`.
 * @returns the selection, with the node/workspace pattern split recorded.
 */
function parseWorkspaceScope(node: string, segments: readonly string[]): ScopeSelection {
  const name = segments[2]
  if (name === undefined || name.length === 0) {
    refuseScope(
      'ws/ needs a workspace name or name glob after it, as in res://fs/<node>/ws/* or res://fs/<node>/ws/<workspace>',
    )
  }
  const tail = segments.slice(3).join('/')
  if (WILDCARD.test(tail)) {
    refuseScope(
      `only the node and workspace segments may contain a wildcard; the path ${JSON.stringify(tail)} after them is literal`,
    )
  }
  const path = workspaceRootPath(tail)
  const nodeGlob = WILDCARD.test(node)
  const workspaceGlob = WILDCARD.test(name)
  if (workspaceGlob) {
    if (!isNameGlob(name)) {
      refuseScope(
        `${JSON.stringify(name)} is not a workspace name glob; names are lowercase letters, digits, ".", "_" and "-", and a glob adds only "*" and "?"`,
      )
    }
  } else if (!isWorkspaceName(name)) {
    refuseScope(
      `${JSON.stringify(name)} is not a workspace name; names are lowercase letters, digits, ".", "_" and "-", with no wildcards or slashes`,
    )
  }
  if (!nodeGlob && !workspaceGlob) return { kind: 'ws', node, workspace: name, path }
  if (!nodeGlob) return { kind: 'ws-glob', node, workspaceGlob: name, path }
  if (!workspaceGlob) return { kind: 'node-glob', nodeGlob: node, workspace: name, path }
  return { kind: 'glob', nodeGlob: node, workspaceGlob: name, path }
}

/**
 * Parse one `abs/` scope entry.
 * @param value - the entry, which is also the probe for its own path grammar.
 * @param node - the node segment, already known to be a name or name glob.
 * @param segments - the entry split after `res://fs/`.
 * @returns the selection with the resolved absolute path.
 */
function parseAbsoluteScope(
  value: string,
  node: string,
  segments: readonly string[],
): ScopeSelection {
  if (WILDCARD.test(node)) {
    refuseScope(
      'an abs root is a whole target path, so its node segment cannot contain a wildcard; name the node exactly or use the ws form',
    )
  }
  const tail = segments.slice(2).join('/')
  if (tail.length === 0) {
    refuseScope('abs/ needs a target path, as in res://fs/<node>/abs/home/me/project')
  }
  if (WILDCARD.test(tail)) {
    refuseScope(
      `an abs root is literal, so ${JSON.stringify(tail)} cannot contain a wildcard; fanning out across roots is the ws form's job`,
    )
  }
  const parsed = parseFsSearchPath(value)
  if (!parsed.ok) refuseScope(`the abs path is not usable as a root: ${parsed.detail}`)
  return { kind: 'abs', node, path: parsed.target.path }
}

/**
 * Parse one scope entry into the pieces expansion needs.
 * @param value - one address from the model's scope.
 * @returns the classified selection.
 * @throws HarnessError `scope_invalid` for any address this tool cannot plan.
 */
function parseScopeEntry(value: string): ScopeSelection {
  if (value.includes('\0')) refuseScope('a scope may not contain a NUL byte')
  if (!value.startsWith(SCOPE_PREFIX)) {
    refuseScope(
      `a scope is a ${RES_FS_ROOT} address such as res://fs/<node>/ws/<workspace> or res://fs/<node>/abs/<path>, not ${JSON.stringify(value)}`,
    )
  }
  const segments = value.slice(SCOPE_PREFIX.length).split('/')
  const node = segments[0]
  if (node.length === 0) {
    refuseScope(
      'a scope needs a node segment: res://fs/<node>/ws/<workspace> or res://fs/<node>/abs/<path>',
    )
  }
  if (!isNameGlob(node)) {
    refuseScope(
      `${JSON.stringify(node)} is not a node name or name glob; names are lowercase letters, digits, ".", "_" and "-", and a glob adds only "*" and "?"`,
    )
  }
  const form = segments[1]
  if (form === FS_FORM_WS) return parseWorkspaceScope(node, segments)
  if (form === FS_FORM_ABS) return parseAbsoluteScope(value, node, segments)
  return refuseScope(
    form === undefined
      ? 'a scope needs a form: res://fs/<node>/ws/<workspace> or res://fs/<node>/abs/<path>'
      : `res://fs/<node>/ has exactly two forms, ws/ and abs/, so ${JSON.stringify(form)} is neither`,
  )
}

/**
 * Expand one selection into candidate roots.
 * @param selection - one parsed scope entry.
 * @param registry - node identities and liveness.
 * @param catalog - the workspace mirror wildcards expand over.
 * @param out - accumulator; order is normalized after every entry is expanded.
 */
function collectScope(
  selection: ScopeSelection,
  registry: NodeRegistry,
  catalog: WorkspaceCatalog,
  out: Candidate[],
): void {
  switch (selection.kind) {
    case 'abs': {
      const nodeId = registry.findByName(selection.node)?.node_id
      if (nodeId === undefined) return
      out.push({
        node: selection.node,
        nodeId,
        workspace: undefined,
        path: selection.path,
        fromWorkspaceWildcard: false,
      })
      return
    }
    case 'ws': {
      const nodeId = registry.findByName(selection.node)?.node_id
      if (nodeId === undefined) return
      out.push({
        node: selection.node,
        nodeId,
        workspace: selection.workspace,
        path: selection.path,
        fromWorkspaceWildcard: false,
      })
      return
    }
    case 'node-glob':
      for (const meta of registry.list(selection.nodeGlob)) {
        out.push({
          node: meta.name,
          nodeId: meta.node_id,
          workspace: selection.workspace,
          path: selection.path,
          fromWorkspaceWildcard: false,
        })
      }
      return
    case 'ws-glob': {
      const nodeId = registry.findByName(selection.node)?.node_id
      if (nodeId === undefined) return
      const matches = nodeNameMatcher(selection.workspaceGlob)
      for (const entry of catalog.list(selection.node)) {
        if (!matches(entry.name)) continue
        out.push({
          node: selection.node,
          nodeId,
          workspace: entry.name,
          path: selection.path,
          fromWorkspaceWildcard: true,
        })
      }
      return
    }
    case 'glob': {
      const matches = nodeNameMatcher(selection.workspaceGlob)
      for (const meta of registry.list(selection.nodeGlob)) {
        for (const entry of catalog.list(meta.name)) {
          if (!matches(entry.name)) continue
          out.push({
            node: meta.name,
            nodeId: meta.node_id,
            workspace: entry.name,
            path: selection.path,
            fromWorkspaceWildcard: true,
          })
        }
      }
      return
    }
  }
}

/**
 * Bound one configured count.
 * @param value - the configured number.
 * @param name - setting name for the failure message.
 * @returns the number, when it is a positive safe integer.
 * @throws HarnessError `bad_frame` for anything a count cannot be.
 */
function positiveInteger(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new SigilError('bad_frame', `${name} must be a positive integer, not ${String(value)}`)
  }
  return value
}

/**
 * The proportional machine cap.
 * @param fraction - share of the online machines, or `null` when disabled.
 * @param onlineMachines - machines the registry reports online right now.
 * @returns the cap, always at least one so a cluster of one is usable.
 */
function fractionLimit(fraction: number | null, onlineMachines: number): number {
  if (fraction === null) return Number.POSITIVE_INFINITY
  if (!Number.isFinite(fraction) || fraction <= 0) {
    throw new SigilError(
      'bad_frame',
      `fraction must be null or a positive number, not ${String(fraction)}`,
    )
  }
  return Math.max(1, Math.ceil(onlineMachines * fraction))
}

/**
 * Plan one `res search` call.
 *
 * @param scope - one scope address, or a list of them; there is no default.
 * @param registry - admitted nodes, their identities, and their liveness.
 * @param catalog - mirrored workspace names and roots.
 * @param config - machine and per-machine root budgets.
 * @param limit - optional caller cap; it can only tighten the configured budget.
 * @returns the deduplicated, sorted roots and the budget they were admitted under.
 * @throws HarnessError `scope_invalid` for a malformed address, `bad_frame` for
 *   a budget that is not a positive integer, `node_unknown` for an exactly
 *   named node the registry does not know, `scope_empty` when nothing matches,
 *   and `scope_too_broad` when the plan exceeds the machine or per-node budget.
 */
export function planSearchScopes(
  scope: string | readonly string[],
  registry: NodeRegistry,
  catalog: WorkspaceCatalog,
  config: SearchScopeConfig,
  limit?: number,
): SearchPlan {
  const entries = typeof scope === 'string' ? [scope] : scope
  const selections = entries.map(parseScopeEntry)
  const maxMachines = positiveInteger(config.maxMachines, 'maxMachines')
  const maxRootsPerMachine = positiveInteger(config.maxRootsPerMachine, 'maxRootsPerMachine')
  const onlineMachines = registry.list().filter((meta) => meta.status === 'online').length
  const requested = limit === undefined ? Number.POSITIVE_INFINITY : positiveInteger(limit, 'limit')
  const budget = Math.min(maxMachines, fractionLimit(config.fraction, onlineMachines), requested)

  const candidates: Candidate[] = []
  for (const selection of selections) collectScope(selection, registry, catalog, candidates)

  const unique = new Map<string, PlannedSearchRoot>()
  for (const candidate of candidates) {
    const key = `${candidate.node}\u0000${candidate.workspace ?? ''}\u0000${candidate.path}`
    if (unique.has(key)) continue
    unique.set(key, {
      node: candidate.node,
      nodeId: candidate.nodeId,
      path: candidate.path,
      fromWorkspaceWildcard: candidate.fromWorkspaceWildcard,
      ...(candidate.workspace === undefined ? {} : { workspace: candidate.workspace }),
    })
  }
  const roots = [...unique.values()].toSorted((left, right) => {
    if (left.node !== right.node) return left.node < right.node ? -1 : 1
    const leftWorkspace = left.workspace ?? ''
    const rightWorkspace = right.workspace ?? ''
    if (leftWorkspace !== rightWorkspace) return leftWorkspace < rightWorkspace ? -1 : 1
    return left.path < right.path ? -1 : left.path > right.path ? 1 : 0
  })
  if (roots.length === 0) {
    throw new SigilError(
      'scope_empty',
      `scope ${JSON.stringify(scope)} matches no root; ${HINT_EMPTY}`,
      { data: { matched_machines: 0, online_machines: onlineMachines, hint: HINT_EMPTY } },
    )
  }

  const matchedMachines = new Set(roots.map((root) => root.node)).size
  const wildcardRoots = new Map<string, number>()
  for (const root of roots) {
    if (!root.fromWorkspaceWildcard) continue
    wildcardRoots.set(root.node, (wildcardRoots.get(root.node) ?? 0) + 1)
  }
  for (const [node, count] of [...wildcardRoots].toSorted(([left], [right]) =>
    left < right ? -1 : left > right ? 1 : 0,
  )) {
    if (count <= maxRootsPerMachine) continue
    throw new SigilError(
      'scope_too_broad',
      `${node}: the workspace wildcard expands to ${count} roots, but one machine may contribute at most ${maxRootsPerMachine}; ${HINT_ROOTS}`,
      {
        data: {
          limit: budget,
          matched_machines: matchedMachines,
          online_machines: onlineMachines,
          node,
          matched_roots: count,
          hint: HINT_ROOTS,
        },
      },
    )
  }
  if (matchedMachines > budget) {
    throw new SigilError(
      'scope_too_broad',
      `the scope matches ${matchedMachines} machines, but this call may touch at most ${budget} (maxMachines ${maxMachines}, fraction ${config.fraction === null ? 'disabled' : String(config.fraction)}, ${onlineMachines} online); ${HINT_MACHINES}`,
      {
        data: {
          limit: budget,
          matched_machines: matchedMachines,
          online_machines: onlineMachines,
          hint: HINT_MACHINES,
        },
      },
    )
  }
  return { roots, limit: budget, matchedMachines, onlineMachines }
}
