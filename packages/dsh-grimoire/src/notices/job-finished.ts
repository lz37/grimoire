/**
 * `job_finished`: the node closed one background job's result.
 *
 * A background job is started by one Agent and outlives the call that started
 * it, so the only way to learn that it ended is this notice. What this module
 * owns is the whole host half of that contract: reading the payload, choosing the
 * one Agent it is for, and turning it into one clearly labelled message.
 *
 * Three rules shape it:
 *
 * - **the notice is addressed, not broadcast.** The payload names the Agent that
 *   started the job, because the job's result is filed under that Agent on the
 *   node; a notice that names nobody, or somebody this plugin no longer serves,
 *   is dropped rather than sent to a neighbour that could not read the result;
 * - **the notice is injected, never followed up.** The Agent may be idle, and
 *   waking it would be this plugin inventing work; the message waits for the next
 *   step, exactly like the notice it stands for;
 * - **one job is one message.** The node emits one notice per job and never
 *   merges two, so the frame itself is the once-only mark.
 *
 * The node alias is never read from the payload: the host resolves it from the
 * authenticated link that delivered the frame, which is the only authority for
 * which machine ran the command.
 */
import { NOTIFY_JOB_FINISHED, type JobStatus, type NodeNotice } from 'sigil'
import type { NoticeAgent } from '#dsh-grimoire/notices/agent'

/** Label every injected job-finished message starts with. */
export const JOB_FINISHED_LABEL = '[job finished]'

/** The page a finished job is read from: its tail, which is what just arrived. */
export const JOB_FINISHED_SELECTOR: readonly string[] = Object.freeze(['-200'])

/** The statuses a closed result can report; a notice carries no other. */
const TERMINAL: Readonly<Record<string, JobStatus | undefined>> = {
  completed: 'completed',
  killed: 'killed',
  failed: 'failed',
}

/** One finished job, as the notice describes it. */
export interface JobFinished {
  /** The job's result: the virtual file name `result` pages and `job` lists. */
  readonly id: string
  /** How the command ended. */
  readonly status: JobStatus
  /** The leader's exit code, when it had one. */
  readonly exitCode?: number
  /** Bytes the closed result holds. */
  readonly bytes: number
  /** Lines the closed result holds. */
  readonly lines: number
}

/** The payload read as a fact: who started the job, and how it ended. */
export interface JobFinishedNotice {
  /** The Agent that started the job, when the node recorded one. */
  readonly agent: string | undefined
  /** The job itself. */
  readonly job: JobFinished
}

/**
 * Read one notice as a finished job, or `undefined` when it is not one.
 *
 * A kind this build does not know, a payload that is not an object, and a field
 * of the wrong shape all yield `undefined`: a notice is information, and a
 * half-read one would describe a result that may not be there at all.
 * @param notice - one decoded `notify` frame.
 * @returns the job it describes, or `undefined`.
 */
export function asJobFinished(notice: NodeNotice): JobFinishedNotice | undefined {
  if (notice.kind !== NOTIFY_JOB_FINISHED) return undefined
  const data = notice.data
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return undefined
  const id = 'id' in data ? data.id : undefined
  if (typeof id !== 'string' || id.length === 0) return undefined
  const reported = 'status' in data ? data.status : undefined
  if (typeof reported !== 'string') return undefined
  const status = TERMINAL[reported]
  if (status === undefined) return undefined
  const bytes = 'bytes' in data ? data.bytes : undefined
  if (!isCount(bytes)) return undefined
  const lines = 'lines' in data ? data.lines : undefined
  if (!isCount(lines)) return undefined
  // `agent` is optional on the wire: the node writes it only when the request
  // named one. Present but unreadable is a payload this build cannot address.
  const named = 'agent' in data ? data.agent : undefined
  if (named !== undefined && (typeof named !== 'string' || named.length === 0)) return undefined
  // `exit_code` is likewise only written when the command ended with one.
  const code = 'exit_code' in data ? data.exit_code : undefined
  if (code !== undefined && !isCount(code)) return undefined
  return {
    agent: named,
    job: {
      id,
      status,
      bytes,
      lines,
      ...(code === undefined ? {} : { exitCode: code }),
    },
  }
}

/** A non-negative whole count, as the node reports bytes and lines. */
function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

/**
 * The one message one finished job becomes.
 *
 * It names the job, how it ended, and the exact call that reads what the command
 * printed, because the Agent reading this has no other way to learn the job
 * existed: its result is on the node, where only `result` can reach it. The tool
 * name and fields are the ones the model's surface actually exposes.
 * @param node - registry name of the node that finished the job.
 * @param job - the job, as the notice described it.
 * @returns the message body the owning Agent receives.
 */
export function jobFinishedText(node: string, job: JobFinished): string {
  const settled = job.exitCode === undefined ? job.status : `exit ${job.exitCode}`
  return (
    `${JOB_FINISHED_LABEL} job ${job.id} finished (${settled}, ${job.lines} lines); read: ` +
    `result { node: ${JSON.stringify(node)}, id: ${JSON.stringify(job.id)}, ` +
    `selector: ${JSON.stringify(JOB_FINISHED_SELECTOR)} }`
  )
}

/** Why a finished-job notice reached nobody. */
export type JobFinishedDrop = 'agent_missing' | 'agent_unknown' | 'undelivered'

/** What one delivery did. */
export type JobFinishedOutcome =
  | { readonly delivered: true; readonly agent: string }
  | { readonly delivered: false; readonly reason: JobFinishedDrop }

/** Everything one delivery needs. */
export interface JobFinishedDelivery {
  /** Every live Agent this plugin may address right now. */
  readonly agents: readonly NoticeAgent[]
  /** The Agent the notice names, when the payload named one. */
  readonly agent: string | undefined
  /** Registry name of the node that finished the job, from its link. */
  readonly node: string
  /** The job, as the notice described it. */
  readonly job: JobFinished
  /**
   * Deliver one labelled user-source message to one Agent.
   *
   * The caller owns message construction and the "Agent already gone" case, and
   * answers whether it reached anybody.
   */
  readonly inject: (agentId: string, text: string) => boolean
}

/**
 * Deliver one finished job to the one Agent that started it.
 *
 * Exactly one message: the payload's Agent is the address, never a list. A
 * notice that names no Agent, names one this plugin does not serve, or loses the
 * race against that Agent's disposal delivers nothing and says why, so the caller
 * can log the drop instead of guessing.
 * @param delivery - the audience, the notice, and the injector.
 * @returns which Agent received it, or why nobody did.
 */
export function deliverJobFinished(delivery: JobFinishedDelivery): JobFinishedOutcome {
  const agent = delivery.agent
  if (agent === undefined) return { delivered: false, reason: 'agent_missing' }
  if (!delivery.agents.some((candidate) => candidate.id === agent)) {
    return { delivered: false, reason: 'agent_unknown' }
  }
  if (!delivery.inject(agent, jobFinishedText(delivery.node, delivery.job))) {
    return { delivered: false, reason: 'undelivered' }
  }
  return { delivered: true, agent }
}
