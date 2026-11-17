import { textProduced } from '#arcanist/render/text'

import type { Json } from '#arcanist/domain/errors'
import type { WaitResult } from '#arcanist/sources/types'
import type { Produced } from '#arcanist/tools/produced'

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
 * a wait answer. Pending references stay explicit on every non-ready outcome.
 */
export function renderWait(result: WaitResult): string {
  const lines: string[] = [`[${result.outcome}] ${OUTCOME_REASON[result.outcome]}`]
  for (const job of result.jobs) lines.push(`job ${job.node}/${job.id} (${job.status})`)
  for (const agent of result.subagents) {
    const reason = agent.stopReason === undefined ? '' : `, ${agent.stopReason}`
    lines.push(`subagent ${agent.id} (${agent.status}${reason})`)
  }
  if (result.pendingJobs.length > 0) {
    lines.push(
      `pending jobs: ${result.pendingJobs.map((job) => `${job.node}/${job.id}`).join(', ')}`,
    )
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
function waitValue(result: WaitResult): Json {
  return {
    outcome: result.outcome,
    jobs: result.jobs.map((job) => ({ node: job.node, id: job.id, status: job.status })),
    subagents: result.subagents.map((agent) => ({
      id: agent.id,
      status: agent.status,
      ...(agent.stopReason === undefined ? {} : { stopReason: agent.stopReason }),
    })),
    pendingJobs: result.pendingJobs.map((job) => ({ node: job.node, id: job.id })),
    pendingSubagents: [...result.pendingSubagents],
  }
}

/** One wait answer: state as text and the same state as a value. */
export function waitProduced(result: WaitResult): Produced {
  return textProduced(waitValue(result), renderWait(result))
}
