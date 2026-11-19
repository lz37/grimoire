import { METHOD_JOB_KILL, METHOD_JOB_LIST } from 'sigil'

import { textProduced } from '#arcanist/render/text'

import type { JobKillResult, JobListResult, ReadPage } from 'sigil'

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
      // Neutral facts: no selector and no rendering. A host merging several
      // targets gets every retained job in one answer and renders the merged
      // document itself.
      const result = await rpc.request<JobListResult>(scope.node, METHOD_JOB_LIST, {})
      return result.jobs
    },

    async view(input) {
      // One target's own document. The node owns the layout, the fold and the
      // page, so the answer already carries the selected jobs and the page the
      // caller reads; this side forwards both without re-reading the body.
      const result = await rpc.request<JobListResult & { page: ReadPage }>(
        input.node,
        METHOD_JOB_LIST,
        { view: { target: input.target, selector: [...input.selector] } },
      )
      return { jobs: result.jobs, total: result.total, page: result.page }
    },

    async kill(input) {
      const result = await rpc.request<JobKillResult>(input.node, METHOD_JOB_KILL, { id: input.id })
      // The answer repeats the job it stopped, so the caller sees the state the
      // call found rather than a second guess. The receipt says what this call
      // did: a request to cancel is not an observation that the job was killed.
      const detail = result.job.detail === undefined ? '' : ` — ${result.job.detail}`
      const receipt =
        result.outcome === 'already-finished'
          ? `${input.id} had already finished; nothing was signalled`
          : `cancellation requested for ${input.id}`
      return textProduced(result, `${receipt}${detail}`)
    },
  }
}
