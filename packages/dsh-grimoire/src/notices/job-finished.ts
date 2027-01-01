import { resultReadContinuation } from 'arcanist'
import { NOTIFY_JOB_FINISHED } from 'sigil'

import type { JobStatus, NodeNotice } from 'sigil'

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

/**
 * Keep the completion even when there is no confirmed stored-result link.
 *
 * A notice is an injected user message, not a `tool/result` event, so it has no
 * `meta.history`. The text preserves the trusted result receipt, or names the
 * durable recovery path (`read { target: "result", path: "." }`) when no
 * confirmed address exists.
 */
export function jobFinishedText(path: string | undefined, job: JobFinished): string {
  const settled = job.exitCode === undefined ? job.status : `${job.status}, exit ${job.exitCode}`
  const summary = `${JOB_FINISHED_LABEL} job ${job.id} finished (${settled}, ${job.lines} lines)`
  return path === undefined
    ? `${summary}; no confirmed read target. List this Agent's stored results with read { target: "result", path: "." }.`
    : `${summary}; read: ${resultReadContinuation(path, JOB_FINISHED_SELECTOR)}`
}
