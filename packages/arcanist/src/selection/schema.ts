import { CoreError } from '#arcanist/domain/errors'
import { validateSelector } from '#arcanist/selection/core'

import type { ReadCapability } from '#arcanist/selection/capabilities'

/** Reject a selector on an action that has no logical sequence. */
export function assertNoSelector(action: string, selector: readonly string[] | undefined): void {
  if (selector === undefined) return
  throw new CoreError('bad_frame', `${action} does not accept selector`, {
    reason: 'selector_unsupported',
    field: 'selector',
    action,
    accepted: [],
  })
}

/** Validate one selector through the shared core before the source is asked. */
export function assertSelector(
  capability: ReadCapability,
  selector: readonly string[] | undefined,
): void {
  if (selector === undefined) return
  validateSelector(selector, capability)
}
