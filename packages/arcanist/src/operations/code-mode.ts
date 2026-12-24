import { CoreError } from '#arcanist/domain/errors'
import { optionalBoolean, optionalNumber, requiredString } from '#arcanist/operations/args'

import type { Operation } from '#arcanist/tools/pipeline'

export interface CodeModeInput {
  readonly code: string
  readonly timeout?: number
  readonly reset?: boolean
}

export const codeMode: Operation = (args, ctx) => {
  if (ctx.program) throw new CoreError('target_denied', 'Nested code_mode is not permitted')
  if (!ctx.codeMode) throw new CoreError('overloaded', 'Code Mode is unavailable on this host')
  return ctx.codeMode({
    code: requiredString(args, 'code'),
    timeout: optionalNumber(args, 'timeout'),
    reset: optionalBoolean(args, 'reset'),
  })
}
