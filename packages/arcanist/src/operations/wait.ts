import { CoreError } from '#arcanist/domain/errors'
import { authorizeTarget, evaluateTarget } from '#arcanist/domain/permissions'
import { formatTarget, selectTarget } from '#arcanist/domain/target'
import { operationAccess } from '#arcanist/operations/access'
import { waitProduced } from '#arcanist/sources/wait'

import type { AgentAccess } from '#arcanist/domain/access'
import type { ResolvedTarget, WorkspaceLocator } from '#arcanist/domain/target'
import type { WaitInput, WaitJobRef, WaitMode } from '#arcanist/sources/types'
import type { Operation, ValidatedArgs } from '#arcanist/tools/pipeline'
import type { Produced } from '#arcanist/tools/produced'
import type { OperationTable } from '#arcanist/tools/registry'
import type { ToolContext } from '#arcanist/tools/spec'

/** The wait budget a call gets when it names none. */
export const DEFAULT_WAIT_TIMEOUT_MS = 30_000

/** The largest wait budget a call may name. */
export const MAX_WAIT_TIMEOUT_MS = 600_000

/** One job reference as the caller wrote it: a target is optional. */
export interface WaitJobRequest {
  readonly target?: string
  readonly id: string
}

/** One wait request after defaults, before target resolution. */
export interface WaitRequest {
  readonly jobs: readonly WaitJobRequest[]
  readonly subagents: readonly string[]
  readonly mode: WaitMode
  readonly timeoutMs: number
}

/** The raw wait fields either surface can carry; validation is the same. */
export interface WaitArgumentValues {
  readonly jobs?: unknown
  readonly subagents?: unknown
  readonly mode?: unknown
  readonly timeout?: unknown
}

function invalid(field: string, message: string): never {
  throw new CoreError('bad_frame', message, { reason: 'invalid_params', field })
}

function jobRequestsOf(value: unknown): WaitJobRequest[] {
  if (value === undefined) return []
  if (!Array.isArray(value)) invalid('jobs', 'jobs must be an array')
  const items: readonly unknown[] = value
  return items.map((item, index) => {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      invalid(`jobs[${index}]`, 'each job must be an object with an id')
    }
    const id: unknown = Reflect.get(item, 'id')
    if (typeof id !== 'string') invalid(`jobs[${index}].id`, 'each job needs a string id')
    const target: unknown = Reflect.get(item, 'target')
    if (target !== undefined && typeof target !== 'string') {
      invalid(`jobs[${index}].target`, 'a job target must be a string')
    }
    return target === undefined ? { id } : { target, id }
  })
}

function subagentIdsOf(value: unknown): string[] {
  if (value === undefined) return []
  if (!Array.isArray(value)) invalid('subagents', 'subagents must be an array of ids')
  return value.map((id, index) => {
    if (typeof id !== 'string') invalid(`subagents[${index}]`, 'each subagent id must be a string')
    return id
  })
}

function modeOf(value: unknown): WaitMode {
  if (value === undefined) return 'all'
  if (value === 'all' || value === 'any') return value
  return invalid('mode', 'mode must be all or any')
}

function timeoutOf(value: unknown): number {
  if (value === undefined) return DEFAULT_WAIT_TIMEOUT_MS
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
    invalid('timeout', 'timeout must be a safe integer in milliseconds')
  }
  if (value < 1 || value > MAX_WAIT_TIMEOUT_MS) {
    invalid('timeout', `timeout must be between 1 and ${MAX_WAIT_TIMEOUT_MS} milliseconds`)
  }
  return value
}

/**
 * Read and validate the wait fields the flat contract carries.
 *
 * At least one job or subagent is required: a wait for nothing would block for
 * a budget and answer with no reference, which is not a wait at all. Defaults
 * are `all` and 30 seconds; the caller's budget is capped at ten minutes.
 */
export function waitRequestOf(args: WaitArgumentValues): WaitRequest {
  const jobs = jobRequestsOf(args.jobs)
  const subagents = subagentIdsOf(args.subagents)
  if (jobs.length === 0 && subagents.length === 0) {
    invalid('jobs', 'wait needs at least one job or subagent')
  }
  return { jobs, subagents, mode: modeOf(args.mode), timeoutMs: timeoutOf(args.timeout) }
}

