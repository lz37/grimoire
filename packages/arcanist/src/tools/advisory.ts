import type { Json } from '#arcanist/domain/errors'

/**
 * One model-facing suggestion that rides beside an outcome's value.
 *
 * A suggestion is an object rather than a kind string with a central switch:
 * every family owns its own wording and its own structured half, and adding one
 * must not mean editing a dispatcher that already knows about the others.
 *
 * `render` is the sentence the model reads; `fields` is the same fact as data,
 * so a caller that wants to act on it never parses the sentence. `order` decides
 * position among the suggestions of one outcome.
 */
export interface Advisory {
  readonly kind: string
  readonly order: number
  render(): string
  fields(): Json
}
