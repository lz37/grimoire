import { textProduced } from '#arcanist/render/text'

import type { Json } from '#arcanist/domain/errors'
import type { WaitJobRef, WaitJobRow, WaitResult } from '#arcanist/sources/types'
import type { Produced } from '#arcanist/tools/produced'

/** Keep every fact but omit a target that can no longer be copied safely. */
type View<T> = Omit<T, 'target'> & { readonly target?: string }
type WaitResultLike = Omit<WaitResult, 'jobs' | 'pendingJobs'> & {
  readonly jobs: readonly View<WaitJobRow>[]
  readonly pendingJobs: readonly View<WaitJobRef>[]
}

/** What the text says when a job's original target can no longer be copied. */
const REDISCOVER = 'target unavailable; rediscover with ws_ls then job_ls'

/** A job control reference for wait.jobs and job_kill, not proof of result ownership. */
function reference({ target, id }: View<WaitJobRef>): string | undefined {
  if (target === undefined) return undefined
  if (!target) return JSON.stringify({ id })
  return JSON.stringify({ target, id })
}

/** One completed job line, naming a copyable target only when it survived revalidation. */
function jobLine(job: View<WaitJobRow>): string {
  const ref = reference(job)
  return ref === undefined
    ? `job ${job.id} (${job.status}); ${REDISCOVER}`
    : `job ${ref} (${job.status})`
}

/** Why a wait stopped, independent of what it observed. */
const OUTCOME_REASON = {
  ready: 'the requested wait condition is satisfied',
  timeout: 'the wait budget expired; the work continues',
  cancelled: 'the wait was cancelled; the work continues',
  message: 'an incoming message interrupted the wait; the work continues',
} as const satisfies Record<WaitResult['outcome'], string>

/** One settled wait as text.
 *
 * Only state is rendered: a job's output is a stored result and a subagent's
 * final text belongs to its one completion message, so neither is copied into
 * a wait answer. Jobs are named by their authorized target spelling rather than
 * the internal node, and pending references stay explicit on every non-ready
 * outcome.
 */
export function renderWait(result: WaitResultLike): string {
  const lines: string[] = [`[${result.outcome}] ${OUTCOME_REASON[result.outcome]}`]
  for (const job of result.jobs) lines.push(jobLine(job))
  for (const agent of result.subagents) {
    const reason = agent.stopReason === undefined ? '' : `, ${agent.stopReason}`
    lines.push(`subagent ${agent.id} (${agent.status}${reason})`)
  }
  if (result.pendingJobs.length > 0) {
    const pending = result.pendingJobs.map((job) => reference(job) ?? `${job.id} (${REDISCOVER})`)
    lines.push(`pending jobs: ${pending.join(', ')}`)
  }
  if (result.pendingSubagents.length > 0) {
    lines.push(`pending subagents: ${[...result.pendingSubagents].join(', ')}`)
  }
  if (result.jobs.length === 0 && result.subagents.length === 0) {
    lines.push(
      result.pendingJobs.length === 0 && result.pendingSubagents.length === 0
        ? '(no references)'
        : '(no reference was terminal)',
    )
  }
  return lines.join('\n')
}

/** The same wait as a JSON value, keeping the fields the rows carry. */
function waitValue(result: WaitResultLike): Json {
  const stale =
    result.jobs.some((job) => job.target === undefined) ||
    result.pendingJobs.some((job) => job.target === undefined)
  return {
    outcome: result.outcome,
    jobs: result.jobs.map((job) => ({
      ...(job.target ? { target: job.target } : {}),
      ...(job.node ? { node: job.node } : {}),
      id: job.id,
      status: job.status,
    })),
    subagents: result.subagents.map((agent) => ({
      id: agent.id,
      status: agent.status,
      ...(agent.stopReason === undefined ? {} : { stopReason: agent.stopReason }),
    })),
    pendingJobs: result.pendingJobs.map((job) => ({
      ...(job.target ? { target: job.target } : {}),
      ...(job.node ? { node: job.node } : {}),
      id: job.id,
    })),
    pendingSubagents: [...result.pendingSubagents],
    ...(stale ? { rediscover: REDISCOVER } : {}),
  }
}

/** One wait answer: state as text and the same state as a value. */
export function waitProduced(result: WaitResultLike): Produced {
  return textProduced(waitValue(result), renderWait(result))
}
