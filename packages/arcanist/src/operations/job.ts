import { describeError, isSigilError } from 'sigil'

import { CoreError } from '#arcanist/domain/errors'
import { authorizeTarget, evaluateTarget } from '#arcanist/domain/permissions'
import { selectTarget } from '#arcanist/domain/target'
import { operationAccess } from '#arcanist/operations/access'
import { optionalString, optionalStrings, requiredString } from '#arcanist/operations/args'
import { operationScope } from '#arcanist/operations/scope'
import { textProduced } from '#arcanist/render/text'
import { BudgetError } from '#arcanist/runtime/budget'
import { controlId, stopJob } from '#arcanist/runtime/unseen-servant'
import { READ_CAPABILITIES } from '#arcanist/selection/capabilities'
import { readJobPage } from '#arcanist/selection/core'
import { assertSelector } from '#arcanist/selection/schema'

import type { JobInfo, ReadPage, RequestBinding } from 'sigil'

import type { Json } from '#arcanist/domain/errors'
import type { Permissions } from '#arcanist/domain/permissions'
import type { Scope } from '#arcanist/domain/scope'
import type { ResolvedTarget } from '#arcanist/domain/target'
import type { Dispatch } from '#arcanist/runtime/dispatch'
import type { ControllerJob } from '#arcanist/runtime/unseen-servant'
import type { JobViewResult } from '#arcanist/sources/types'
import type { Operation, OperationContext } from '#arcanist/tools/pipeline'
import type { Produced } from '#arcanist/tools/produced'
import type { OperationTable } from '#arcanist/tools/registry'

/** A resolved target a job control may address: `global` is never a job target. */
type JobResolvedTarget = Exclude<ResolvedTarget, { readonly kind: 'global' }>

/** One target a job listing will query, after resolution and authorization. */
interface JobTargetPlan {
  /** The caller-facing spelling, `node:<node>` or `ws:<workspace>`. */
  readonly target: string
  /** The node whose jobs this target reads. */
  readonly node: string
  /** The scope the job port receives. */
  readonly scope: Scope
  /** The authorized resolved reference this destination pins. */
  readonly resolved: JobResolvedTarget
  /** Captured dispatch authority; absent only in contexts without the runtime. */
  readonly route?: Dispatch
}

/** One target the node could not answer for, kept visible instead of dropped. */
interface JobTargetFailure {
  readonly target: string
  readonly code: string
  readonly message: string
}

/** One aggregated job row: the job plus the target it was read under. */
interface JobListRow {
  readonly target: string
  readonly node: string
  readonly job: JobInfo | ControllerJob
}

/**
 * Collapse several spellings of one node into one query.
 *
 * Two targets that resolve to the same node would otherwise list the same jobs
 * twice. The lexicographically first spelling represents the node, and the
 * final order is by that spelling, so the answer does not depend on the order
 * the caller wrote.
 */
function dedupeTargets(plans: readonly JobTargetPlan[]): JobTargetPlan[] {
  const byNode = new Map<string, JobTargetPlan>()
  for (const plan of plans) {
    const current = byNode.get(plan.node)
    if (current === undefined || plan.target < current.target) byNode.set(plan.node, plan)
  }
  return [...byNode.values()].toSorted((left, right) =>
    left.target < right.target ? -1 : left.target > right.target ? 1 : 0,
  )
}

/** The explicit targets, authorized before any node is asked anything. */
function explicitTargets(targets: readonly string[], ctx: OperationContext): JobTargetPlan[] {
  const { permissions } = operationAccess(ctx)
  const plans: JobTargetPlan[] = targets.map((raw) => {
    const target = selectTarget(raw, undefined, ['node', 'workspace'])
    const resolved = authorizeTarget(permissions, target, ctx.bindings)
    if (resolved.kind === 'workspace') {
      return {
        target: `ws:${resolved.workspace}`,
        node: resolved.node,
        scope: {
          node: resolved.node,
          workspace: resolved.workspace,
          root: ctx.bindings.root(resolved.node, resolved.workspace),
        },
        resolved,
      }
    }
    if (resolved.kind === 'global') {
      throw new CoreError('target_invalid', 'global is not a job target', {
        reason: 'kind_not_allowed',
        kind: 'global',
        allowed: ['node', 'workspace'],
      })
    }
    return {
      target: `node:${resolved.node}`,
      node: resolved.node,
      scope: { node: resolved.node },
      resolved,
    }
  })
  return plans
}

