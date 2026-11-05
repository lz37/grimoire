/**
 * How a stored image becomes a model-facing result.
 *
 * An image is two parts, in this order: a one-element envelope naming the file
 * and what the store holds, and the attachment itself. The envelope is text
 * because a host's content block cannot say where the picture came from, and the
 * attachment is a reference because the bytes were already saved once — the core
 * never sees them, so it cannot re-encode, resize, or re-upload them.
 *
 * The downscale advice is deliberately part of the text: a store may normalize a
 * large image down, and a model measuring coordinates on what it received has to
 * be told the factor that maps back onto the file. The factor is derived from
 * the dimensions the store reported, so a store that reports neither dimension
 * simply produces no advice.
 */
import type { Json } from '#arcanist/domain/errors'
import type { ImageAttachment } from '#arcanist/domain/image'
import type { StoredImage } from '#arcanist/ports/types'
import type { ToolOutcome } from '#arcanist/tools/outcome'

/**
 * The model-facing envelope of one image read.
 *
 * @param path - the node-resolved path the image was read from.
 * @param image - what the store saved.
 * @returns the envelope text; the image itself rides the adjacent attachment.
 */
export function imageText(path: string, image: ImageAttachment): string {
  const size =
    image.width === undefined || image.height === undefined
      ? `${image.bytes} bytes`
      : `${image.width}x${image.height} px, ${image.bytes} bytes`
  let scaled = ''
  if (
    image.originalDimensions !== undefined &&
    image.width !== undefined &&
    image.height !== undefined &&
    image.width > 0 &&
    image.height > 0
  ) {
    const x = (image.originalDimensions.width / image.width).toFixed(2)
    const y = (image.originalDimensions.height / image.height).toFixed(2)
    const advice =
      x === y
        ? `multiply coordinates by ${x}`
        : `multiply x coordinates by ${x} and y coordinates by ${y}`
    scaled = ` (downscaled from ${image.originalDimensions.width}x${image.originalDimensions.height} px; ${advice} to locate features in the original file)`
  }
  return `<path>${path}</path>
<type>image</type>
<content>
${image.mediaType} image, ${size}${scaled}
</content>`
}

/**
 * The outcome value of one image read.
 *
 * The reference is spread into the value as the fields it has, never as the
 * container that happened to carry them: a value is JSON, and an absent
 * dimension must be absent rather than `undefined`.
 *
 * @param stored - the path and the store's reference.
 * @returns the value the host validates and may replay.
 */
export function imageValue(stored: StoredImage): Json {
  const { image } = stored
  return {
    path: stored.path,
    image: {
      attachmentId: image.attachmentId,
      mediaType: image.mediaType,
      bytes: image.bytes,
      ...(image.width === undefined ? {} : { width: image.width }),
      ...(image.height === undefined ? {} : { height: image.height }),
      ...(image.name === undefined ? {} : { name: image.name }),
      ...(image.originalDimensions === undefined
        ? {}
        : {
            originalDimensions: {
              width: image.originalDimensions.width,
              height: image.originalDimensions.height,
            },
          }),
    },
  }
}

/**
 * One image read as a tool outcome: envelope text plus the attachment.
 * @param stored - the path and the store's reference.
 * @returns the outcome a host renders as text and an image block.
 */
export function imageOutcome(stored: StoredImage): ToolOutcome {
  return {
    value: imageValue(stored),
    content: [
      { type: 'text', text: imageText(stored.path, stored.image) },
      { type: 'attachment', attachment: stored.image },
    ],
  }
}
