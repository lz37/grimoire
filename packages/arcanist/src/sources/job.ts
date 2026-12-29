import { METHOD_JOB_GET, METHOD_JOB_KILL, METHOD_JOB_LIST } from 'sigil'

import { textProduced } from '#arcanist/render/text'

import type { JobInfo, JobKillResult, JobListResult, ReadPage, RequestBinding } from 'sigil'

import type { RpcPort } from '#arcanist/ports/types'
import type { JobSource } from '#arcanist/sources/types'

/** Send one job request, attaching the captured binding only as transport metadata. */
async function request<Result>(
  rpc: RpcPort,
  node: string,
  method: string,
  params: unknown,
  binding: RequestBinding | undefined,
): Promise<Result> {
  return binding === undefined
    ? await rpc.request<Result>(node, method, params)
    : await rpc.request<Result>(node, method, params, { binding })
}

/**
 * Background jobs, addressed by the result id `shell` answered with.
 *
 * Listing and stopping use the node. Reading output instead requires the
 * original execution target, which can be a workspace on that node.
 */
export function jobSource(rpc: RpcPort): JobSource {
  return {
    async list(scope, binding) {
      // Neutral facts: no selector and no rendering. A host merging several
      // targets gets every retained job in one answer and renders the merged
      // document itself.
      const result = await request<JobListResult>(rpc, scope.node, METHOD_JOB_LIST, {}, binding)
      return result.jobs
    },

    async view(input, binding) {
      // One target's own document. The node owns the layout, the fold and the
      // page, so the answer already carries the selected jobs and the page the
      // caller reads; this side forwards both without re-reading the body.
      const result = await request<JobListResult & { page: ReadPage }>(
        rpc,
        input.node,
        METHOD_JOB_LIST,
        { view: { target: input.target, selector: [...input.selector] } },
        binding,
      )
      return { jobs: result.jobs, total: result.total, page: result.page }
    },

    async get(input, binding) {
      const job = await request<JobInfo>(rpc, input.node, METHOD_JOB_GET, { id: input.id }, binding)
      const description = job.description ?? job.label
      const detail = job.detail === undefined ? '' : ` (${job.detail})`
      return textProduced(job, `${job.id} ${job.status}: ${description}${detail}`)
    },

    async kill(input, binding) {
      const result = await request<JobKillResult>(
        rpc,
        input.node,
        METHOD_JOB_KILL,
        { id: input.id, ...(input.reason === undefined ? {} : { reason: input.reason }) },
        binding,
      )
      // The answer repeats the job it stopped, so the caller sees the state the
      // call found rather than a second guess. The receipt says what this call
      // did: a request to cancel is not an observation that the job was killed.
      const detail = result.job.detail === undefined ? '' : ` — ${result.job.detail}`
      const receipt =
        result.outcome === 'already-finished'
          ? `${input.id} had already finished; nothing was signalled`
          : `cancellation requested for ${input.id}`
      return textProduced(
        input.reason === undefined ? result : { ...result, reason: input.reason },
        `${receipt}${detail}${input.reason === undefined ? '' : `; reason: ${input.reason}`}`,
      )
    },
  }
}
