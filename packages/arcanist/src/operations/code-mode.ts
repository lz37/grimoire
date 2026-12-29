import { CoreError } from '#arcanist/domain/errors'
import {
  optionalBoolean,
  optionalNumber,
  optionalString,
  requiredString,
} from '#arcanist/operations/args'

import type { ExecutionOptions } from '#arcanist/runtime/unseen-servant'
import type { Operation } from '#arcanist/tools/pipeline'

export interface CodeModeInput extends ExecutionOptions {
  readonly code: string
  readonly reset?: boolean
}

export const codeMode: Operation = (args, ctx) => {
  if (ctx.program) throw new CoreError('target_denied', 'Nested code_mode is not permitted')
  if (!ctx.codeMode) throw new CoreError('overloaded', 'Code Mode is unavailable on this host')
  const reset = optionalBoolean(args, 'reset')
  const background = optionalBoolean(args, 'run_in_background')
  if (background && reset)
    throw new CoreError('bad_frame', 'An independent Kernel cannot reset the persistent Kernel', {
      reason: 'invalid_arguments',
      field: 'reset',
    })
  return ctx.codeMode({
    code: requiredString(args, 'code'),
    timeout_ms: optionalNumber(args, 'timeout_ms'),
    wait_ms: optionalNumber(args, 'wait_ms'),
    description: optionalString(args, 'description'),
    run_in_background: background,
    reset,
  })
}