/** The nodes one allowed workspace rule names, when that rule authorizes it there. */
function workspaceNodes(
  permissions: Permissions,
  workspace: string,
  ctx: OperationContext,
): JobTargetPlan[] {
  const plans: JobTargetPlan[] = []
  for (const node of ctx.bindings.nodesFor(workspace)) {
    if (evaluateTarget(permissions, { kind: 'workspace', workspace }, node) !== 'allow') continue
    plans.push({
      target: `ws:${workspace}`,
      node,
      scope: { node, workspace, root: ctx.bindings.root(node, workspace) },
      resolved: { kind: 'workspace', node, workspace },
    })
  }
  return plans
}

/**
 * Every permission-visible target.
 *
 * A node target is visible when the node rule allows it. A workspace target is
 * visible when a workspace rule allows it and the mirror knows which node holds
 * that alias; an alias no node currently reports has no jobs to list. Both sets
 * collapse to the nodes they address, so each node is queried once.
 */
async function visibleTargets(ctx: OperationContext): Promise<JobTargetPlan[]> {
  const { permissions } = operationAccess(ctx)
  const nodes = await ctx.node.names(
    (node) => evaluateTarget(permissions, { kind: 'node', node }, node) === 'allow',
  )
  const plans: JobTargetPlan[] = nodes.map((node) => ({
    target: `node:${node}`,
    node,
    scope: { node },
    resolved: { kind: 'node', node },
  }))
  for (const rule of permissions.allow ?? []) {
    if (rule.kind !== 'workspace') continue
    plans.push(...workspaceNodes(permissions, rule.workspace, ctx))
  }
  return dedupeTargets(plans)
}

/**
 * Capture one dispatch fork per planned destination before any budget or send.
 *
 * `fork` validates live access and pins the node identity and workspace
 * registration synchronously, so a queued fan-out cannot keep using the
 * policy snapshot its context started with.
 */
function captureRoutes(
  plans: readonly JobTargetPlan[],
  ctx: OperationContext,
): readonly JobTargetPlan[] {
  const dispatch = ctx.dispatch
  if (dispatch === undefined) return plans
  return plans.map((plan) => ({ ...plan, route: dispatch.fork(plan.resolved) }))
}

/** The budget service keyed to this destination, matching the main dispatch key. */
export function destinationService(node: string, target: string, family: string): string {
  return JSON.stringify([node, target, family, null])
}

/**
 * Run one destination's send inside its captured dispatch slot.
 *
 * A context without a runtime dispatch keeps the direct send path. A budget
 * refusal is mapped onto the same typed tool failure as the main dispatch
 * path, so operations never leak a `BudgetError` past the contract boundary.
 */
export async function runInSlot<T>(
  route: Dispatch | undefined,
  service: string,
  signal: AbortSignal,
  send: (binding: RequestBinding | undefined, markDispatched?: () => void) => Promise<T>,
): Promise<T> {
  if (route === undefined) return send(undefined)
  try {
    return await route.withSlot(service, signal, send)
  } catch (error) {
    if (!(error instanceof BudgetError) || error.code === 'lease') throw error
    const code =
      error.code === 'timeout'
        ? 'timeout'
        : error.code === 'aborted' || error.code === 'closed'
          ? 'cancelled'
          : 'overloaded'
    throw new CoreError(code, error.message, { reason: error.code, dispatched: false })
  }
}

/** One failed target as a stable row, never a dropped answer. */
function failureOf(target: string, error: unknown): JobTargetFailure {
  if (isSigilError(error)) return { target, code: error.code, message: error.message }
  return { target, code: 'upstream_error', message: describeError(error) }
}

