/**
 * The result-snapshot resource: `res://result/<id>`.
 *
 * Snapshots exist so one large tool result can be re-read by address instead of
 * staying in the conversation. The store is per-Agent and lives in this plugin;
 * this adapter resolves an id only for the calling Agent, so one Agent cannot
 * read another's snapshot and a missing, expired, or foreign id is the same
 * `path_invalid` answer.
 *
 * The id is exactly one path segment. The selector is the shared read view's
 * line selector; `:img` is not valid here and fails through the same parser as
 * any other non-fs image request.
 */
import { fail } from '#src/errors'
import type { ReadContext, ReadResource, ReadTarget, ResultReadPlan } from '#src/tools/read/types'
import { narrowText, windowText } from '#src/tools/read/window'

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
      uri: target.base,
      selector: target.selector,
      offset: target.offset,
      limit: target.limit,
    }
  },
  read(plan: ResultReadPlan, context: ReadContext) {
    const agent = context.exec.agent
    if (agent === undefined || context.results === undefined) {
      fail(
        'path_invalid',
        `result snapshot ${JSON.stringify(plan.uri)} is not readable without an Agent-scoped result store`,
      )
    }
    const stored = context.results.read(String(agent.id), plan.id)
    if (stored === undefined) {
      fail(
        'path_invalid',
        `result snapshot ${JSON.stringify(plan.uri)} is missing, expired, or belongs to another Agent; do not guess or paraphrase its contents`,
      )
    }
    return windowText(plan, stored.text, 'text/plain')
  },
  narrow(raw) {
    return narrowText(raw, 'text/plain')
  },
  selected(plan: ResultReadPlan): boolean {
    return plan.selector !== undefined
  },
}
