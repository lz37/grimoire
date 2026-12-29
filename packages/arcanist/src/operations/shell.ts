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

/** Run on the resolved target; only the node knows the current shell directory. */
export const shellRun: Operation = async (args, ctx) => {
  const scope = operationScope(ctx)
  const workdir = optionalString(args, 'workdir')
  if (workdir !== undefined) assertPathShape(scope, workdir)
  const description = optionalString(args, 'description')
  const input: ShellInput = {
    ...(workdir === undefined ? {} : { workdir }),
    command: requiredString(args, 'command'),
    shell: optionalString(args, 'shell'),
    runInBackground: optionalBoolean(args, 'run_in_background') ?? false,
    ...(optionalBoolean(args, 'fresh') === true ? { fresh: true } : {}),
    timeoutMs: requiredNumber(args, 'timeout_ms'),
    ...(description === undefined ? {} : { description }),
  }
  return ctx.shell.run(scope, input)
}

/** The P3 shell adapters, keyed by the contract adapter names that select them. */
export const shellOperations: OperationTable = {
  'shell.run': shellRun,
}
