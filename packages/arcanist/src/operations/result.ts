import { CoreError } from '#arcanist/domain/errors'
import { optionalStrings } from '#arcanist/operations/args'
import { READ_CAPABILITIES } from '#arcanist/selection/capabilities'
import { assertSelector } from '#arcanist/selection/schema'

import type { Operation, ValidatedArgs } from '#arcanist/tools/pipeline'

/** The opaque logical result id shape issued by the deployment. */
const RESULT_PATH = /^[0-9a-f]{32}$/u

/** A malformed result path is a caller error, never a path to normalize or probe. */
function invalidResultPath(): never {
  throw new CoreError(
    'bad_frame',
    'result path must be "." to list stored results or a 32-character lowercase hexadecimal result id from a trusted receipt',
    {
      reason: 'invalid_params',
      field: 'path',
      accepted: ['.', '32 lowercase hexadecimal characters'],
    },
  )
}

/** Only exact `.` lists; every other accepted path is an issued opaque logical id. */
export function resultPath(args: ValidatedArgs): string {
  const path = args['path']
  if (typeof path !== 'string' || (path !== '.' && !RESULT_PATH.test(path))) {
    invalidResultPath()
  }
  return path
}

/**
 * The read-only `result` resource target, reached through `read`.
 *
 * `path: "."` lists this Agent's visible stored results through the listing
 * capability; an issued opaque path reads one page through the content
 * capability. Neither path resolves an execution target, reads or changes a
 * default, touches a file, or records a file observation. The source owns
 * Agent ownership, stored identity, and page selection; a historical result
 * read is not a current write-version proof.
 */
export const readStored: Operation = async (args, ctx) => {
  const path = resultPath(args)
  const selector = optionalStrings(args, 'selector')
  const access = {
    signal: ctx.signal,
    ...(ctx.checkMemorySnapshot === undefined ? {} : { checkSnapshot: ctx.checkMemorySnapshot }),
  }
  if (path === '.') {
    assertSelector(READ_CAPABILITIES['result.list'], selector)
    return ctx.results.list(selector, access)
  }
  assertSelector(READ_CAPABILITIES['result.read'], selector)
  return ctx.results.read(path, { selector, ...access })
}
