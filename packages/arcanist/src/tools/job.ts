import { requiredScope } from '#arcanist/tools/scope'
import type { ToolSpec } from '#arcanist/tools/spec'

interface JobOutputArgs {
  readonly job_id: string
  readonly from_seq?: number
  readonly limit_bytes?: number
}

interface JobListArgs {
  readonly node?: string
  readonly workspace?: string
}

interface JobKillArgs {
  readonly job_id: string
}

/** `job_output` continues a background job from a cursor. */
export const jobOutputTool: ToolSpec<JobOutputArgs> = {
  name: 'job_output',
  description:
    'Read a background job from a sequence cursor. job_id is the handle shell returned, <node>:<job>.',
  parameters: {
    type: 'object',
    properties: {
      job_id: { type: 'string', description: 'Handle from shell or job_list: <node>:<job>' },
      from_seq: { type: 'integer', minimum: 0 },
      limit_bytes: { type: 'integer', minimum: 1 },
    },
    required: ['job_id'],
  },
  async execute(args, ctx) {
    return ctx.job.output({
      jobId: args.job_id,
      fromSeq: args.from_seq,
      limitBytes: args.limit_bytes,
    })
  },
}

/** `job_list` lists jobs on one node. */
export const jobListTool: ToolSpec<JobListArgs> = {
  name: 'job_list',
  description: 'List background jobs on a node.',
  parameters: {
    type: 'object',
    properties: {
      node: { type: 'string' },
      workspace: { type: 'string' },
    },
  },
  async execute(args, ctx) {
    return ctx.job.list(requiredScope(args, ctx))
  },
}

/** `job_kill` cancels one job. */
export const jobKillTool: ToolSpec<JobKillArgs> = {
  name: 'job_kill',
  description: 'Cancel one background job by the handle shell returned or job_list showed.',
  parameters: {
    type: 'object',
    properties: {
      job_id: { type: 'string' },
    },
    required: ['job_id'],
  },
  async execute(args, ctx) {
    return ctx.job.kill({ jobId: args.job_id })
  },
}
