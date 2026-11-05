/**
 * One stored image, as a value the core and the host both speak.
 *
 * The bytes never cross this type. An image that was read on a node has been
 * handed to the deployment's attachment store exactly once, and what remains is
 * the store's own reference: an identity the model-facing content block names,
 * the media type and size the store confirmed, and the intrinsic dimensions it
 * measured. A reader that gets this far has nothing left to decode, and a host
 * with no store never produces one — it refuses the read instead.
 *
 * `width` and `height` are optional because they are the store's measurement,
 * not this side's: a deployment whose store reports no dimensions still yields a
 * usable image block, and the model-facing envelope simply omits the size line
 * rather than inventing one.
 */
export type ImageAttachment = {
  /** The store's identity for the saved bytes. */
  readonly attachmentId: string
  /** Media type the store accepted and normalized the bytes as. */
  readonly mediaType: string
  /** Stored byte count. */
  readonly bytes: number
  /** Stored width in pixels, when the store measured it. */
  readonly width?: number
  /** Stored height in pixels, when the store measured it. */
  readonly height?: number
  /** Display name the store kept for the attachment, when it kept one. */
  readonly name?: string
  /** Dimensions before a store-side downscale, when one happened. */
  readonly originalDimensions?: { readonly width: number; readonly height: number }
}
