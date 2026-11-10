import type { Json } from '#arcanist/domain/errors'
import type { RpcPort } from '#arcanist/ports/types'
import { textProduced } from '#arcanist/render/text'
import type { JobSource } from '#arcanist/sources/types'
import type { JobInfo, JobKillResult, JobListResult } from 'sigil'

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
    async list(scope) {
      const result = await rpc.request<JobListResult>(scope.node, 'job.list', {})
      return textProduced(
        { jobs: result.jobs },
        result.jobs.map(renderJob).join('\n') || '(no jobs)',
      )
    },

    async kill(input) {
      const result = await rpc.request<JobKillResult>(input.node, 'job.kill', { id: input.id })
      // The answer repeats the job it stopped, so the caller sees the state the
      // call found rather than a second guess.
      const detail = result.job.detail === undefined ? '' : ` — ${result.job.detail}`
      return textProduced(result, `killed ${input.id} (${result.outcome})${detail}`)
    },
  }
}
