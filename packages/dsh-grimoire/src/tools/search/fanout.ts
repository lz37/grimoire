/** Bounded fan-out and deterministic aggregation for `res search`. */
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import {
  describeError,
  isSigilError,
  SigilError,
  METHOD_SEARCH_GLOB,
  METHOD_SEARCH_GREP,
  type NodeRegistry,
} from 'sigil'
import { authorizeCall } from '#src/authorize'
import type { RemoteLink } from '#src/tools/remote'
import type { GrantSubject, GrantTable } from '#src/grant'
import {
  planSearchScopes,
  type PlannedSearchRoot,
  type SearchScopeConfig,
} from '#src/tools/search/scope'
import { validateGlobResult, validateGrepResult } from '#src/tools/search/wire'
import type { WorkspaceCatalog } from '#src/resources/workspace-catalog'

/** Full execution budget for one aggregate search. */
export interface SearchFanoutConfig extends SearchScopeConfig {
  /** Maximum remote requests in flight across every node. */
  readonly concurrency: number
  /** Overall relative deadline; each request receives the remaining time. */
  readonly deadlineMs: number
  /** Per-root early-stop cap enforced by weaved. */
  readonly maxResultsPerRoot: number
}

/** One model-visible aggregate search call. */
export interface SearchFanoutArguments {
  readonly scope: string | readonly string[]
  readonly pattern: string
  readonly kind?: 'glob' | 'grep'
  readonly mode?: 'matches' | 'count'
  readonly include?: string
  readonly ignore_case?: boolean
  readonly limit?: number
}

/** Dependencies stay identical to the other remote tools: no host filesystem. */
export interface SearchFanoutDeps {
  readonly registry: NodeRegistry
  readonly catalog: WorkspaceCatalog
  readonly linkFor: (nodeId: string) => RemoteLink | undefined
  /** Deployment grant table; every root is checked against the caller's grant. */
  readonly grants?: GrantTable
}

/** Caller identity and cancellation from the tool runtime. */
export interface SearchFanoutExec {
  readonly signal: AbortSignal
  /** Audit label carried on every frame. */
  readonly agent?: string
  /** The calling Agent itself, which is what grant resolution reads. */
  readonly subject?: GrantSubject
}

interface AggregateMatch {
  readonly node: string
  readonly workspace?: string
  readonly path: string
  readonly line?: number
  readonly text?: string
}

interface AggregateCount {
  readonly node: string
  readonly workspace?: string
  readonly path: string
  readonly count: number
  readonly truncated: boolean
}

interface SkippedRoot {
  readonly node: string
  readonly workspace?: string
  readonly path: string
  readonly code: string
  readonly message: string
}

function compareText(left: string | undefined, right: string | undefined): number {
  const a = left ?? ''
  const b = right ?? ''
  return a < b ? -1 : a > b ? 1 : 0
}

function compareRoots(
  left: { readonly node: string; readonly workspace?: string; readonly path: string },
  right: { readonly node: string; readonly workspace?: string; readonly path: string },
): number {
  return (
    compareText(left.node, right.node) ||
    compareText(left.workspace, right.workspace) ||
    compareText(left.path, right.path)
  )
}

function jsonMatch(match: AggregateMatch): JsonValue {
  return {
    node: match.node,
    ...(match.workspace === undefined ? {} : { workspace: match.workspace }),
    path: match.path,
    ...(match.line === undefined ? {} : { line: match.line }),
    ...(match.text === undefined ? {} : { text: match.text }),
  }
}

function jsonCount(count: AggregateCount): JsonValue {
  return {
    node: count.node,
    ...(count.workspace === undefined ? {} : { workspace: count.workspace }),
    path: count.path,
    count: count.count,
    truncated: count.truncated,
  }
}

function jsonSkipped(skipped: SkippedRoot): JsonValue {
  return {
    node: skipped.node,
    ...(skipped.workspace === undefined ? {} : { workspace: skipped.workspace }),
    path: skipped.path,
    code: skipped.code,
    message: skipped.message,
  }
}

function toSkippedRoot(root: PlannedSearchRoot, error: unknown): SkippedRoot {
  return {
    node: root.node,
    ...(root.workspace === undefined ? {} : { workspace: root.workspace }),
    path: root.path,
    code: isSigilError(error) ? error.code : 'upstream_error',
    message: describeError(error),
  }
}

function validateArguments(args: SearchFanoutArguments): {
  readonly kind: 'glob' | 'grep'
  readonly mode: 'matches' | 'count'
} {
  const kind = args.kind ?? 'grep'
  const mode = args.mode ?? 'matches'
  if (kind === 'glob' ? args.pattern.trim().length === 0 : args.pattern.length === 0) {
    throw new SigilError('bad_frame', `${kind} pattern must be a non-empty string`)
  }
  if (kind === 'glob' && (args.include !== undefined || args.ignore_case !== undefined)) {
    throw new SigilError('bad_frame', 'include and ignore_case are grep-only options')
  }
  if (kind === 'grep' && args.include !== undefined && args.include.trim().length === 0) {
    throw new SigilError('bad_frame', 'include must be a non-empty root-relative glob')
  }
  return { kind, mode }
}

