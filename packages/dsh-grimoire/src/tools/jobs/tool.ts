/**
 * The model-facing `job_output`, `job_list`, and `job_kill`, redirected to a
 * node.
 *
 * Background work belongs to the node, not to this process: `shell.start`
 * spawns a process group there, the node keeps up to 64 retained jobs and a
 * bounded output cache, and dsh disconnecting does not stop any of it. These
 * three tools are the only way to look at that state, and they keep the native
 * argument and result vocabulary so a prompt that says "check the background
 * job" needs no translation:
 *
 * - `job_output {job_id, wait?, timeout_ms?}` reads the output since this
 *   agent's previous read of that job and returns `{text, job}`;
 * - `job_list {}` returns the node-side job snapshots as an array;
 * - `job_kill {job_id, reason?}` requests one cancellation and returns
 *   `{outcome, job}`.
 *
 * Routing lives in the id, not in a process-local map. The model-facing id is
 * `<node-alias>:<weaved-job-id>` (see `id.ts`): the alias is the same registry
 * name the model uses in `res://fs` paths, and node names cannot contain `:`,
 * so the split is unambiguous. Every RPC carries the raw node-issued id, so a
 * job id read from a saved transcript still routes after a dsh restart. An id
 * without that form is `bad_frame`, an alias no node holds is `node_unknown`,
 * and a node that is offline is `node_offline`.
 *
 * Cursors are the only state this side keeps. A read is consuming: the next
 * call continues where the last one stopped, keyed by `(agent, external id)`,
 * so two agents reading one shared job each see the whole stream instead of
 * stealing each other's bytes. The cursor advances only after a successful
 * answer, at the node's own `next_seq`, which is also what makes a lost earlier
 * read visible as `lossy` instead of silently skipping text.
 *
 * The node never pushes completion: there is no notification channel in this
 * slice, so `wait` is the only way to block, and a timed-out wait leaves the
 * job running.
 */
import { defineTool, type ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import { fail } from '#src/errors'
import { assertNodeGrant, grantForAgent } from '#src/grant'
import {
  isSigilError,
  JOB_OUTPUT_MAX_WAIT_MS,
  METHOD_JOB_KILL,
  METHOD_JOB_LIST,
  METHOD_JOB_OUTPUT,
  type JobChunk,
  type JobKillOutcome,
  type JobStatus,
  type ShellKind,
} from 'sigil'
import { externalJobId, parseJobAddress } from '#src/tools/jobs/id'
import { resolveRemoteNode, type RemoteNodeDeps } from '#src/tools/remote'

/** Wait applied when `job_output` asks to wait without naming a budget. */
export const JOB_WAIT_DEFAULT_MS = 30_000

/** Relative budget for one `job.list` fan-out, in milliseconds. */
export const JOB_LIST_DEADLINE_MS = 10_000

/** Relative budget for `job.output` and `job.kill`, in milliseconds. */
export const JOB_CALL_DEADLINE_MS = 15_000

/** The statuses a node reports for one job. */
const JOB_STATUSES: readonly JobStatus[] = ['running', 'stopping', 'completed', 'killed', 'failed']

/** The shells a job can be, and therefore the `kind` a snapshot carries. */
const JOB_KINDS: Record<ShellKind, true> = {
  bash: true,
  sh: true,
  zsh: true,
  fish: true,
  pwsh: true,
  cmd: true,
}

/** Whether a value names a shell a job can have. */
function isShellKind(value: unknown): value is ShellKind {
  return typeof value === 'string' && Object.hasOwn(JOB_KINDS, value)
}

/**
 * One job snapshot in the native camelCase spelling.
 *
 * The wire says `started_at`/`finished_at`; the model and every dsh consumer
 * already read `startedAt`/`finishedAt`, so the translation happens exactly
 * once, here, at the tool boundary.
 */
export interface PublicJob {
  readonly id: string
  readonly kind: ShellKind
  readonly label: string
  readonly status: JobStatus
  readonly detail?: string
  readonly startedAt: number
  readonly finishedAt?: number
}

/** The `job_output` value: the consuming delta and the job's current snapshot. */
export interface JobOutputValue {
  readonly text: string
  readonly job: PublicJob
}

/** The `job_kill` value. */
export interface JobKillValue {
  readonly outcome: JobKillOutcome
  readonly job: PublicJob
}

/** One job snapshot's declared schema, shared by all three tool outputs. */
const JOB_PROPERTIES = {
  id: {
    type: 'string',
    required: true,
    description: 'Job id returned by the tool that started it.',
  },
  kind: { type: 'string', required: true, description: 'Shell the job runs.' },
  label: { type: 'string', required: true, description: 'Human-readable name of the job.' },
  status: {
    type: 'string',
    required: true,
    enum: JOB_STATUSES,
    description: 'Lifecycle state of the job.',
  },
  detail: { type: 'string', description: 'Progress note while running, or the reason it ended.' },
  startedAt: { type: 'integer', required: true, description: 'Start instant, Unix epoch ms.' },
  finishedAt: { type: 'integer', description: 'Terminal instant, Unix epoch ms.' },
} as const

/** The object schema of one job snapshot. */
const JOB_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: JOB_PROPERTIES,
} as const

