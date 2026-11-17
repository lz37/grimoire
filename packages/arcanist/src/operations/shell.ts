import { assertPathShape } from '#arcanist/domain/path'
import {
  optionalBoolean,
  optionalString,
  requiredNumber,
  requiredString,
} from '#arcanist/operations/args'
import { operationScope } from '#arcanist/operations/scope'

import type { ShellInput } from '#arcanist/sources/types'
import type { Operation } from '#arcanist/tools/pipeline'
import type { OperationTable } from '#arcanist/tools/registry'

/**
 * `shell.run`: one command in a fresh shell on the resolved target.
 *
 * `workdir`, `command`, `shell`, `timeout` and `run_in_background` map onto the
 * current shell port unchanged, in the order the grouped tool built them: the
 * path shape is checked against the scope before the node ever sees it, and the
 * timeout is the caller's own budget with no default substituted.
 *
 * `description` is job metadata: the operation forwards it with the request and
 * the shell source sends it only on a background start, where a job exists to
 * carry it. A foreground run's wire parameters are unchanged.
 */
export const shellRun: Operation = async (args, ctx) => {
  const scope = operationScope(ctx)
  const workdir = requiredString(args, 'workdir')
  assertPathShape(scope, workdir)
  const description = optionalString(args, 'description')
  const input: ShellInput = {
    workdir,
    command: requiredString(args, 'command'),
    shell: optionalString(args, 'shell'),
    runInBackground: optionalBoolean(args, 'run_in_background') ?? false,
    timeoutMs: requiredNumber(args, 'timeout'),
    ...(description === undefined ? {} : { description }),
  }
  return ctx.shell.run(scope, input)
}

/** The P3 shell adapters, keyed by the contract adapter names that select them. */
export const shellOperations: OperationTable = {
  'shell.run': shellRun,
}
