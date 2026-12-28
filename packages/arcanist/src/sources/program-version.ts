import { CoreError } from '#arcanist/domain/errors'

import type { Scope } from '#arcanist/domain/scope'
import type { ObservationStore } from '#arcanist/ports/types'
import type { CallContext } from '#arcanist/tools/spec'

/** Use the admitted resource or program revision. Null requests a guarded create. */
export function programVersion(
  observations: ObservationStore,
  scope: Scope,
  path: string,
  call?: CallContext,
): string | null | undefined {
  if (call?.program === undefined) return call?.bridge?.files?.version
  const version = call.program.version
  const last = observations.get(scope, path)
  if (version === undefined || (version !== null && last === undefined)) {
    throw new CoreError(
      'precondition_failed',
      `program mutation needs an observed version for ${path}`,
      {
        reason: 'not_observed',
      },
    )
  }
  if (last !== undefined && last !== version) {
    throw new CoreError('precondition_failed', `observed version for ${path} is stale`, {
      reason: 'stale_version',
    })
  }
  return version
}
