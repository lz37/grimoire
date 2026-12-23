import { resultReadContinuation } from 'arcanist'
import { NOTIFY_JOB_FINISHED } from 'sigil'

import type { UserMessage } from '@deepseek-ai/dsh-llm'
import type { JobStatus, NodeNotice } from 'sigil'

import type { NoticeAgent } from '#dsh-grimoire/notices/agent'

/**
 * One notice audience member with both message doors.
 *
 * A job notice is the first kind whose wake policy is the host's: a running
 * Agent receives context without a second turn, while an idle one is woken so
 * the message is read at all.
 */
export interface DeliverableAgent extends NoticeAgent {
  readonly status: 'idle' | 'running'
  followup(message: UserMessage): void
  inject(message: UserMessage): void
}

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
  /** Milliseconds since the epoch when the job finished, when the node reported it. */
  readonly completed_ms?: number
  /** Bytes the closed result holds. */
  readonly bytes: number
  /** Lines the closed result holds. */
  readonly lines: number
}

/** The payload read as a fact: who started the job, and how it ended. */
export interface JobFinishedNotice {
  /** The Agent that started the job, when the node recorded one. */
  readonly agent: string | undefined
  /** Original binding; never an authorization decision on its own. */
  readonly workspace?: {
    readonly name: string
    readonly root: string | undefined
    readonly registration?: string
  }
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
  const completed = 'completed_ms' in data ? data.completed_ms : undefined
  if (completed !== undefined && !isCount(completed)) return undefined
  const name = 'workspace' in data ? data.workspace : undefined
  const root = 'workspace_root' in data ? data.workspace_root : undefined
  const registration = 'workspace_registration' in data ? data.workspace_registration : undefined
  if (name !== undefined && typeof name !== 'string') return undefined
  if (root !== undefined && (typeof root !== 'string' || name === undefined)) return undefined
  if (
    registration !== undefined &&
    (typeof registration !== 'string' || registration.length === 0 || name === undefined)
  )
    return undefined
  return {
    agent: named,
    ...(name === undefined
      ? {}
      : {
          workspace: {
            name,
            root,
            ...(registration === undefined ? {} : { registration }),
          },
        }),
    job: {
      id,
      status,
      bytes,
      lines,
      ...(code === undefined ? {} : { exitCode: code }),
      ...(completed === undefined ? {} : { completed_ms: completed }),
    },
  }
}

/** A non-negative finite safe integer, as the node reports counters and timestamps. */
function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

/** Keep the completion even when there is no confirmed stored-result link. */
export function jobFinishedText(path: string | undefined, job: JobFinished): string {
  const settled = job.exitCode === undefined ? job.status : `${job.status}, exit ${job.exitCode}`
  const summary = `${JOB_FINISHED_LABEL} job ${job.id} finished (${settled}, ${job.lines} lines)`
  return path === undefined
    ? `${summary}; no confirmed read target. List visible stored results with read { target: "result", path: "." } when allowed.`
    : `${summary}; read: ${resultReadContinuation(path, JOB_FINISHED_SELECTOR)}`
}

/** Why a finished-job notice reached nobody. */
export type JobFinishedDrop = 'agent_missing' | 'agent_unknown' | 'undelivered' | 'duplicate'

/** Bounded once-only mark for one identity tuple `(nodeId, agent, job id)`. */
export interface JobFinishedDedup {
  /**
   * Claim one finished-job identity.
   * @returns `true` the first time, `false` for a duplicate still in the window.
   */
  claim(nodeId: string, agent: string, jobId: string): boolean
}

/**
 * Create a bounded FIFO deduplicator for job-finished frames.
 *
 * The identity is scoped by authenticated node identity, recipient Agent, and
 * job id, so a replacement node or another Agent is never confused with the
 * original event. The oldest identity is evicted once `limit` entries exist.
 * @param limit - maximum identities retained; defaults to 1024.
 */
export function createJobFinishedDedup(limit = 1024): JobFinishedDedup {
  if (!Number.isSafeInteger(limit) || limit < 1) {
    throw new Error('job-finished dedup limit must be a positive safe integer')
  }
  const order: string[] = []
  const seen = new Set<string>()
  return {
    claim(nodeId, agent, jobId) {
      const key = JSON.stringify([nodeId, agent, jobId])
      if (seen.has(key)) return false
      seen.add(key)
      order.push(key)
      if (order.length > limit) {
        const oldest = order.shift()
        if (oldest !== undefined) seen.delete(oldest)
      }
      return true
    },
  }
}

/** What one delivery did. */
export type JobFinishedOutcome =
  | { readonly delivered: true; readonly agent: string }
  | { readonly delivered: false; readonly reason: JobFinishedDrop }

/** Everything one delivery needs. */
export interface JobFinishedDelivery {
  /** Every live Agent this plugin may address right now. */
  readonly agents: readonly DeliverableAgent[]
  /** The Agent the notice names, when the payload named one. */
  readonly agent: string | undefined
  /** Authenticated node identity behind the link that delivered the frame, when known. */
  readonly nodeId?: string | undefined
  /** Bounded once-only mark; active when both `nodeId` and `agent` are present. */
  readonly dedup?: JobFinishedDedup | undefined
  /** Confirmed stored-result logical path for the recipient, if any. */
  readonly path?: string | undefined
  /** The job, as the notice described it. */
  readonly job: JobFinished
  /**
   * Deliver one labelled message to one Agent.
   *
   * The caller owns message construction, the busy/idle wake policy, and the
   * "Agent already gone" case, and answers whether it reached anybody.
   */
  readonly deliver: (agent: DeliverableAgent, text: string) => boolean
}

/**
 * Deliver one finished job to the one Agent that started it.
 *
 * `job_finished`: the node closed one background job's result.
 *
 * A background job is started by one Agent and outlives the call that started
 * it, so the only way to learn that it ended is this notice.
 *
 * Two rules shape the delivery:
 *
 * - **the caller's wake policy is the policy.** An idle Agent is woken with a
 *   follow-up so it can read the notice; a running Agent receives it without
 *   starting a second turn;
 * - **one job is one message.** The node emits one notice per job and never
 *   merges two, so the frame itself is the once-only mark.
 *
 * The node alias is never read from the payload: the host resolves it from the
 * authenticated link that delivered the frame, which is the only authority for
 * which machine ran the command.
 *
 * Exactly one message: the payload's Agent is the address, never a list. A
 * notice that names no Agent, names one this plugin does not serve, or loses the
 * race against that Agent's disposal delivers nothing and says why, so the caller
 * can log the drop instead of guessing.
 * @param delivery - the audience, the notice, and the deliverer.
 * @returns which Agent received it, or why nobody did.
 */
export function deliverJobFinished(delivery: JobFinishedDelivery): JobFinishedOutcome {
  const agent = delivery.agent
  if (agent === undefined) return { delivered: false, reason: 'agent_missing' }
  if (
    delivery.nodeId !== undefined &&
    delivery.dedup !== undefined &&
    !delivery.dedup.claim(delivery.nodeId, agent, delivery.job.id)
  ) {
    return { delivered: false, reason: 'duplicate' }
  }
  const target = delivery.agents.find((candidate) => candidate.id === agent)
  if (target === undefined) return { delivered: false, reason: 'agent_unknown' }
  if (!delivery.deliver(target, jobFinishedText(delivery.path, delivery.job))) {
    return { delivered: false, reason: 'undelivered' }
  }
  return { delivered: true, agent }
}
