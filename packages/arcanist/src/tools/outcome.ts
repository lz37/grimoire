import type { Json } from '#arcanist/domain/errors'
import type { ImageAttachment } from '#arcanist/domain/image'
import type { Advisory } from '#arcanist/tools/advisory'

/**
 * One model-facing content part. An attachment names stored bytes; it never
 * carries them.
 *
 * The reference is kept whole rather than flattened into the part so a host can
 * hand it to its own content block unchanged: the store's reference is the
 * store's contract, and a projection that rebuilt it field by field would be a
 * second, silently narrower definition of it.
 */
export type ContentPart =
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'attachment'; readonly attachment: ImageAttachment }

/** What the projector hands to the host: a system value plus its model-visible projection. */
export interface ToolOutcome {
  readonly value: Json
  readonly content: readonly ContentPart[]
  readonly advisories: readonly Advisory[]
  readonly isError?: boolean
}
