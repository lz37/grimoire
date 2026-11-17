import { METHOD_JOB_KILL, METHOD_JOB_LIST } from 'sigil'

import { textProduced } from '#arcanist/render/text'

import type { JobInfo, JobKillResult, JobListResult } from 'sigil'

import type { RpcPort } from '#arcanist/ports/types'
import type { JobSource } from '#arcanist/sources/types'

/**
 * A job row as this host reads it.
 *
 * `description` is the caller's own command summary; it is optional on the wire
 * because a job started before the field existed has none.
 */
type DescribedJob = JobInfo & { readonly description?: string }

/** The job's short summary when the node reported one. */
export function jobDescription(job: JobInfo): string | undefined {
  const description = (job as DescribedJob).description
  return typeof description === 'string' ? description : undefined
}

/** One job as one line: the id first, because that is what gets copied. */
function renderJob(job: JobInfo): string {
  const description = jobDescription(job)
  const detail = job.detail === undefined ? '' : ` — ${job.detail}`
  const exit = job.exit_code === undefined ? '' : `, exit ${job.exit_code}`
  const summary = description === undefined ? job.label : `${job.label} — ${description}`
  return `${job.id} (${job.status}) ${job.kind}: ${summary}${detail} — ${job.bytes} B, ${job.lines} lines${exit}`
}

/** One job row in a multi-target listing, with the target it was read under. */
export function renderJobRow(target: string, job: JobInfo): string {
  return `${target} ${renderJob(job)}`
}

/**
 * Background jobs, addressed by the result id `shell` answered with.
 *
 * A job's output is not read here: it is a stored result, so `result { node, id }`
 * pages it with the same selector a file read takes. That leaves this source with
 * the two things that are only about the process: what is running, and stopping
 * one.
 */
export function jobSource(rpc: RpcPort): JobSource {
  return {
    async list(scope, selector) {
      const result = await rpc.request<JobListResult>(
        scope.node,
        METHOD_JOB_LIST,
        selector === undefined ? {} : { selector },
      )
      const text = result.jobs.map(renderJob).join('\n') || '(no jobs)'
      const notes =
        result.next_selector === undefined
          ? text
          : `${text}\nnext: job_ls { targets: ${JSON.stringify([`node:${scope.node}`])}, selector: ${JSON.stringify(result.next_selector)} }`
      return textProduced(result, notes)
    },

    async kill(input) {
      const result = await rpc.request<JobKillResult>(input.node, METHOD_JOB_KILL, { id: input.id })
      // The answer repeats the job it stopped, so the caller sees the state the
      // call found rather than a second guess.
      const detail = result.job.detail === undefined ? '' : ` — ${result.job.detail}`
      return textProduced(result, `killed ${input.id} (${result.outcome})${detail}`)
    },
  }
}
