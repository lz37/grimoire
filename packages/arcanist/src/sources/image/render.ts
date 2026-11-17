import { DETAIL_IMAGE_TOO_LARGE, IMAGE_CHUNK_BYTES, MAX_IMAGE_BYTES, SigilError } from 'sigil'

import type { ImageMediaType } from 'sigil'

import type { ImageTransform } from '#arcanist/ports/types'
import type { ImageStream } from '#arcanist/sources/image/stream'

/**
 * `data.reason` of a `path_invalid` failure the target's own path policy raised.
 *
 * weaved's path-level reason rather than a protocol constant: the frozen table
 * has no code for "this file cannot be read as an image", so the size refusal
 * reuses the same discriminator and the `image_too_large` detail the node uses.
 * It is wire vocabulary compared literally, not a second protocol definition.
 */
const REASON_ILLEGAL_ON_TARGET = 'illegal_on_target'

/**
 * Refuse an image larger than the bytes this deployment can carry in one message.
 *
 * A size failure does not get a new code: it reuses the node's own `path_invalid`
 * with `data.reason` `illegal_on_target` and the `image_too_large` detail, so the
 * model sees one image-failure family whether weaved or this plugin decided it.
 *
 * @param displayPath - the node-resolved path rendered in the failure.
 * @param limit - the effective byte limit the file exceeded.
 * @throws SigilError coded `path_invalid` with `data.detail` `image_too_large`.
 */
function refuseTooLarge(displayPath: string, limit: number): never {
  throw new SigilError(
    'path_invalid',
    `cannot read "${displayPath}": the image is larger than this deployment's ${limit}-byte image limit; downscale the image and read the smaller copy`,
    { data: { reason: REASON_ILLEGAL_ON_TARGET, detail: DETAIL_IMAGE_TOO_LARGE } },
  )
}

/**
 * Validate one `fs.image` result and the bytes assembled for it.
 *
 * The result's own numbers are the node's promise about what it streamed, so
 * every one of them is compared against the stream instead of being forwarded:
 * a mismatch means the answer and the bytes describe different files. The
 * announced chunking is derived from the announced byte count and the protocol's
 * chunk size — one chunk per `IMAGE_CHUNK_BYTES` with only the last one shorter —
 * so a micro-fragmented stream cannot smuggle an unbounded number of frames past
 * the per-fragment bound. A disagreement between the two announced numbers is a
 * bad answer (`upstream_error`); disagreement between an announcement and what
 * arrived is a bad stream (`bad_frame`).
 *
 * @param raw - the node's `response.result`.
 * @param stream - what arrived on the request's id.
 * @param declared - the media type the path extension declared, when any.
 * @param node - node name, for the failure message.
 * @param limit - the effective image byte limit for this deployment.
 * @param transform - the crop or scale that was requested, when any.
 * @returns the display path, media type, and assembled bytes.
 * @throws SigilError `bad_frame`, `upstream_error`, or `path_invalid` when they
 *   disagree or when the file is above the deployment's limit.
 */