/** One aggregated row as a JSON value, with the target the caller names. */
function rowValue(row: JobListRow): Json {
  const job = row.job
  return {
    ...(row.target ? { target: row.target, node: row.node } : {}),
    id: job.id,
    kind: job.kind,
    label: job.label,
    status: job.status,
    ...(job.detail === undefined ? {} : { detail: job.detail }),
    ...(job.description === undefined ? {} : { description: job.description }),
    started_at: job.started_at,
    ...(job.finished_at === undefined ? {} : { finished_at: job.finished_at }),
    bytes: job.bytes,
    lines: job.lines,
    ...('exit_code' in job && job.exit_code !== undefined ? { exit_code: job.exit_code } : {}),
  }
}

/** One target's answer: its rows, or the failure that kept it from answering. */
type JobAnswer =
  | { readonly plan: JobTargetPlan; readonly jobs: readonly JobInfo[] }
  | { readonly plan: JobTargetPlan; readonly failure: JobTargetFailure }

/**
 * The host envelope: the answer's own page and the continuation hint.
 *
 * The value is the action's answer — the selected job facts, the retained
 * total, and the page — plus the failure rows a target that could not answer
 * contributes, empty when every target answered. The body is the page's text
 * verbatim; only the hint is added.
 */
function jobEnvelope(
  jobs: Json[],
  total: number,
  page: ReadPage,
  failures: readonly JobTargetFailure[],
  targets: readonly string[] | undefined,
): Produced {
  const next =
    page.next_selector === undefined
      ? undefined
      : targets === undefined
        ? `job_ls { selector: ${JSON.stringify(page.next_selector)} }`
        : `job_ls { targets: ${JSON.stringify(targets)}, selector: ${JSON.stringify(page.next_selector)} }`
  const text = next === undefined ? page.text : `${page.text}\nnext: ${next}`
  return textProduced(
    {
      jobs,
      total,
      page,
      failures: failures.map((failure) => ({
        target: failure.target,
        code: failure.code,
        message: failure.message,
      })),
    },
    text,
  )
}

/**
 * Merge every target's facts into one document and page it here.
 *
 * This is the path a fanned-out listing and a single failed read take: the
 * merged facts are sorted and laid out once by the shared renderer, so the
 * document has one global coordinate and one continuation across targets.
 */
function mergedDocument(
  rows: readonly JobListRow[],
  failures: readonly JobTargetFailure[],
  selector: readonly string[] | undefined,
  targets: readonly string[] | undefined,
): Produced {
  const page = readJobPage(rows, failures, selector)
  return jobEnvelope(
    page.jobIndices.map((index) => rowValue(rows[index])),
    rows.length,
    {
      text: page.text,
      first_line: Math.max(1, page.pageStart),
      last_line: page.lastLine,
      total_lines: page.totalLines,
      truncated: page.truncated,
      ...(page.nextSelector === undefined ? {} : { next_selector: [...page.nextSelector] }),
    },
    failures,
    targets,
  )
}

/**
 * `job.list`: background jobs across one or more targets.
 *
 * An omitted `targets` lists every permission-visible target; an explicit list
 * is exactly the targets it names, and an explicitly empty list is refused. Each
 * target is resolved and authorized before any node is asked, aliases that name
 * the same node are queried once, and the answer is one pageable document — so
 * page boundaries are stable. A target that cannot answer stays visible inside
 * that document rather than disappearing.
 *
 * One resolved node answers with its own rendered document: it folds and pages
 * exactly once, and this side forwards that page. Several nodes cannot see each
 * other's jobs, so each returns complete neutral facts and the host merges them
 * into one document with one global coordinate.
 */