/**
 * Plan, execute, and merge one aggregate search.
 *
 * A failed root never discards another root's answer. Overall timeout is
 * different from caller cancellation: timeout retains completed roots and marks
 * every unfinished root skipped; caller cancellation rejects the whole call.
 */
export async function executeSearchFanout(
  deps: SearchFanoutDeps,
  config: SearchFanoutConfig,
  args: SearchFanoutArguments,
  exec: SearchFanoutExec,
): Promise<JsonValue> {
  const { kind, mode } = validateArguments(args)
  const plan = planSearchScopes(args.scope, deps.registry, deps.catalog, config, args.limit)
  if (exec.signal.aborted) throw new SigilError('cancelled', 'res search was cancelled')
  const deadline = Date.now() + config.deadlineMs
  const matches: AggregateMatch[] = []
  const counts: AggregateCount[] = []
  const failures: SkippedRoot[] = []
  let truncated = false
  let next = 0

  async function worker(): Promise<void> {
    while (!exec.signal.aborted) {
      const index = next
      next += 1
      const root = plan.roots[index]
      if (root === undefined) return
      const remaining = deadline - Date.now()
      if (remaining <= 0) {
        failures.push(
          toSkippedRoot(root, new SigilError('timeout', 'overall search deadline elapsed')),
        )
        continue
      }
      try {
        // Local authorization is per root: an Agent that was never granted this node
        // is reported as a skipped root, exactly like a root this node cannot serve,
        // and no frame is sent for it. The roots themselves travel with the request
        // because only the node can decide what a path means after canonicalization.
        // The plan already pinned this root's node identity by `node_id`, so the
        // decision here is the grant verdict alone: `link: false` leaves resolution
        // to the checks below instead of re-resolving the name to a different node.
        const { grantRoots } = authorizeCall(deps, { agent: exec.subject }, root.node, {
          link: false,
        })
        const meta = deps.registry.get(root.nodeId)
        if (meta === undefined || meta.name !== root.node || meta.status !== 'online') {
          throw new SigilError('node_offline', `node ${root.node} is offline or was replaced`)
        }
        const link = deps.linkFor(root.nodeId)
        if (link === undefined)
          throw new SigilError('node_offline', `node ${root.node} has no live link`)
        const method = kind === 'glob' ? METHOD_SEARCH_GLOB : METHOD_SEARCH_GREP
        const params =
          kind === 'glob'
            ? {
                path: root.path,
                pattern: args.pattern,
                max_results: config.maxResultsPerRoot,
                ...(root.workspace === undefined ? {} : { workspace: root.workspace }),
              }
            : {
                path: root.path,
                pattern: args.pattern,
                max_results: config.maxResultsPerRoot,
                ...(args.include === undefined ? {} : { include: args.include }),
                ...(args.ignore_case === undefined ? {} : { ignore_case: args.ignore_case }),
                ...(root.workspace === undefined ? {} : { workspace: root.workspace }),
              }
        const raw = await link.request(method, params, {
          deadlineMs: remaining,
          signal: exec.signal,
          grantRoots,
          ...(exec.agent === undefined ? {} : { agent: exec.agent }),
        })
        if (kind === 'glob') {
          const answer = validateGlobResult(raw, root.node)
          truncated ||= answer.truncated
          const workspace = answer.workspace ?? root.workspace
          if (mode === 'count') {
            counts.push({
              node: root.node,
              ...(workspace === undefined ? {} : { workspace }),
              path: answer.path,
              count: answer.matches.length,
              truncated: answer.truncated,
            })
          } else {
            for (const match of answer.matches) {
              matches.push({
                node: root.node,
                ...(workspace === undefined ? {} : { workspace }),
                path: match.path,
              })
            }
          }
        } else {
          const answer = validateGrepResult(raw, root.node)
          truncated ||= answer.truncated
          const workspace = answer.workspace ?? root.workspace
          if (mode === 'count') {
            counts.push({
              node: root.node,
              ...(workspace === undefined ? {} : { workspace }),
              path: answer.path,
              count: answer.matches.length,
              truncated: answer.truncated,
            })
          } else {
            for (const match of answer.matches) {
              matches.push({
                node: root.node,
                ...(workspace === undefined ? {} : { workspace }),
                path: match.path,
                line: match.line,
                text: match.text,
              })
            }
          }
        }
      } catch (error) {
        if (!exec.signal.aborted) failures.push(toSkippedRoot(root, error))
      }
    }
  }

  await Promise.all(
    Array.from({ length: Math.min(config.concurrency, plan.roots.length) }, async () => worker()),
  )
  if (exec.signal.aborted) throw new SigilError('cancelled', 'res search was cancelled')

  matches.sort((left, right) => compareRoots(left, right) || (left.line ?? 0) - (right.line ?? 0))
  counts.sort(compareRoots)
  failures.sort(compareRoots)
  const coverage = {
    limit: plan.limit,
    machines: plan.matchedMachines,
    roots: plan.roots.length,
    skipped: failures.length,
    truncated,
  }
  return {
    action: 'search',
    kind,
    mode,
    ...(mode === 'count' ? { counts: counts.map(jsonCount) } : { matches: matches.map(jsonMatch) }),
    skipped: failures.map(jsonSkipped),
    partial: failures.length > 0,
    coverage,
  }
}