export function imageResult(
  raw: unknown,
  stream: ImageStream,
  declared: ImageMediaType | undefined,
  node: string,
  limit: number,
  transform: ImageTransform | undefined,
): {
  readonly path: string
  readonly mediaType: ImageMediaType
  readonly data: Uint8Array
  readonly version: string
} {
  if (stream.failure !== undefined) {
    throw new SigilError('bad_frame', `node ${node} sent ${stream.failure}`)
  }
  const record =
    typeof raw === 'object' && raw !== null && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : undefined
  if (record === undefined) {
    throw new SigilError('upstream_error', `node ${node} answered fs.image with a non-object`)
  }
  const { path, media_type: mediaType, bytes, chunks } = record
  if (typeof path !== 'string' || path.length === 0) {
    throw new SigilError('upstream_error', `node ${node} answered fs.image without a path`)
  }
  const wireType =
    typeof mediaType === 'string'
      ? (['image/png', 'image/jpeg', 'image/webp', 'image/gif'] as const).find(
          (candidate) => candidate === mediaType,
        )
      : undefined
  if (wireType === undefined) {
    throw new SigilError(
      'upstream_error',
      `node ${node} answered fs.image with an unsupported media type`,
    )
  }
  if (declared !== undefined && transform === undefined && wireType !== declared) {
    throw new SigilError(
      'upstream_error',
      `node ${node} answered fs.image with ${wireType} for a path that declares ${declared}`,
    )
  }
  // A transform is re-encoded as PNG whatever the source was, so its answer
  // names the output's type rather than the extension's. Anything else means the
  // node streamed something other than what the contract says it produced.
  if (transform !== undefined && wireType !== 'image/png') {
    throw new SigilError(
      'upstream_error',
      `node ${node} answered a transformed fs.image with ${wireType}; a transform is always image/png`,
    )
  }
  // A transformed answer may describe the pixels it streamed, and a raw one
  // never decoded the file. Either way the store measures the bytes it actually
  // saved, so these are optional metadata rather than the attachment's size:
  // only a present value has to be a plausible pixel count.
  const { width, height } = record
  for (const [name, value] of [
    ['width', width],
    ['height', height],
  ] as const) {
    if (value === undefined) continue
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
      throw new SigilError(
        'upstream_error',
        `node ${node} answered fs.image with an invalid ${name}`,
      )
    }
  }
  if (typeof bytes !== 'number' || !Number.isSafeInteger(bytes) || bytes < 0) {
    throw new SigilError('upstream_error', `node ${node} answered fs.image without a byte count`)
  }
  if (typeof chunks !== 'number' || !Number.isSafeInteger(chunks) || chunks < 0) {
    throw new SigilError('upstream_error', `node ${node} answered fs.image without a chunk count`)
  }
  // The source version authorizes a later write. A transformed image has new
  // attachment bytes but still observes the same source file, so keep the token.
  if (typeof record.version !== 'string' || record.version.length === 0) {
    throw new SigilError('upstream_error', `node ${node} answered fs.image without a version`)
  }
  // A node announcing more than the protocol ceiling broke the wire contract,
  // which outranks any policy this deployment applies on top of it.
  if (bytes > MAX_IMAGE_BYTES) {
    throw new SigilError(
      'upstream_error',
      `node ${node} answered fs.image with ${bytes} bytes, above the ${MAX_IMAGE_BYTES}-byte limit`,
    )
  }
  // The file outgrew what this deployment can attach while it was arriving, and
  // the stream stopped early: refuse by the node's own path, before any byte is
  // handed to the store, and before the truncated counts are compared.
  if (stream.oversize !== undefined) refuseTooLarge(path, stream.oversize)
  // A backstop for the stream check: the effective limit is min(maxImageBytes,
  // maxMessageImageBytes), and an image this deployment could never attach must
  // not be decoded, stored, or observed.
  if (bytes > limit) refuseTooLarge(path, limit)
  const announced = Math.ceil(bytes / IMAGE_CHUNK_BYTES)
  if (chunks !== announced) {
    throw new SigilError(
      'upstream_error',
      `node ${node} announced ${chunks} image chunks for ${bytes} bytes, which ${IMAGE_CHUNK_BYTES}-byte chunks carry as ${announced}`,
    )
  }
  if (chunks !== stream.count) {
    throw new SigilError(
      'bad_frame',
      `node ${node} announced ${chunks} image chunks but sent ${stream.count}`,
    )
  }
  if (bytes !== stream.bytes) {
    throw new SigilError(
      'bad_frame',
      `node ${node} announced ${bytes} image bytes but sent ${stream.bytes}`,
    )
  }
  const lengths = stream.lengths
  for (let index = 0; index < lengths.length; index += 1) {
    const expected =
      index === lengths.length - 1 ? bytes - (chunks - 1) * IMAGE_CHUNK_BYTES : IMAGE_CHUNK_BYTES
    if (lengths[index] !== expected) {
      throw new SigilError(
        'bad_frame',
        `node ${node} sent image fragment ${index} of ${lengths[index]} bytes where ${expected} was announced`,
      )
    }
  }
  const data = stream.assemble()
  if (data === undefined) {
    throw new SigilError('bad_frame', `node ${node} sent an unusable image stream`)
  }
  return { path, mediaType: wireType, data, version: record.version }
}
