import { CoreError } from '#arcanist/domain/errors'
import {
  optionalBoolean,
  optionalNumber,
  optionalObject,
  optionalString,
  optionalStrings,
  requiredString,
} from '#arcanist/operations/args'

import type { Operation, ValidatedArgs } from '#arcanist/tools/pipeline'

export type TransferEndpoint = { readonly target: string; readonly path: string }

export interface TransferInput {
  readonly from: TransferEndpoint
  readonly to: TransferEndpoint
  readonly overwrite?: boolean
  readonly gitignore?: boolean
  readonly include?: readonly string[]
  readonly exclude?: readonly string[]
  readonly timeout_ms?: number
  readonly wait_ms?: number
  readonly run_in_background?: boolean
  readonly description?: string
}

function endpoint(args: ValidatedArgs, name: 'from' | 'to'): TransferEndpoint {
  const value = optionalObject(args, name)
  if (value === undefined) throw new Error(`missing validated transfer ${name}`)
  return { target: requiredString(value, 'target'), path: requiredString(value, 'path') }
}

export const transfer: Operation = (args, ctx) => {
  if (ctx.transfer === undefined) throw new CoreError('overloaded', 'transfer is unavailable')
  return ctx.transfer({
    from: endpoint(args, 'from'),
    to: endpoint(args, 'to'),
    overwrite: optionalBoolean(args, 'overwrite'),
    gitignore: optionalBoolean(args, 'gitignore'),
    include: optionalStrings(args, 'include'),
    exclude: optionalStrings(args, 'exclude'),
    timeout_ms: optionalNumber(args, 'timeout_ms'),
    wait_ms: optionalNumber(args, 'wait_ms'),
    run_in_background: optionalBoolean(args, 'run_in_background'),
    description: optionalString(args, 'description'),
  })
}
