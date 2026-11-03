/**
 * The result-snapshot resource: `res://result/<id>`.
 *
 * Snapshots exist so one large tool result can be re-read by address instead of
 * staying in the conversation. The store that writes those snapshots arrives in
 * a later slice, so this adapter owns the address shape now and refuses to serve
 * content: an address it recognized must fail loudly rather than answer with
 * invented bytes, because the model would then reason over a document no tool
 * ever produced.
 *
 * The id is exactly one path segment. A trailing selector is kept on the plan
 * like every other text resource, so the store that lands later receives the
 * same window contract the documentation and metadata resources use.
 */
import { fail } from '#src/errors'
import type { ReadResource, ReadTarget, ResultReadPlan } from '#src/tools/read/types'

/** Root of the snapshot namespace; ids are one segment below it. */
const RESULT_ROOT = 'res://result'

/** Prefix an addressed snapshot must carry before its id starts. */
const RESULT_PREFIX = `${RESULT_ROOT}/`

/** `res://result/<id>`: the address shape of a stored snapshot. */
export const resultReadResource: ReadResource<ResultReadPlan> = {
  root: RESULT_ROOT,
  parse(target: ReadTarget): ResultReadPlan | undefined {
    if (!target.base.startsWith(RESULT_PREFIX)) return undefined
    const id = target.base.slice(RESULT_PREFIX.length)
    // One non-empty segment, never a directory entry: a slash addresses
    // something this namespace does not define, and `.`/`..` name no snapshot.
    if (id.length === 0 || id === '.' || id === '..' || id.includes('/')) return undefined
    return {
      kind: 'result',
      id,
      uri: target.uri,
      selector: target.selector,
      offset: target.offset,
      limit: target.limit,
    }
  },
  read(plan: ResultReadPlan) {
    fail(
      'path_invalid',
      `result snapshot ${JSON.stringify(plan.uri)} cannot be read: result snapshots are not implemented in this release and no stored content exists; report that instead of guessing, inventing, or paraphrasing snapshot contents`,
    )
  },
  narrow(): undefined {
    return undefined
  },
}
