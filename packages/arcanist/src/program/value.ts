import { CoreError } from '#arcanist/domain/errors'
import { isRecord } from '#arcanist/domain/json'

import type { FailureCode, Json } from '#arcanist/domain/errors'
import type { Produced } from '#arcanist/tools/produced'

/** Keep the execution receipt on Produced; a business value is not a receipt. */
export function programValue(result: Produced): Json {
  const data = result.program
  // MCP's isError bit is part of a completed business reply, distinguished
  // from transport failures by the producer's execution facts.
  if (result.isError && result.execution?.facts === undefined) {
    if (isRecord(result.value)) {
      const { code, message, data: error } = result.value
      if (typeof code === 'string' && typeof message === 'string') {
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The pipeline projects a typed failure here; keep its original code without a second registry.
        throw new CoreError(code as FailureCode, message, error)
      }
    }
    // A structured local failure (for example a partial transfer receipt)
    // remains business data when its own program value is complete.
    if (data?.status === 'complete' && data.value !== undefined) return data.value
    throw new CoreError('upstream_error', 'tool rejected the call')
  }
  if (data === undefined) return result.value
  if (data.status === 'complete' && data.value !== undefined) return data.value
  if (data.status === 'limit') {
    throw new CoreError(
      'result_too_large',
      data.reason === 'stored_result'
        ? 'the result was stored; read it using the execution receipt'
        : 'program data exceeds the byte limit',
      { reason: data.reason ?? 'program_bytes' },
    )
  }
  throw new CoreError('upstream_error', 'tool did not return complete program data', {
    reason: data.reason ?? 'partial_program_data',
    ...(data.value === undefined ? {} : { partial: data.value }),
  })
}
