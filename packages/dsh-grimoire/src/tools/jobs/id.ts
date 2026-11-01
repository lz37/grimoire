/**
 * The external spelling of one background job id.
 *
 * The node issues a job id that names nothing outside its own process, and the
 * job tools take no node argument, so the model-facing id carries the node:
 * `<node-alias>:<weaved-job-id>`, for example `dev:bash-0123456789abcdef`. The
 * alias is the registry name the same model already uses in `res://fs` paths,
 * and node names cannot contain `:`, so the first separator is unambiguous.
 *
 * Encoding the owner in the id is what makes routing survive a dsh restart: a
 * job id read out of a saved transcript still says which node holds the job, so
 * no process-local index has to be rebuilt. The wire never sees this form —
 * every RPC carries the raw `weaved` id, which stays exactly what the node
 * issued.
 */
import { fail } from '#src/errors'

/** Separator between the node alias and the node-issued job id. */
export const JOB_ID_SEPARATOR = ':'

/**
 * Compose the model-visible id for one node-issued job.
 * @param node - registry alias of the node that owns the job.
 * @param jobId - the raw id `shell.start` returned.
 * @returns the external id every job tool takes.
 */
export function externalJobId(node: string, jobId: string): string {
  return `${node}${JOB_ID_SEPARATOR}${jobId}`
}

/** One external job id split back into its owner and the node-issued id. */
export interface JobAddress {
  /** Node alias, the first half before the separator. */
  readonly node: string
  /** Raw id the node issued and understands on the wire. */
  readonly jobId: string
}

/**
 * Split one model-supplied job id.
 * @param value - the id a job tool was called with.
 * @returns the node alias and the raw job id.
 * @throws HarnessError `bad_frame` when the id has no `<node>:<job-id>` form; a
 *   failure here means the value never came from `shell.start` or `job_list`.
 */
export function parseJobAddress(value: string): JobAddress {
  const index = value.indexOf(JOB_ID_SEPARATOR)
  if (index <= 0 || index === value.length - 1) {
    fail(
      'bad_frame',
      `job_id must be <node>:<job-id>, not ${JSON.stringify(value)}; use the id the background call returned, or job_list`,
    )
  }
  return { node: value.slice(0, index), jobId: value.slice(index + 1) }
}