export const jobList: Operation = async (args, ctx) => {
  const selector = optionalStrings(args, 'selector')
  assertSelector(READ_CAPABILITIES['job.list'], selector)
  const targets = optionalStrings(args, 'targets')
  if (targets !== undefined && targets.length === 0) {
    throw new CoreError('bad_frame', 'job_ls does not accept an empty targets list', {
      reason: 'invalid_params',
      field: 'targets',
    })
  }
  const planned = targets === undefined ? await visibleTargets(ctx) : explicitTargets(targets, ctx)
  const candidates = captureRoutes(planned, ctx)
  const plans = targets === undefined ? candidates : dedupeTargets(candidates)
  const rows: JobListRow[] = []
  if (!ctx.bridge && ctx.controllerJobs) {
    for (const { job, origins } of ctx.controllerJobs.visible.values()) {
      if (
        targets !== undefined &&
        !origins.some((origin) =>
          candidates.some(({ route, resolved }) => {
            const bound = route?.origin
            return (
              bound &&
              bound.nodeId === origin.nodeId &&
              (resolved.kind === 'node' ||
                (bound.target === origin.target && bound.registration === origin.registration))
            )
          }),
        )
      )
        continue
      // Empty cells are presentation only; the public reference has no target or node.
      rows.push({
        target: '',
        node: '',
        job:
          targets === undefined
            ? job
            : {
                id: job.id,
                kind: job.kind,
                status: job.status,
                label: job.kind,
                started_at: job.started_at,
                finished_at: job.finished_at,
                bytes: job.bytes,
                lines: job.lines,
              },
      })
    }
  }

  // One node, however it was spelled or found: its own document is the answer.
  // A failed read still has to keep the target visible, so it falls through to
  // the merged document that renders the failure row.
  if (plans.length === 1 && rows.length === 0) {
    const plan = plans[0]
    const input = { node: plan.node, target: plan.target, selector: selector ?? [] }
    let answer: JobViewResult
    let sent = false
    try {
      answer = await runInSlot(
        plan.route,
        destinationService(plan.node, plan.target, 'job'),
        ctx.signal,
        (bound, markDispatched) => {
          markDispatched?.()
          sent = true
          return bound === undefined ? ctx.job.view(input) : ctx.job.view(input, bound)
        },
      )
    } catch (error) {
      // Only a node answer becomes a per-target row; a refusal before send
      // (revocation, rebind, registration change, budget) fails the call.
      if (!sent) throw error
      return mergedDocument([], [failureOf(plan.target, error)], selector, targets)
    }
    return jobEnvelope(
      answer.jobs.map((job) => rowValue({ target: plan.target, node: plan.node, job })),
      answer.total,
      answer.page,
      [],
      targets,
    )
  }

  // Zero targets is the empty document; several targets are asked once each and
  // answer on their own, so one node's failure cannot hide another node's rows.
  const answers: JobAnswer[] = await Promise.all(
    plans.map(async (plan): Promise<JobAnswer> => {
      let sent = false
      try {
        const jobs = await runInSlot(
          plan.route,
          destinationService(plan.node, plan.target, 'job'),
          ctx.signal,
          (bound, markDispatched) => {
            markDispatched?.()
            sent = true
            return bound === undefined ? ctx.job.list(plan.scope) : ctx.job.list(plan.scope, bound)
          },
        )
        return { plan, jobs }
      } catch (error) {
        if (!sent) throw error
        return { plan, failure: failureOf(plan.target, error) }
      }
    }),
  )

  const failures: JobTargetFailure[] = []
  for (const answer of answers) {
    if ('failure' in answer) {
      failures.push(answer.failure)
      continue
    }
    for (const job of answer.jobs) {
      rows.push({ target: answer.plan.target, node: answer.plan.node, job })
    }
  }

  return mergedDocument(rows, failures, selector, targets)
}

/**
 * `job.kill`: stop one background job.
 *
 * Job ids live on the node, not in a workspace, so only the resolved node name
 * travels — the same input the flat `job_kill` contract names. The stored result survives the
 * kill and is read with the issued `read` address, never the control ID.
 */
export const jobKill: Operation = async (args, ctx) => {
  const id = requiredString(args, 'id')
  const reason = optionalString(args, 'reason')
  if (controlId(id)) return stopJob(ctx.controllerJobs, id, reason)
  const scope = operationScope(ctx)
  return ctx.job.kill({ node: scope.node, id, ...(reason === undefined ? {} : { reason }) })
}

/** The P3 job adapters, keyed by the contract adapter names that select them. */
export const jobOperations: OperationTable = {
  'job.list': jobList,
  'job.kill': jobKill,
}
