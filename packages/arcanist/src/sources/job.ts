import { CoreError, type Json } from '#arcanist/domain/errors'
import type { RpcPort } from '#arcanist/ports/types'
import { textProduced } from '#arcanist/render/text'
import type { JobSource } from '#arcanist/sources/types'

/**
 * The handle the model copies between job tools: `<node>:<job id>`.
 *
 * A job belongs to one node and its id is only unique there, while `job_output`
 * and `job_kill` address a job by that handle alone — no node field, no second
 * lookup. The node's alias is part of the value the model was given, so routing
 * is a copy, exactly like every other field in this surface. Node aliases cannot
 * contain a colon (`[a-z0-9._-]+`), which is what makes the split unambiguous.
 */
export function jobHandle(node: string, jobId: string): string {
  return `${node}:${jobId}`
}

/** Split a handle back into the node that owns it and the node's own job id. */
export function splitJobHandle(handle: string): { readonly node: string; readonly id: string } {
  const at = handle.indexOf(':')
  if (at <= 0 || at === handle.length - 1) {
    throw new CoreError(
      'path_invalid',
      `job_id ${JSON.stringify(handle)} is not a job handle; pass the value shell returned or a job_list row`,
      { reason: 'invalid_job_id' },
    )
  }
  return { node: handle.slice(0, at), id: handle.slice(at + 1) }
}

/** One lifecycle row, as the node writes it. */
interface JobInfo {
  readonly id: string
  readonly kind: string
  readonly label: string
  readonly status: string
  readonly detail?: string
  readonly started_at: number
  readonly finished_at?: number
}

/** One retained output chunk; `channel` is `stdout` or `stderr`. */
interface JobChunk {
  readonly seq: number
  readonly channel: string
  readonly text: string
}

interface JobOutputResult {
  readonly job: JobInfo
  readonly chunks: readonly JobChunk[]
  readonly next_seq: number
  readonly lossy: boolean
}

interface JobListResult {
  readonly jobs: readonly JobInfo[]
}

interface JobKillResult {
  readonly outcome?: string
  readonly job?: JobInfo
}

/**
 * A job's text, in the single sequence over both pipes.
 *
 * The cursor, not this text, is the resume point: `next_seq` is what a caller
 * passes back, and `lossy` says this answer is missing something the node already
 * dropped.
 */
function renderOutput(result: JobOutputResult): string {
  const body = result.chunks.map((chunk) => chunk.text).join('')
  return result.lossy ? `${body}\n[output truncated]` : body
}

/** One job as one line: the handle first, because that is what gets copied. */
function renderJob(job: JobInfo): string {
  const detail = job.detail === undefined ? '' : ` — ${job.detail}`
  return `${job.id} (${job.status}) ${job.kind}: ${job.label}${detail}`
}

/** Background jobs, addressed by their node-qualified handle. */
export function jobSource(rpc: RpcPort): JobSource {
  return {
    async output(input) {
      const { node, id } = splitJobHandle(input.jobId)
      const result = await rpc.request<JobOutputResult>(node, 'job.output', {
        job_id: id,
        ...(input.fromSeq === undefined ? {} : { from_seq: input.fromSeq }),
        ...(input.limitBytes === undefined ? {} : { limit_bytes: input.limitBytes }),
      })
      const view = { ...result, job: { ...result.job, id: input.jobId } }
      return textProduced(view as unknown as Json, renderOutput(result))
    },

    async list(scope) {
      const result = await rpc.request<JobListResult>(scope.node, 'job.list', {})
      const jobs = result.jobs.map((job) => ({ ...job, id: jobHandle(scope.node, job.id) }))
      return textProduced({ jobs }, jobs.map(renderJob).join('\n') || '(no jobs)')
    },

    async kill(input) {
      const { node, id } = splitJobHandle(input.jobId)
      const result = await rpc.request<JobKillResult>(node, 'job.kill', { job_id: id })
      const outcome = result.outcome === undefined ? '' : ` (${result.outcome})`
      // The answer repeats the job it stopped, and that row is addressed by the
      // caller's handle like every other row this surface hands back.
      const view =
        result.job === undefined ? result : { ...result, job: { ...result.job, id: input.jobId } }
      return textProduced(view as Json, `killed ${input.jobId}${outcome}`)
    },
  }
}
