import { METHOD_JOB_KILL, METHOD_JOB_LIST } from 'sigil'

import { textProduced } from '#arcanist/render/text'

import type { JobInfo, JobKillResult, JobListResult } from 'sigil'

import type { RpcPort } from '#arcanist/ports/types'
import type { JobSource } from '#arcanist/sources/types'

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
      // The node still windows its own listing, so the host follows the
      // continuation it answers with and returns the retained jobs as one set.
      const jobs: JobInfo[] = []
      let selector = ['1-']
      for (;;) {
        const result = await rpc.request<JobListResult>(scope.node, METHOD_JOB_LIST, { selector })
        jobs.push(...result.jobs)
        if (result.next_selector === undefined) return jobs
        selector = result.next_selector
      }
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