/**
 * Per-agent, per-job read cursors.
 *
 * A cursor is the sequence number of the first chunk this agent has not
 * consumed. It is stored per agent on purpose: jobs are shared inside a node's
 * trust boundary, reads are not.
 *
 * The family belongs to the agent's lifetime, not to the map: `forget` is the
 * disposal hook, so an id that is handed to a later agent starts with no
 * position of its own and a disposed agent leaves nothing behind.
 */
export class JobCursors {
  readonly #byAgent = new Map<string, Map<string, number>>()

  /**
   * The next sequence number one agent should read.
   * @param agent - agent identity; the empty string stands in for a call made
   *   outside any agent scope.
   * @param jobId - the job being read.
   * @returns the cursor, or undefined when the agent has never read the job.
   */
  cursorFor(agent: string, jobId: string): number | undefined {
    return this.#byAgent.get(agent)?.get(jobId)
  }

  /**
   * Record the node's own cursor after a successful read.
   * @param agent - agent identity.
   * @param jobId - the job that was read.
   * @param nextSeq - `next_seq` from the answer.
   */
  advance(agent: string, jobId: string, nextSeq: number): void {
    let cursors = this.#byAgent.get(agent)
    if (cursors === undefined) {
      cursors = new Map()
      this.#byAgent.set(agent, cursors)
    }
    cursors.set(jobId, nextSeq)
  }

  /**
   * Drop one agent's whole family when that agent stops existing.
   *
   * Every job that agent read is forgotten together, so a later agent created
   * under the same id reads each job from its first chunk instead of inheriting
   * a position it never reached, and the family does not outlive its reader.
   *
   * @param agent - the agent being disposed.
   * @returns whether the agent had any cursor to drop.
   */
  forget(agent: string): boolean {
    return this.#byAgent.delete(agent)
  }
}

/** Everything the job tools read from their owner. */
export interface JobToolDeps extends RemoteNodeDeps {
  /** Read cursors, one family per agent; owned by the plugin. */
  readonly cursors: JobCursors
}

/**
 * Narrow an unknown to a plain JSON object.
 * @param value - any value read from a frame or a result.
 * @returns the object, or undefined when the value is not one.
 */
function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  return value as Record<string, unknown>
}

/** One validated job snapshot, or why the value is not one. */
type JobCheck =
  | { readonly ok: true; readonly value: PublicJob }
  | { readonly ok: false; readonly detail: string }