/** The node one authorized job target runs on; `global` is not a job target. */
function nodeOf(resolved: ResolvedTarget): string {
  if (resolved.kind === 'global') {
    throw new CoreError('target_invalid', 'global is not a job target', {
      reason: 'kind_not_allowed',
      kind: 'global',
      allowed: ['node', 'workspace'],
    })
  }
  return resolved.node
}

/** The original node as a copyable address this Agent may still use, when allowed. */
function nodeFallback(access: AgentAccess, node: string): string | undefined {
  if (evaluateTarget(access.permissions, { kind: 'node', node }, node) !== 'allow') return undefined
  return formatTarget({ kind: 'node', node })
}

/**
 * Recheck one settled reference against the current binding mirror.
 *
 * After confirming that the node identity hasn't changed, a workspace target is reusable only while the
 * alias still belongs uniquely to the original execution node and this Agent
 * may use it; otherwise an allowed original `node:` replaces it, and when
 * neither is usable the target is omitted so the answer never points at another
 * node's job.
 */
function settledTarget(
  access: AgentAccess,
  bindings: WorkspaceLocator,
  job: WaitJobRef,
): string | undefined {
  if (!job.target.startsWith('ws:')) return job.target
  const workspace = job.target.slice('ws:'.length)
  const location = bindings.locate(workspace)
  if (
    location.kind === 'unique' &&
    location.node === job.node &&
    evaluateTarget(access.permissions, { kind: 'workspace', workspace }, job.node) === 'allow'
  ) {
    return job.target
  }
  return nodeFallback(access, job.node)
}

/**
 * Authorize every reference before the wait reaches the port.
 *
 * Each job target is the caller's explicit `node:`/`ws:` spelling or their
 * default target, resolved and authorized through the same bindings the rest
 * of the core uses; authorization covers every reference, including a later
 * duplicate. Deduplication happens after resolution, by node and id, so two
 * spellings of one job wait once and keep the first authorized target spelling.
 * Subagents have no target and are deduplicated by id. The port performs
 * existence checks only after this.
 */
export async function settleWait(request: WaitRequest, ctx: ToolContext): Promise<Produced> {
  const access = operationAccess(ctx)
  const jobs: WaitJobRef[] = []
  const seenJobs = new Set<string>()
  const identities = new Map<string, string | undefined>()
  for (const job of request.jobs) {
    const target = selectTarget(job.target, access.defaultTarget, ['node', 'workspace'])
    const node = nodeOf(authorizeTarget(access.permissions, target, ctx.bindings))
    const key = `${node}\u0000${job.id}`
    if (seenJobs.has(key)) continue
    seenJobs.add(key)
    if (!identities.has(node)) identities.set(node, ctx.nodeId(node))
    jobs.push({ target: formatTarget(target), node, id: job.id })
  }

  const subagents: string[] = []
  const seenSubagents = new Set<string>()
  for (const id of request.subagents) {
    if (seenSubagents.has(id)) continue
    seenSubagents.add(id)
    subagents.push(id)
  }

  const input: WaitInput = {
    agentId: ctx.agentId,
    jobs,
    subagents,
    mode: request.mode,
    timeoutMs: request.timeoutMs,
    signal: ctx.signal,
  }
  const settled = await ctx.wait.settle(input)
  if (jobs.length === 0) return waitProduced(settled)
  for (const [alias, original] of identities) {
    if (original === undefined || original !== ctx.nodeId(alias)) identities.delete(alias)
  }
  const project = <T extends WaitJobRef>(job: T) => {
    const address = identities.has(job.node) ? settledTarget(access, ctx.bindings, job) : undefined
    if (address === job.target) return job
    const { target: _original, ...facts } = job
    return address === undefined ? facts : { ...facts, target: address }
  }
  return waitProduced({
    ...settled,
    jobs: settled.jobs.map(project),
    pendingJobs: settled.pendingJobs.map(project),
  })
}

/**
 * `wait.settle`: block until the requested references are terminal, a message
 * arrives, or the caller's budget expires.
 *
 * Completion advisories belong to the job or the subagent, never to this call,
 * and a timeout or cancellation returns pending references without stopping
 * the work they name.
 */
export const waitSettle: Operation = async (args: ValidatedArgs, ctx) =>
  settleWait(waitRequestOf(args), ctx)

/** The P9 wait adapter, keyed by the contract adapter name that selects it. */
export const waitOperations: OperationTable = {
  'wait.settle': waitSettle,
}
