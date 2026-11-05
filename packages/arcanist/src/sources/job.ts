import { CoreError, type Json } from '#arcanist/domain/errors'
import type { RpcPort } from '#arcanist/ports/types'
import { textOutcome } from '#arcanist/render/text'
import type { JobSource } from '#arcanist/sources/types'
import type { ToolOutcome } from '#arcanist/tools/outcome'

interface JobOutputResult {
  readonly chunks: readonly {
    readonly seq: number
    readonly stream: string
    readonly data: string
  }[]
  readonly next_seq: number
  readonly lossy: boolean
}

function renderOutput(result: JobOutputResult): string {
  const body = result.chunks.map((chunk) => chunk.data).join('')
  return result.lossy ? `${body}\n[output truncated]` : body
}

/** Background jobs. */
export function jobSource(rpc: RpcPort): JobSource {
  return {
    async output(input): Promise<ToolOutcome> {
      const result = await rpc.request<JobOutputResult>(
        input.jobId.split(':')[0] ?? '',
        'job.output',
        {
          job_id: input.jobId,
          ...(input.fromSeq === undefined ? {} : { from_seq: input.fromSeq }),
          ...(input.limitBytes === undefined ? {} : { limit_bytes: input.limitBytes }),
        },
      )
      return textOutcome(result as unknown as Json, renderOutput(result))
    },

    async list(scope) {
      if (scope.node === undefined) throw new CoreError('target_required', 'job list needs a node')
      const result = await rpc.request<unknown>(scope.node, 'job.list', {})
      return textOutcome(result as Json, JSON.stringify(result, null, 2))
    },

    async kill(input) {
      const result = await rpc.request<unknown>(input.jobId.split(':')[0] ?? '', 'job.kill', {
        job_id: input.jobId,
      })
      return textOutcome(result as Json, `killed ${input.jobId}`)
    },
  }
}