/**
 * Validate one `job.list`/`job.output`/`job.kill` snapshot field by field.
 *
 * A generated declaration says which fields exist; it cannot say that a node
 * sent them. Every field is checked and the value is rebuilt so an undeclared
 * field cannot ride into a schema that does not allow it.
 *
 * The two instants are validated independently, never against each other. They
 * are readings of the node's wall clock, and a node whose clock steps backwards
 * between the start and the finish still describes a real job that ran; refusing
 * `finished_at < started_at` would report such a job as `upstream_error` and
 * lose a job the node is holding. The node's own numbers are what travel: this
 * side neither reorders nor repairs them.
 *
 * @param raw - one job snapshot from a node.
 * @returns the native-shaped snapshot, or the reason it is not one.
 */
function checkJob(raw: unknown): JobCheck {
  const record = asRecord(raw)
  if (record === undefined) return { ok: false, detail: 'a non-object job' }
  const { id, kind, label, status, detail, started_at: startedAt, finished_at: finishedAt } = record
  if (typeof id !== 'string' || id.length === 0) return { ok: false, detail: 'a job without an id' }
  if (!isShellKind(kind)) {
    return { ok: false, detail: `job ${id} with an unknown kind` }
  }
  if (typeof label !== 'string') return { ok: false, detail: `job ${id} without a label` }
  if (typeof status !== 'string' || !JOB_STATUSES.includes(status as JobStatus)) {
    return { ok: false, detail: `job ${id} with an unknown status` }
  }
  if (typeof startedAt !== 'number' || !Number.isSafeInteger(startedAt) || startedAt < 0) {
    return { ok: false, detail: `job ${id} without a start instant` }
  }
  if (
    finishedAt !== undefined &&
    (typeof finishedAt !== 'number' || !Number.isSafeInteger(finishedAt) || finishedAt < 0)
  ) {
    return { ok: false, detail: `job ${id} without a terminal instant` }
  }
  if (detail !== undefined && typeof detail !== 'string') {
    return { ok: false, detail: `job ${id} with a non-string detail` }
  }
  return {
    ok: true,
    value: {
      id,
      kind: kind,
      label,
      status: status as JobStatus,
      ...(detail === undefined ? {} : { detail }),
      startedAt,
      ...(finishedAt === undefined ? {} : { finishedAt }),
    },
  }
}

/**
 * Validate the array a node answered `job.list` with.
 * @param raw - the node's result.
 * @param node - node name, for the failure message.
 * @returns the snapshots, in the node's own order.
 * @throws HarnessError `upstream_error` when any element is not a snapshot.
 */
function jobListResult(raw: unknown, node: string): PublicJob[] {
  const record = asRecord(raw)
  if (record === undefined || !Array.isArray(record.jobs)) {
    fail('upstream_error', `node ${node} answered job.list without a jobs array`)
  }
  return record.jobs.map((item, index) => {
    const checked = checkJob(item)
    if (!checked.ok) {
      fail(
        'upstream_error',
        `node ${node} answered job.list with ${checked.detail} at index ${index}`,
      )
    }
    return checked.value
  })
}

/** One validated consuming read, or why the value is not one. */
interface OutputCheck {
  readonly ok: true
  readonly job: PublicJob
  readonly chunks: readonly JobChunk[]
  readonly nextSeq: number
  readonly lossy: boolean
  readonly detail?: never
}

type OutputResult = OutputCheck | { readonly ok: false; readonly detail: string }

/**
 * Validate one `job.output` answer.
 *
 * The cursor contract is what makes this strict: chunks must be in strictly
 * increasing sequence order, `next_seq` must be a safe non-negative integer,
 * and `lossy` must be a boolean. A gap is not silently spliced — a read that
 * cannot be placed in the stream is a `bad_frame`, because returning it would
 * hide that bytes were lost.
 *
 * @param raw - the node's result.
 * @returns the validated read, or the reason it is not one.
 */
