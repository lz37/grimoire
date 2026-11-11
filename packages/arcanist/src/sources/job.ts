import { METHOD_JOB_KILL, METHOD_JOB_LIST } from 'sigil'

import { textProduced } from '#arcanist/render/text'

import type { JobInfo, JobKillResult, JobListResult } from 'sigil'

import type { RpcPort } from '#arcanist/ports/types'
import type { JobSource } from '#arcanist/sources/types'

/** One job as one line: the id first, because that is what gets copied. */
function renderJob(job: JobInfo): string {
  const detail = job.detail === undefined ? '' : ` — ${job.detail}`
  const exit = job.exit_code === undefined ? '' : `, exit ${job.exit_code}`
  return `${job.id} (${job.status}) ${job.kind}: ${job.label}${detail} — ${job.bytes} B, ${job.lines} lines${exit}`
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
          : `${text}\nnext: job { node: "${scope.node}", action: "list", selector: ${JSON.stringify(result.next_selector)} }`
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
