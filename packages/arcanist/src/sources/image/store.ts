import { SigilError } from 'sigil'

import type { ImageMediaType } from 'sigil'

/**
 * The deployment's image policy and durable store, as far as this port needs it.
 *
 * `maxImageBytes` bounds one stored image and `maxMessageImageBytes` bounds all
 * images in one message, so the smaller of the two — never the store alone — is
 * what an image read can actually deliver.
 */
export interface ImageAttachmentStore {
  readonly imageLimits: {
    readonly maxImageBytes: number
    readonly maxMessageImageBytes: number
    readonly maxImageDimension: number
    readonly maxImagePixels: number
    readonly mediaTypes: readonly ImageMediaType[]
  }
  saveImage(input: {
    readonly data: Uint8Array
    readonly mediaType: ImageMediaType
    readonly name?: string
  }): Promise<{
    readonly attachmentId: string
    readonly mediaType: ImageMediaType
    readonly bytes: number
    readonly width: number
    readonly height: number
    readonly name?: string
    readonly originalDimensions?: { readonly width: number; readonly height: number }
  }>
}

/**
 * Map an attachment-store failure onto the failure the model reads.
 *
 * The store validates far more than this side can (dimensions, pixel count,
 * 16-bit PNG normalization, full decode), and its codes are the only reliable
 * way to name the repair. Validation failures are about the image, so they keep
 * the `path_invalid` family; a storage failure is `upstream_error`.
 *
 * @param error - whatever `saveImage` threw.
 * @param displayPath - the path rendered in the failure.
 * @param declared - the media type the extension declared, when any.
 * @param extension - the extension that declared it.
 * @param mediaType - the media type the node reported.
 * @param transformed - whether the node re-encoded the bytes as a transform.
 * @throws SigilError with the mapped code.
 */
export function saveFailure(
  error: unknown,
  displayPath: string,
  declared: ImageMediaType | undefined,
  extension: string,
  mediaType: ImageMediaType,
  transformed: boolean,
): never {
  const code =
    typeof error === 'object' && error !== null && 'code' in error ? String(error.code) : undefined
  const detail = error instanceof Error ? error.message : String(error)
  switch (code) {
    case 'IMAGE_DIMENSION_TOO_LARGE':
      throw new SigilError(
        'path_invalid',
        `cannot read "${displayPath}": at least one image side exceeds the deployment's pixel-dimension limit; downscale the image and read the smaller copy`,
      )
    case 'IMAGE_TOO_MANY_PIXELS':
      throw new SigilError(
        'path_invalid',
        `cannot read "${displayPath}": the image exceeds the deployment's decoded-pixel limit; downscale the image and read the smaller copy`,
      )
    case 'IMAGE_TOO_LARGE':
      throw new SigilError(
        'path_invalid',
        `cannot read "${displayPath}": the image cannot be stored within the deployment's byte limits; downscale the image and read the smaller copy`,
      )
    case 'IMAGE_TYPE_MISMATCH':
      // A transformed read is judged on the bytes the node produced, not on the
      // extension it read: the store saw what was streamed, so a disagreement
      // here is the node's encoder, not a misnamed file.
      if (transformed) {
        throw new SigilError(
          'upstream_error',
          `cannot read "${displayPath}": the node answered the transform as ${mediaType}, but the bytes decode as a different image format`,
        )
      }
      throw new SigilError(
        'path_invalid',
        declared === undefined
          ? `cannot read "${displayPath}": the file signature claims ${mediaType}, but the bytes decode as a different image format; the file may be corrupt`
          : `cannot read "${displayPath}": the ${extension} extension declares ${mediaType}, but the bytes use a different image format; rename the file to match its actual format if it is PNG/JPEG/WebP/GIF, or convert it to one of those formats`,
      )
    case 'INVALID_IMAGE':
      throw new SigilError(
        'path_invalid',
        `cannot read "${displayPath}": the bytes do not decode as a supported PNG/JPEG/WebP/GIF image; the file may be truncated or corrupt`,
      )
    case 'ATTACHMENT_WRITE_FAILED':
      if (/16-bit PNG/iu.test(detail)) {
        throw new SigilError(
          'path_invalid',
          `cannot read "${displayPath}": the 16-bit PNG could not be converted to the normalized 8-bit sRGB form; convert it to an 8-bit PNG/JPEG/WebP and retry`,
        )
      }
      throw new SigilError(
        'upstream_error',
        `cannot read "${displayPath}": the attachment store could not save the image: ${detail}`,
      )
    default:
      throw new SigilError(
        'upstream_error',
        `cannot read "${displayPath}": the attachment store refused the image${code === undefined ? '' : ` (${code})`}: ${detail}`,
      )
  }
}