function checkJobOutput(raw: unknown): OutputResult {
  const record = asRecord(raw)
  if (record === undefined) return { ok: false, detail: 'a non-object result' }
  const job = checkJob(record.job)
  if (!job.ok) return { ok: false, detail: job.detail }
  const { chunks, next_seq: nextSeq, lossy } = record
  if (!Array.isArray(chunks)) return { ok: false, detail: 'no chunks array' }
  const checked: JobChunk[] = []
  let previous = -1
  for (const [index, item] of chunks.entries()) {
    const chunk = asRecord(item)
    if (chunk === undefined) return { ok: false, detail: `a non-object chunk at index ${index}` }
    const { seq, channel, text } = chunk
    if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 0) {
      return { ok: false, detail: `a chunk without a sequence number at index ${index}` }
    }
    if (seq <= previous) {
      return { ok: false, detail: `chunk ${seq} repeated or out of order at index ${index}` }
    }
    if (channel !== 'stdout' && channel !== 'stderr') {
      return { ok: false, detail: `chunk ${seq} on an unknown channel` }
    }
    if (typeof text !== 'string') return { ok: false, detail: `chunk ${seq} without text` }
    checked.push({ seq, channel, text })
    previous = seq
  }
  if (typeof nextSeq !== 'number' || !Number.isSafeInteger(nextSeq) || nextSeq < 0) {
    return { ok: false, detail: 'no next_seq' }
  }
  for (const chunk of checked) {
    if (chunk.seq >= nextSeq)
      return { ok: false, detail: `chunk ${chunk.seq} at or after next_seq` }
  }
  if (typeof lossy !== 'boolean') return { ok: false, detail: 'no lossy flag' }
  return { ok: true, job: job.value, chunks: checked, nextSeq, lossy }
}

/** One validated consuming read, in the spelling the tool value uses. */
interface JobRead {
  readonly job: PublicJob
  readonly chunks: readonly JobChunk[]
  readonly nextSeq: number
  readonly lossy: boolean
}

/**
 * Validate one `job.output` answer into one consuming read.
 * @param raw - the node's result.
 * @param node - node name, for the failure message.
 * @returns the read, with a native-shaped job.
 * @throws HarnessError `bad_frame` when the answer breaks the cursor contract.
 */
function jobOutputResult(raw: unknown, node: string): JobRead {
  const checked = checkJobOutput(raw)
  if (!checked.ok) fail('bad_frame', `node ${node} answered job.output with ${checked.detail}`)
  return {
    job: checked.job,
    chunks: checked.chunks,
    nextSeq: checked.nextSeq,
    lossy: checked.lossy,
  }
}

/**
 * Validate one `job.kill` answer.
 * @param raw - the node's result.
 * @param node - node name, for the failure message.
 * @returns the outcome and the job's latest snapshot.
 * @throws HarnessError `upstream_error` when the answer is not a kill result.
 */
function jobKillResult(raw: unknown, node: string): { outcome: JobKillOutcome; job: PublicJob } {
  const record = asRecord(raw)
  if (record === undefined)
    fail('upstream_error', `node ${node} answered job.kill with a non-object`)
  const outcome = record.outcome
  if (outcome !== 'cancellation-requested' && outcome !== 'already-finished') {
    fail('upstream_error', `node ${node} answered job.kill with an unknown outcome`)
  }
  const job = checkJob(record.job)
  if (!job.ok) fail('upstream_error', `node ${node} answered job.kill with ${job.detail}`)
  return { outcome, job: job.value }
}

/**
 * Render a consuming read the way the shell tools render one run: stdout (and
 * any unlabeled text) in order, then one marked `[stderr]` section, then the
 * loss notice when the node had already evicted bytes this read asked for.
 *
 * @param chunks - the delta, in sequence order.
 * @param lossy - whether bytes before the delta were dropped unread.
 * @returns the model-facing delta, possibly empty.
 */
export function renderJobDelta(chunks: readonly JobChunk[], lossy: boolean): string {
  const out = chunks
    .filter((chunk) => chunk.channel !== 'stderr')
    .map((chunk) => chunk.text)
    .join('')
  const err = chunks
    .filter((chunk) => chunk.channel === 'stderr')
    .map((chunk) => chunk.text)
    .join('')
  let body = out
  if (err.length > 0) {
    if (body.length > 0 && !body.endsWith('\n')) body += '\n'
    body += `[stderr]\n${err}`
  }
  if (lossy) {
    if (body.length > 0 && !body.endsWith('\n')) body += '\n'
    body += '[some output was dropped by the node before this read]'
  }
  return body
}

