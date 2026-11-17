import { CoreError } from '#arcanist/domain/errors'
import { validateSelector } from '#arcanist/selection/core'

import type { ReadCapability } from '#arcanist/selection/capabilities'

export interface SelectorProperty {
  readonly type: 'array'
  readonly items: { readonly type: 'string' }
  readonly description: string
}

/** How one capability's ranges are counted, as the schema spells it. */
function unitWords(capability: ReadCapability): string {
  if (capability.unit === 'logical') return 'logical lines and folded ranges ("folded:1-2000")'
  return capability.unit === 'real-line' ? 'real lines' : 'items'
}

/** The schema fragment one action's selector property carries. */
export function selectorProperty(capability: ReadCapability): SelectorProperty {
  const unit = unitWords(capability)
  const raw = capability.raw ? '"raw" suppresses numbering' : '"raw" is rejected'
  const fallback =
    capability.unit === 'logical' ? `; omit for folded:1-${capability.defaultItems}` : ''
  return {
    type: 'array',
    items: { type: 'string' },
    description: `${capability.action}: ${unit}; ranges like "100-200", "-100", "100+20"; ${raw}${fallback}`,
  }
}

/** A selector property spanning several actions of one tool. */
export function selectorPropertyForActions(
  capabilities: readonly ReadCapability[],
): SelectorProperty {
  const rules = capabilities
    .map((capability) => {
      const raw = capability.raw ? 'raw supported' : 'raw unsupported'
      return `${capability.action}: ${unitWords(capability)}, ${raw}`
    })
    .join('; ')
  return {
    type: 'array',
    items: { type: 'string' },
    description: `Selector rules by action — ${rules}.`,
  }
}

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
