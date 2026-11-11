import { MAX_IMAGE_BYTES, SigilError } from 'sigil'

import type { ImageMediaType } from 'sigil'

import type { ImageAttachmentStore } from '#arcanist/sources/image/store'

/** `data.reason` for a media type this deployment's image policy will not store. */
export const IMAGE_REASON_TYPE_NOT_ACCEPTED = 'image_type_not_accepted'

/** Extensions an image read accepts, exactly as the native image contract declares them. */
export const IMAGE_EXTENSIONS: Readonly<Record<string, ImageMediaType>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
}

/**
 * Refuse an image read this deployment cannot complete.
 *
 * The file may be perfectly valid and present; what is missing is a mounted
 * store or a policy that accepts the media type. Either way this deployment will
 * not read that path as an image, so it is a locally refused address:
 * `path_invalid` with a stable `data.reason` the host can branch on without
 * parsing prose.
 *
 * @param reason - stable `data.reason` discriminator.
 * @param message - model-facing detail naming the repair.
 * @throws SigilError coded `path_invalid` with the reason attached.
 */
export function refuseCapability(reason: string, message: string): never {
  throw new SigilError('path_invalid', message, { data: { reason } })
}

/**
 * Refuse a media type the deployment's image policy does not accept.
 *
 * Called from both sides of the read: the declared type before any byte moves,
 * and — for an extension-less path the node identified itself — the type the
 * node reported, before those bytes are saved.
 *
 * @param store - the mounted attachment store.
 * @param mediaType - the declared or detected media type.
 * @param displayPath - the path rendered in the failure.
 */
export function assertDeploymentAccepts(
  store: ImageAttachmentStore,
  mediaType: ImageMediaType,
  displayPath: string,
): void {
  if (!store.imageLimits.mediaTypes.includes(mediaType)) {
    refuseCapability(
      IMAGE_REASON_TYPE_NOT_ACCEPTED,
      `cannot read "${displayPath}": ${mediaType} images are not accepted by this deployment`,
    )
  }
}

/**
 * The effective byte ceiling for one image read.
 *
 * The protocol ceiling is absolute; a deployment can only tighten it, and the
 * tighter of its per-image and per-message limits is the one that decides
 * whether the stored attachment can actually travel. A value that is not a
 * non-negative integer cannot tighten anything and is ignored rather than read
 * as "unlimited": the store still enforces its own policy when it saves.
 *
 * @param store - the mounted attachment store.
 * @returns the effective limit in bytes.
 */
export function effectiveImageLimit(store: ImageAttachmentStore): number {
  const { maxImageBytes, maxMessageImageBytes } = store.imageLimits
  let limit = MAX_IMAGE_BYTES
  for (const candidate of [maxImageBytes, maxMessageImageBytes]) {
    if (Number.isSafeInteger(candidate) && candidate >= 0) limit = Math.min(limit, candidate)
  }
  return limit
}