/**
 * One bracketed status line, in the native vocabulary.
 * @param job - the snapshot to describe.
 * @returns `[status: running, …]` or `[status: completed]`.
 */
export function jobStatusLine(job: {
  readonly status: JobStatus
  readonly detail?: string
}): string {
  return job.detail === undefined
    ? `[status: ${job.status}]`
    : `[status: ${job.status}, ${job.detail}]`
}

/**
 * Resolve the wait budget a `job_output` call asks for.
 *
 * `wait` without a budget uses the native default, and a larger budget is
 * clamped to the protocol's cap rather than refused: the model's intent is
 * "wait for it", and the cap is the node's own limit, not a mistake worth
 * failing the call over.
 *
 * @param wait - whether the call waits at all.
 * @param timeoutMs - the model's optional budget.
 * @returns the `wait_ms` to send, or undefined for a non-blocking read.
 * @throws HarnessError `bad_frame` when the budget is not a positive integer.
 */
function waitBudget(wait: boolean | undefined, timeoutMs: number | undefined): number | undefined {
  if (wait !== true) return undefined
  if (timeoutMs === undefined) return JOB_WAIT_DEFAULT_MS
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) {
    fail('bad_frame', `timeout_ms must be a positive integer, not ${String(timeoutMs)}`)
  }
  return Math.min(timeoutMs, JOB_OUTPUT_MAX_WAIT_MS)
}

/** The audit label one execution carries, when it belongs to an agent. */
function agentLabel(exec: { readonly agent?: { readonly id: unknown } }): string | undefined {
  return exec.agent === undefined ? undefined : String(exec.agent.id)
}

/**
 * Build the three job tools.
 * @param deps - registry, live links, job routing, and read cursors.
 * @returns the definitions in list order: output, list, kill.
 */
