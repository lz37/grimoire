import { CoreError } from '#arcanist/domain/errors'

import type { ReadCapability } from '#arcanist/selection/capabilities'

export interface SelectorProperty {
  readonly type: 'array'
  readonly items: { readonly type: 'string' }
  readonly description: string
}

/** The schema fragment one action's selector property carries. */
export function selectorProperty(capability: ReadCapability): SelectorProperty {
  const unit = capability.unit === 'real-line' ? 'real lines' : 'items'
  const raw = capability.raw ? '"raw" suppresses numbering' : '"raw" is rejected'
  return {
    type: 'array',
    items: { type: 'string' },
    description: `${capability.action}: ${unit}; ranges like "100-200", "-100", "100+20"; ${raw}`,
  }
}

/** A selector property spanning several actions of one tool. */
export function selectorPropertyForActions(
  capabilities: readonly ReadCapability[],
): SelectorProperty {
  const rules = capabilities
    .map((capability) => {
      const unit = capability.unit === 'real-line' ? 'real lines' : 'items'
      const raw = capability.raw ? 'raw supported' : 'raw unsupported'
      return `${capability.action}: ${unit}, ${raw}`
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

/** Reject a selector form the action's capability does not support. */
export function assertSelector(
  capability: ReadCapability,
  selector: readonly string[] | undefined,
): void {
  if (selector === undefined) return
  if (selector.includes('raw') && !capability.raw) {
    throw new CoreError(
      'bad_frame',
      `raw is not supported for ${capability.action}; use an item range`,
      {
        reason: 'selector_unsupported',
        field: 'selector',
        kind: 'raw',
        action: capability.action,
        accepted: ['range'],
      },
    )
  }
}