export function createJobTools(deps: JobToolDeps): ToolDefinition[] {
  const jobOutput = defineTool({
    name: 'job_output',
    description:
      "Read a background job started on a remote node with `run_in_background`. Returns the output since this agent's previous read of that job and the job's current status. Set wait to true only when genuinely blocked: it waits until the job reaches a terminal state or the timeout expires, and a timed-out wait leaves the job running. Job ids belong to the node process that issued them; an agent may only read jobs on nodes in its grant.",
    parameters: {
      job_id: {
        type: 'string',
        required: true,
        description: 'Job id returned by shell with run_in_background.',
      },
      wait: {
        type: 'boolean',
        description:
          'Block until the job finishes or the timeout expires. Defaults to false. A timed-out wait does not kill the job.',
      },
      timeout_ms: {
        type: 'number',
        description: `Maximum wait in milliseconds with wait: true. Defaults to ${JOB_WAIT_DEFAULT_MS}, capped at ${JOB_OUTPUT_MAX_WAIT_MS}.`,
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          text: {
            type: 'string',
            required: true,
            description: 'Output produced since the previous read by this agent.',
          },
          job: { ...JOB_SCHEMA, required: true },
        },
      },
      render: (_args, value) => {
        const body = value.text.length > 0 ? value.text : '(no new output)'
        const text = `${body}${body.endsWith('\n') ? '' : '\n'}${jobStatusLine(value.job)}`
        return [{ type: 'text', text }]
      },
      presentationMeta: (_args, value): JsonValue => ({
        text: value.text,
        job: { ...value.job },
      }),
    },
    async execute(args, exec): Promise<JobOutputValue> {
      const address = parseJobAddress(args.job_id)
      const node = resolveRemoteNode(deps, address.node)
      assertNodeGrant(exec.agent, deps.grants, address.node)
      const agent = agentLabel(exec)
      const cursor = deps.cursors.cursorFor(agent ?? '', args.job_id)
      const waitMs = waitBudget(args.wait, args.timeout_ms)
      let answer: unknown
      try {
        answer = await node.link.request(
          METHOD_JOB_OUTPUT,
          {
            job_id: address.jobId,
            ...(cursor === undefined ? {} : { from_seq: cursor }),
            ...(waitMs === undefined ? {} : { wait_ms: waitMs }),
          },
          {
            deadlineMs: JOB_CALL_DEADLINE_MS + (waitMs ?? 0),
            signal: exec.signal,
            ...(agent === undefined ? {} : { agent }),
          },
        )
      } catch (error) {
        if (isSigilError(error)) fail(error.code, `${node.name}: ${error.message}`)
        throw error
      }
      const read = jobOutputResult(answer, node.name)
      if (read.job.id !== address.jobId) {
        fail(
          'bad_frame',
          `node ${node.name} answered job.output for ${read.job.id} instead of ${address.jobId}`,
        )
      }
      deps.cursors.advance(agent ?? '', args.job_id, read.nextSeq)
      return {
        text: renderJobDelta(read.chunks, read.lossy),
        job: { ...read.job, id: externalJobId(address.node, read.job.id) },
      }
    },
    presentCall(args) {
      return {
        card: 'generic',
        title: `Read output from background job ${args.job_id}`,
        kind: 'read',
        rawInput: args.job_id,
      }
    },
    presentResult(_args, result) {
      if (result.isError) return undefined
      const meta = asRecord(result.meta)
      if (meta === undefined || typeof meta.text !== 'string') return undefined
      const jobMeta = asRecord(meta.job)
      // Presentation metadata carries the camelCase projection, so the replay path
      // puts it back into the wire spelling the validator reads.
      const checked: JobCheck =
        jobMeta === undefined
          ? { ok: false, detail: 'a replay without a job snapshot' }
          : checkJob({
              id: jobMeta.id,
              kind: jobMeta.kind,
              label: jobMeta.label,
              status: jobMeta.status,
              detail: jobMeta.detail,
              started_at: jobMeta.startedAt,
              finished_at: jobMeta.finishedAt,
            })
      if (!checked.ok) return undefined
      const body = meta.text.length > 0 ? meta.text : '(no new output)'
      return {
        card: 'generic',
        content: [
          {
            type: 'text',
            text: `${body}${body.endsWith('\n') ? '' : '\n'}${jobStatusLine(checked.value)}`,
          },
        ],
      }
    },
  })

  const jobList = defineTool({
    name: 'job_list',
    description:
      'List background jobs held by the online remote nodes, with their ids, kinds, statuses, and start times. Use it to recover an id or check what is still running.',
    parameters: {},
    output: {
      schema: { type: 'array', items: JOB_SCHEMA },
      render: (_args, jobs) => [
        {
          type: 'text',
          text:
            jobs.length === 0
              ? '(no background jobs)'
              : jobs
                  .map((job) => `${job.id} [${job.kind}] ${job.status} — ${job.label}`)
                  .join('\n'),
        },
      ],
      presentationMeta: (_args, jobs): JsonValue => jobs.map((job) => ({ ...job })),
    },
    async execute(_args, exec): Promise<PublicJob[]> {
      // Offline nodes are skipped: they hold no reachable jobs. An online node that
      // fails is a failure, not a silently shorter list — an omitted job would look
      // like a job that never ran. Nodes outside the Agent's grant are not this
      // Agent's to enumerate at all.
      const granted = new Set(
        grantForAgent(exec.agent, deps.grants)?.nodes.map((node) => node.name) ?? [],
      )
      const online = deps.registry
        .list()
        .filter((meta) => meta.status === 'online' && granted.has(meta.name))
      const agent = agentLabel(exec)
      const perNode = await Promise.all(
        online.map(async (meta) => {
          const link = deps.linkFor(meta.node_id)
          if (link === undefined) fail('node_offline', `node ${meta.name} has no live link`)
          const answer = await link.request(
            METHOD_JOB_LIST,
            {},
            {
              deadlineMs: JOB_LIST_DEADLINE_MS,
              signal: exec.signal,
              ...(agent === undefined ? {} : { agent }),
            },
          )
          return jobListResult(answer, meta.name).map((job) => ({
            ...job,
            id: externalJobId(meta.name, job.id),
          }))
        }),
      )
      // Stable ordering across nodes: start time, then the external id, so two
      // reads of a changing set still agree on how the unchanged entries sort.
      return perNode
        .flat()
        .toSorted((left, right) =>
          left.startedAt === right.startedAt
            ? left.id < right.id
              ? -1
              : left.id > right.id
                ? 1
                : 0
            : left.startedAt - right.startedAt,
        )
    },
    presentCall() {
      return { card: 'generic', title: 'List background jobs', kind: 'read' }
    },
    presentResult(_args, result) {
      if (result.isError) return undefined
      const only = result.content.length === 1 ? result.content[0] : undefined
      const text = only?.type === 'text' ? only.text : undefined
      if (text === undefined) return undefined
      return { card: 'generic', content: [{ type: 'text', text }] }
    },
  })

  const jobKill = defineTool({
    name: 'job_kill',
    description:
      "Request cancellation of a running background job on its remote node. The node kills the job's process group; a job that already finished is reported as already-finished instead of failing.",
    parameters: {
      job_id: {
        type: 'string',
        required: true,
        description: 'Job id returned by shell with run_in_background.',
      },
      reason: {
        type: 'string',
        description: 'Optional short reason, recorded by the node and forwarded to the job.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          outcome: {
            type: 'string',
            required: true,
            enum: ['cancellation-requested', 'already-finished'],
            description: 'Whether cancellation was requested or the job had already ended.',
          },
          job: { ...JOB_SCHEMA, required: true },
        },
      },
      render: (_args, value) => [
        {
          type: 'text',
          text:
            value.outcome === 'already-finished'
              ? `job ${value.job.id} had already finished ${jobStatusLine(value.job)}`
              : `requested cancellation of job ${value.job.id}`,
        },
      ],
      presentationMeta: (_args, value): JsonValue => ({
        outcome: value.outcome,
        job: { ...value.job },
      }),
    },
    async execute(args, exec): Promise<JobKillValue> {
      const address = parseJobAddress(args.job_id)
      const node = resolveRemoteNode(deps, address.node)
      assertNodeGrant(exec.agent, deps.grants, address.node)
      const agent = agentLabel(exec)
      let answer: unknown
      try {
        answer = await node.link.request(
          METHOD_JOB_KILL,
          {
            job_id: address.jobId,
            ...(args.reason === undefined ? {} : { reason: args.reason }),
          },
          {
            deadlineMs: JOB_CALL_DEADLINE_MS,
            signal: exec.signal,
            ...(agent === undefined ? {} : { agent }),
          },
        )
      } catch (error) {
        if (isSigilError(error)) fail(error.code, `${node.name}: ${error.message}`)
        throw error
      }
      const result = jobKillResult(answer, node.name)
      if (result.job.id !== address.jobId) {
        fail(
          'bad_frame',
          `node ${node.name} answered job.kill for ${result.job.id} instead of ${address.jobId}`,
        )
      }
      return {
        outcome: result.outcome,
        job: { ...result.job, id: externalJobId(address.node, result.job.id) },
      }
    },
    presentCall(args) {
      return {
        card: 'generic',
        title: `Kill background job ${args.job_id}`,
        kind: 'execute',
        rawInput: args.job_id,
      }
    },
    presentResult(_args, result) {
      if (result.isError) return undefined
      const only = result.content.length === 1 ? result.content[0] : undefined
      const text = only?.type === 'text' ? only.text : undefined
      if (text === undefined) return undefined
      return { card: 'generic', content: [{ type: 'text', text }] }
    },
  })

  return [jobOutput, jobList, jobKill]
}
