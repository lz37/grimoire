/**
 * The model-facing `read_image`, redirected to a node.
 *
 * The tool keeps dsh's native argument (`file_path`) and native value
 * (`path`, `image` with attachment metadata), so a prompt that says "look at
 * this screenshot" keeps working. What changes is where the bytes come from:
 * the node opens the path inside its own filesystem world, enforces its own
 * path policy, and streams the file back as ordered base64 slices on the
 * request's own id. Those bytes are handed to the deployment's attachment store
 * exactly once — this side never decodes, resizes, or writes an image itself.
 *
 * Image identity is decided in three places, in this order, and none of them is
 * guessed here:
 *
 * - a supported extension declares a media type before any I/O, and an
 *   unsupported extension is refused without asking the node;
 * - an extension-less path is identified by the node from its file signature;
 * - the attachment store's own decode stays authoritative, so a file whose
 *   declaration and content disagree fails instead of being stored under a
 *   false MIME type.
 *
 * The stream is validated rather than trusted. Every fragment must be canonical
 * padded base64 on the `image` stream, sequence numbers must run 0..chunks-1
 * without a gap or a repeat, no fragment may be marked lost, the announced
 * `chunks` must be exactly `ceil(bytes / IMAGE_CHUNK_BYTES)`, every non-final
 * fragment must be exactly `IMAGE_CHUNK_BYTES`, and the last must carry the
 * remainder. The accumulated length must equal both the declared byte count and
 * the assembled buffer. Anything else is `bad_frame`: a half-assembled image
 * must never reach the attachment store, because a silent splice would show the
 * model a picture that is not the file, and a stream of micro-fragments would
 * escape the per-fragment memory bound the chunk size exists to give.
 *
 * The image is bounded before it is read and again before it is saved: the
 * effective limit is `min(MAX_IMAGE_BYTES, maxImageBytes, maxMessageImageBytes)`,
 * so a file this deployment could never attach into one message is refused while
 * it streams instead of after it has been buffered and handed to the store.
 *
 * Capability refusals happen before the RPC whenever this side can decide them:
 * no mounted attachment store, a deployment whose image policy rejects the
 * media type, or a model route that does not declare image input. Each is a
 * `path_denied` carrying a stable `data.reason` (`attachments_unavailable`,
 * `image_type_not_accepted`, `image_input_unsupported`) and a message naming the
 * repair: this deployment will not read that path as an image, so the node is
 * not asked for bytes. A path with an unsupported extension, or an image above
 * the deployment's byte limit, stays `path_invalid`. A failure the node itself
 * reports is re-raised with its own code and structured `data` intact, so
 * `data.reason` and `data.detail` reach the caller. Nothing here can read this
 * machine's disk.
 */
import { basename, extname } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { FsVersion } from '@deepseek-ai/dsh-fs'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import { defineTool, type ToolDefinition, type ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import { SigilError, fail, isSigilError } from '#src/errors'
import { parseFsPath } from '#src/tools/fs/path'
import { remoteTarget, resolveRemoteNode, type RemoteFsDeps } from '#src/tools/remote'
import type { RequestEvent } from '#src/sigil/frame'
import {
  DETAIL_IMAGE_TOO_LARGE,
  IMAGE_CHUNK_BYTES,
  MAX_IMAGE_BYTES,
  METHOD_FS_IMAGE,
  type FsImageParams,
  type ImageMediaType,
} from '#src/protocol.gen'

/** Model-visible tool name; it replaces the native `read_image` in every scope. */
export const READ_IMAGE_TOOL_NAME = 'read_image'

/** Relative deadline for one `fs.image`, matching the documented image budget. */
export const IMAGE_DEADLINE_MS = 60_000

/** `data.reason` for a deployment with no image attachment store mounted. */
export const IMAGE_REASON_ATTACHMENTS_UNAVAILABLE = 'attachments_unavailable'

/** `data.reason` for a media type this deployment's image policy will not store. */
export const IMAGE_REASON_TYPE_NOT_ACCEPTED = 'image_type_not_accepted'

/** `data.reason` for a model route that cannot inspect images. */
export const IMAGE_REASON_INPUT_UNSUPPORTED = 'image_input_unsupported'

/**
 * Refuse an image read this deployment cannot complete.
 *
 * The file may be perfectly valid and present; what is missing is a mounted
 * store, a policy that accepts the media type, or a route that can inspect
 * images. Either way this deployment will not read that path as an image, which
 * is a denial rather than an upstream fault, so it is `path_denied` with a
 * stable `data.reason` the host can branch on without parsing prose.
 *
 * @param reason - stable `data.reason` discriminator.
 * @param message - model-facing detail naming the repair.
 * @throws SigilError coded `path_denied` with the reason attached.
 */
function refuseCapability(reason: string, message: string): never {
  throw new SigilError('path_denied', message, { data: { reason } })
}

/**
 * `data.reason` of a `path_invalid` failure the target's own path policy raised.
 *
 * weaved's path-level reason rather than a protocol constant: the frozen table
 * has no code for "this file cannot be read as an image", so the size refusal
 * reuses the same discriminator and the `image_too_large` detail the node uses
 * (see §10 of the design). It is wire vocabulary compared literally, not a
 * second protocol definition.
 */
const REASON_ILLEGAL_ON_TARGET = 'illegal_on_target'

/** Extensions `read_image` accepts, exactly as the native tool declares them. */
const IMAGE_EXTENSIONS: Readonly<Record<string, ImageMediaType>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
}

/** Standard padded base64, the only encoding one image fragment may use. */
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/u

/**
 * One image attachment reference, as this tool reads it from the store.
 *
 * Declared structurally instead of importing `@deepseek-ai/dsh-attachment`:
 * the attachment store is an optional deployment service, and this package
 * must keep working (with a clear refusal) when a deployment does not compose
 * it. The shape is the subset the tool actually touches.
 */
export interface SavedImage {
  readonly attachmentId: string
  readonly mediaType: ImageMediaType
  readonly bytes: number
  readonly width: number
  readonly height: number
  readonly name?: string
  readonly originalDimensions?: { readonly width: number; readonly height: number }
}

/**
 * The deployment's image policy and durable store, as far as this tool needs it.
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
  }): Promise<SavedImage>
}

/** The model-metadata lookup one route gate needs. */
export interface ImageRouteResolver {
  resolveModelInfo(
    provider: string,
    model: string,
    signal?: AbortSignal,
  ): Promise<{ readonly inputModalities?: readonly string[] }>
}

/**
 * Read one optional service from the host registry.
 *
 * The lookup is deliberately untyped at the registry edge and narrowed by the
 * interfaces above: `attachments` and `llm` are deployment services, not
 * dependencies of this package, and a composition without them must reach the
 * refusal below rather than fail to load.
 *
 * @param ctx - the plugin context that owns the registry.
 * @param name - service name.
 * @returns the service, or undefined when this deployment does not mount it.
 */
function serviceOf<T>(ctx: Context, name: string): T | undefined {
  const lookup = ctx as unknown as { get(service: string): unknown }
  return lookup.get(name) as T | undefined
}

/**
 * The media type a path extension declares, if any.
 * @param filePath - the raw `file_path` argument.
 * @returns the declared media type, or undefined for an unsupported or absent extension.
 */
function declaredMediaType(filePath: string): ImageMediaType | undefined {
  return IMAGE_EXTENSIONS[extname(filePath).toLowerCase()]
}

/** The structured outcome declared by the `read_image` output schema. */
export interface ImageReadValue {
  readonly path: string
  readonly image: {
    readonly attachmentId: string
    readonly mediaType: ImageMediaType
    readonly bytes: number
    readonly width: number
    readonly height: number
    readonly name?: string
    readonly originalDimensions?: { readonly width: number; readonly height: number }
  }
}

/**
 * Enforce the strict image-capability gate for the calling route.
 *
 * An image tool is useful only when the exact route that will carry the result
 * can inspect images, so an unknown route or a text-only model refuses before
 * the node is asked for bytes. This mirrors the native gate; it is not a
 * capability guess.
 *
 * @param ctx - context used to resolve the optional `llm` service.
 * @param exec - the calling execution, which names the route.
 * @param requestedPath - the raw path rendered in refusal messages.
 * @throws HarnessError `path_denied` with `data.reason` `image_input_unsupported`.
 */
async function assertImageCapableRoute(
  ctx: Context,
  exec: ToolRunContext,
  requestedPath: string,
): Promise<void> {
  const routed = exec.agent?.session.requestHeader()?.config
  const provider = routed?.provider ?? exec.agent?.options.provider
  const model = routed?.model ?? exec.agent?.options.model
  const llm = serviceOf<ImageRouteResolver>(ctx, 'llm')
  if (provider === undefined || model === undefined || llm === undefined) {
    refuseCapability(
      IMAGE_REASON_INPUT_UNSUPPORTED,
      `cannot read "${requestedPath}" as an image: the current model route could not be resolved; compose a model route and an image-capable model, then retry`,
    )
  }
  let info: { readonly inputModalities?: readonly string[] }
  try {
    info = await llm.resolveModelInfo(provider, model, exec.signal)
  } catch {
    refuseCapability(
      IMAGE_REASON_INPUT_UNSUPPORTED,
      `cannot read "${requestedPath}" as an image: model route ${provider}/${model} could not be resolved; check the deployment's model metadata and retry`,
    )
  }
  if (info.inputModalities === undefined || !info.inputModalities.includes('image')) {
    refuseCapability(
      IMAGE_REASON_INPUT_UNSUPPORTED,
      `cannot read "${requestedPath}" as an image: model "${model}" does not declare image input; switch to an image-capable model to read images`,
    )
  }
}

/**
 * Refuse a media type the deployment's image policy does not accept.
 * @param store - the mounted attachment store.
 * @param mediaType - the declared or detected media type.
 * @param displayPath - the path rendered in the failure.
 */
function assertDeploymentAccepts(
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
function effectiveImageLimit(store: ImageAttachmentStore): number {
  const { maxImageBytes, maxMessageImageBytes } = store.imageLimits
  let limit = MAX_IMAGE_BYTES
  for (const candidate of [maxImageBytes, maxMessageImageBytes]) {
    if (Number.isSafeInteger(candidate) && candidate >= 0) limit = Math.min(limit, candidate)
  }
  return limit
}

/**
 * Decode one image fragment, or refuse it.
 *
 * Padding, alphabet, and canonicality are all checked: a fragment that decodes
 * but does not re-encode to the same text is not the encoding the contract
 * names (URL-safe, unpadded, or line-wrapped base64 all fail here), and splicing
 * it would corrupt the image without saying so.
 *
 * @param text - one `event.data` payload.
 * @returns the decoded bytes, or undefined when the payload is not canonical base64.
 */
function decodeFragment(text: string): Uint8Array | undefined {
  if (text.length === 0 || text.length % 4 !== 0 || !BASE64.test(text)) return undefined
  const bytes = Buffer.from(text, 'base64')
  if (bytes.toString('base64') !== text) return undefined
  return new Uint8Array(bytes)
}

/**
 * Ordered image assembly for one `fs.image` call.
 *
 * The accumulator keeps every fragment as bytes (never as a joined base64
 * string, which would double the peak memory), checks the sequence contract as
 * frames arrive, and refuses once and for all at the first violation. A refused
 * stream keeps its reason instead of throwing from the event callback: the
 * request still has to reach its terminal frame, and the reason is what the
 * caller fails with.
 *
 * Two different stops are kept apart. A violated frame contract is a
 * `bad_frame` reason. A file above the deployment's effective byte limit is not
 * a wire fault at all — the node streamed exactly what it was told to — so it
 * stops accumulation with the limit that was crossed, and the caller refuses
 * with the node-resolved path once the response names it.
 */
class ImageStream {
  readonly #parts: Uint8Array[] = []
  readonly #limit: number
  #nextSeq = 0
  #bytes = 0
  #failure: string | undefined
  #oversize: number | undefined

  /**
   * @param limit - the effective image byte limit for this deployment, already
   *   clamped to the protocol maximum.
   */
  constructor(limit: number) {
    this.#limit = limit
  }

  /**
   * Accept one event frame.
   * @param event - the event that arrived on this request's id.
   */
  accept(event: RequestEvent): void {
    if (this.#failure !== undefined || this.#oversize !== undefined) return
    if (event.stream !== 'image') {
      this.#failure = `an event on the unexpected stream ${event.stream}`
      return
    }
    if (event.lost === true) {
      this.#failure = 'a lost image fragment'
      return
    }
    if (event.seq !== this.#nextSeq) {
      this.#failure = `image fragment ${event.seq} where ${this.#nextSeq} was expected`
      return
    }
    const bytes = decodeFragment(event.data)
    if (bytes === undefined) {
      this.#failure = `image fragment ${event.seq} that is not padded standard base64`
      return
    }
    if (bytes.length > IMAGE_CHUNK_BYTES) {
      this.#failure = `image fragment ${event.seq} larger than ${IMAGE_CHUNK_BYTES} bytes`
      return
    }
    // The protocol ceiling is a wire contract the node broke; the deployment
    // limit is a policy this file simply does not fit. Check the contract first,
    // so a node that overruns the protocol is never reported as a policy refusal.
    if (this.#bytes + bytes.length > MAX_IMAGE_BYTES) {
      this.#failure = `more than ${MAX_IMAGE_BYTES} image bytes`
      return
    }
    if (this.#bytes + bytes.length > this.#limit) {
      this.#oversize = this.#limit
      return
    }
    this.#parts.push(bytes)
    this.#bytes += bytes.length
    this.#nextSeq += 1
  }

  /** Fragments received, in order. */
  get count(): number {
    return this.#parts.length
  }

  /** Total decoded bytes received. */
  get bytes(): number {
    return this.#bytes
  }

  /** The size of every fragment received, in arrival order. */
  get lengths(): readonly number[] {
    return this.#parts.map((part) => part.length)
  }

  /** The violation that stopped assembly, when there was one. */
  get failure(): string | undefined {
    return this.#failure
  }

  /** The effective byte limit the file exceeded, when it did. */
  get oversize(): number | undefined {
    return this.#oversize
  }

  /** The assembled bytes, or the reason they are not usable. */
  assemble(): Uint8Array | undefined {
    if (this.#failure !== undefined || this.#oversize !== undefined) return undefined
    const data = new Uint8Array(this.#bytes)
    let offset = 0
    for (const part of this.#parts) {
      data.set(part, offset)
      offset += part.length
    }
    return data
  }
}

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
 * so a micro-fragmented stream cannot smuggle an unbounded number of frames
 * past the per-fragment bound. A disagreement between the two announced numbers
 * is a bad answer (`upstream_error`); disagreement between an announcement and
 * what arrived is a bad stream (`bad_frame`).
 *
 * @param raw - the node's `response.result`.
 * @param stream - what arrived on the request's id.
 * @param declared - the media type the path extension declared, when any.
 * @param node - node name, for the failure message.
 * @param limit - the effective image byte limit for this deployment.
 * @returns the display path, media type, and assembled bytes.
 * @throws HarnessError `bad_frame`, `upstream_error`, or `path_invalid` when they
 *   disagree or when the file is above the deployment's limit.
 */
function imageResult(
  raw: unknown,
  stream: ImageStream,
  declared: ImageMediaType | undefined,
  node: string,
  limit: number,
): {
  readonly path: string
  readonly mediaType: ImageMediaType
  readonly version: string
  readonly data: Uint8Array
} {
  if (stream.failure !== undefined) {
    fail('bad_frame', `node ${node} sent ${stream.failure}`)
  }
  const record =
    typeof raw === 'object' && raw !== null && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : undefined
  if (record === undefined)
    fail('upstream_error', `node ${node} answered fs.image with a non-object`)
  const { path, media_type: mediaType, bytes, chunks, version } = record
  if (typeof path !== 'string' || path.length === 0) {
    fail('upstream_error', `node ${node} answered fs.image without a path`)
  }
  const wireType = typeof mediaType === 'string' ? declaredMediaTypeForWire(mediaType) : undefined
  if (wireType === undefined) {
    fail('upstream_error', `node ${node} answered fs.image with an unsupported media type`)
  }
  if (declared !== undefined && wireType !== declared) {
    fail(
      'upstream_error',
      `node ${node} answered fs.image with ${wireType} for a path that declares ${declared}`,
    )
  }
  if (typeof bytes !== 'number' || !Number.isSafeInteger(bytes) || bytes < 0) {
    fail('upstream_error', `node ${node} answered fs.image without a byte count`)
  }
  if (typeof chunks !== 'number' || !Number.isSafeInteger(chunks) || chunks < 0) {
    fail('upstream_error', `node ${node} answered fs.image without a chunk count`)
  }
  if (typeof version !== 'string' || version.length === 0) {
    fail('upstream_error', `node ${node} answered fs.image without a version`)
  }
  // A node announcing more than the protocol ceiling broke the wire contract,
  // which outranks any policy this deployment applies on top of it.
  if (bytes > MAX_IMAGE_BYTES) {
    fail(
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
    fail(
      'upstream_error',
      `node ${node} announced ${chunks} image chunks for ${bytes} bytes, which ${IMAGE_CHUNK_BYTES}-byte chunks carry as ${announced}`,
    )
  }
  if (chunks !== stream.count) {
    fail('bad_frame', `node ${node} announced ${chunks} image chunks but sent ${stream.count}`)
  }
  if (bytes !== stream.bytes) {
    fail('bad_frame', `node ${node} announced ${bytes} image bytes but sent ${stream.bytes}`)
  }
  const lengths = stream.lengths
  for (let index = 0; index < lengths.length; index += 1) {
    const expected =
      index === lengths.length - 1 ? bytes - (chunks - 1) * IMAGE_CHUNK_BYTES : IMAGE_CHUNK_BYTES
    if (lengths[index] !== expected) {
      fail(
        'bad_frame',
        `node ${node} sent image fragment ${index} of ${lengths[index]} bytes where ${expected} was announced`,
      )
    }
  }
  const data = stream.assemble()
  if (data === undefined) fail('bad_frame', `node ${node} sent an unusable image stream`)
  return { path, mediaType: mediaType as ImageMediaType, version, data }
}

/**
 * Narrow one wire media type to the supported set.
 * @param value - the `media_type` a node sent.
 * @returns the media type, or undefined when it is not one of the four formats.
 */
function declaredMediaTypeForWire(value: string): ImageMediaType | undefined {
  return (['image/png', 'image/jpeg', 'image/webp', 'image/gif'] as const).find(
    (candidate) => candidate === value,
  )
}

/**
 * Format an image read as the model-facing envelope beside its image block,
 * byte-for-byte as the native tool writes it. A downscaled read names the
 * on-disk dimensions and the multiplier that maps coordinates measured on the
 * attached image back onto the original file.
 *
 * @param displayPath - the node-resolved path rendered in the `<path>` element.
 * @param image - the stored image metadata.
 * @returns the envelope text; the image itself rides the adjacent image block.
 */
export function formatImageReadOutput(displayPath: string, image: ImageReadValue['image']): string {
  let scaled = ''
  if (image.originalDimensions !== undefined) {
    const x = (image.originalDimensions.width / image.width).toFixed(2)
    const y = (image.originalDimensions.height / image.height).toFixed(2)
    const advice =
      x === y
        ? `multiply coordinates by ${x}`
        : `multiply x coordinates by ${x} and y coordinates by ${y}`
    scaled = ` (downscaled from ${image.originalDimensions.width}x${image.originalDimensions.height} px; ${advice} to locate features in the original file)`
  }
  return `<path>${displayPath}</path>
<type>image</type>
<content>
${image.mediaType} image, ${image.width}x${image.height} px, ${image.bytes} bytes${scaled}
</content>`
}

/** One image content block, as the model's content type declares it. */
type ImageContentBlock = Extract<ContentBlock, { type: 'image' }>

/**
 * Map one stored image onto the attachment reference an image block carries.
 * @param image - the validated image metadata.
 * @returns the reference, branded by the content type rather than by a package
 *   this module deliberately does not depend on.
 */
function imageRef(image: ImageReadValue['image']): ImageContentBlock['attachment'] {
  // The only difference from the content type's reference is the attachment id's
  // brand, which lives in a package this module does not depend on; the value is
  // the store's own structured result, checked field by field above.
  return image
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
 * @throws HarnessError with the mapped code.
 */
function saveFailure(
  error: unknown,
  displayPath: string,
  declared: ImageMediaType | undefined,
  extension: string,
  mediaType: ImageMediaType,
): never {
  const code =
    typeof error === 'object' && error !== null && 'code' in error
      ? String((error).code)
      : undefined
  const detail = error instanceof Error ? error.message : String(error)
  switch (code) {
    case 'IMAGE_DIMENSION_TOO_LARGE':
      fail(
        'path_invalid',
        `cannot read "${displayPath}": at least one image side exceeds the deployment's pixel-dimension limit; downscale the image and read the smaller copy`,
      )
    case 'IMAGE_TOO_MANY_PIXELS':
      fail(
        'path_invalid',
        `cannot read "${displayPath}": the image exceeds the deployment's decoded-pixel limit; downscale the image and read the smaller copy`,
      )
    case 'IMAGE_TOO_LARGE':
      fail(
        'path_invalid',
        `cannot read "${displayPath}": the image cannot be stored within the deployment's byte limits; downscale the image and read the smaller copy`,
      )
    case 'IMAGE_TYPE_MISMATCH':
      fail(
        'path_invalid',
        declared === undefined
          ? `cannot read "${displayPath}": the file signature claims ${mediaType}, but the bytes decode as a different image format; the file may be corrupt`
          : `cannot read "${displayPath}": the ${extension} extension declares ${mediaType}, but the bytes use a different image format; rename the file to match its actual format if it is PNG/JPEG/WebP/GIF, or convert it to one of those formats`,
      )
    case 'INVALID_IMAGE':
      fail(
        'path_invalid',
        `cannot read "${displayPath}": the bytes do not decode as a supported PNG/JPEG/WebP/GIF image; the file may be truncated or corrupt`,
      )
    case 'ATTACHMENT_WRITE_FAILED':
      if (/16-bit PNG/iu.test(detail)) {
        fail(
          'path_invalid',
          `cannot read "${displayPath}": the 16-bit PNG could not be converted to the normalized 8-bit sRGB form; convert it to an 8-bit PNG/JPEG/WebP and retry`,
        )
      }
      fail(
        'upstream_error',
        `cannot read "${displayPath}": the attachment store could not save the image: ${detail}`,
      )
    default:
      fail(
        'upstream_error',
        `cannot read "${displayPath}": the attachment store refused the image${code === undefined ? '' : ` (${code})`}: ${detail}`,
      )
  }
}

/**
 * Build the `read_image` tool definition.
 * @param deps - registry, live links, and the event owner for `fs/observed`.
 */
export function createReadImageTool(deps: RemoteFsDeps): ToolDefinition {
  return defineTool({
    name: READ_IMAGE_TOOL_NAME,
    description:
      'Read a PNG/JPEG/WebP/GIF file on a remote node and return the image itself. file_path must be res://fs/<node>/abs/<absolute-path> or res://fs/<node>/ws/<workspace>/<relative-path>. The path extension must name a supported format; a path without an extension is identified from its bytes. The deployment stores the image and may downscale it; do not install image libraries or create thumbnails to inspect an image.',
    parameters: {
      file_path: {
        type: 'string',
        required: true,
        description:
          'res://fs/<node>/abs/<absolute-path> or res://fs/<node>/ws/<workspace>/<relative-path> naming a PNG, JPEG, WebP, or GIF file. On Windows an absolute path keeps its drive letter (abs/C:/work/x).',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          path: {
            type: 'string',
            required: true,
            description: 'Path the node resolved and read.',
          },
          image: {
            type: 'object',
            additionalProperties: false,
            required: true,
            properties: {
              attachmentId: { type: 'string', required: true },
              mediaType: {
                type: 'string',
                required: true,
                enum: ['image/png', 'image/jpeg', 'image/webp', 'image/gif'],
              },
              bytes: { type: 'integer', required: true },
              width: { type: 'integer', required: true },
              height: { type: 'integer', required: true },
              name: { type: 'string' },
              originalDimensions: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  width: { type: 'integer', required: true },
                  height: { type: 'integer', required: true },
                },
              },
            },
          },
        },
      },
      render: (_args, value) => [
        { type: 'text', text: formatImageReadOutput(value.path, value.image) },
        { type: 'image', attachment: imageRef(value.image) },
      ],
      presentationMeta: (_args, value): JsonValue => ({ path: value.path }),
    },
    isConcurrencySafe: () => true,
    async execute(args, exec): Promise<ImageReadValue> {
      if (args.file_path.trim().length === 0) {
        fail('bad_frame', 'file_path must be a non-empty path')
      }
      const extension = extname(args.file_path).toLowerCase()
      const declared = declaredMediaType(args.file_path)
      if (declared === undefined && extension !== '') {
        fail(
          'path_invalid',
          `cannot read "${args.file_path}": the ${extension} extension does not declare a supported image format; read_image accepts PNG/JPEG/WebP/GIF files, including extension-less files in those formats`,
        )
      }
      const parsed = parseFsPath(args.file_path)
      if (!parsed.ok) fail('path_invalid', `file_path ${parsed.detail}`)
      const node = resolveRemoteNode(deps, parsed.target.node)
      const store = serviceOf<ImageAttachmentStore>(deps.ctx, 'attachments')
      if (store === undefined) {
        refuseCapability(
          IMAGE_REASON_ATTACHMENTS_UNAVAILABLE,
          `cannot read "${args.file_path}" as an image: no attachment service is mounted in this deployment`,
        )
      }
      if (declared !== undefined) assertDeploymentAccepts(store, declared, args.file_path)
      await assertImageCapableRoute(deps.ctx, exec, args.file_path)

      // The bytes an image may carry are bounded by the protocol ceiling and by the
      // deployment's own policy, and the message limit is the one that decides
      // whether the stored attachment can travel at all: a file above it would be
      // refused after a full transfer and a full decode, so it is refused while it
      // streams instead.
      const limit = effectiveImageLimit(store)
      const params: FsImageParams = {
        path: parsed.target.path,
        ...(parsed.target.workspace === undefined ? {} : { workspace: parsed.target.workspace }),
      }
      const stream = new ImageStream(limit)
      let answer: unknown
      try {
        answer = await node.link.request(METHOD_FS_IMAGE, params, {
          deadlineMs: IMAGE_DEADLINE_MS,
          signal: exec.signal,
          onEvent: (event) => {
            stream.accept(event)
          },
          ...(exec.agent === undefined ? {} : { agent: String(exec.agent.id) }),
        })
      } catch (error) {
        // The node's own code, structured body, and cause survive the re-raise: the
        // discriminator in `data.reason`/`data.detail` is what tells the model which
        // repair applies, and collapsing it into a bare message would lose it.
        if (isSigilError(error)) {
          throw new SigilError(error.code, `${node.name}: ${error.message}`, {
            cause: error,
            ...(error.data === undefined ? {} : { data: error.data }),
          })
        }
        throw error
      }
      const read = imageResult(answer, stream, declared, node.name, limit)
      if (declared === undefined) assertDeploymentAccepts(store, read.mediaType, read.path)

      const saved = await store
        .saveImage({ data: read.data, mediaType: read.mediaType, name: basename(read.path) })
        .catch((error: unknown) =>
          saveFailure(error, read.path, declared, extension, read.mediaType),
        )
      // Only a stored image is an authoritative observation of the file: a
      // refusal above stored nothing and observed nothing.
      deps.ctx.emit(
        'fs/observed',
        remoteTarget(node, parsed.target),
        { kind: 'present', version: FsVersion(read.version) },
        exec,
      )
      return {
        path: read.path,
        image: {
          attachmentId: saved.attachmentId,
          mediaType: saved.mediaType,
          bytes: saved.bytes,
          width: saved.width,
          height: saved.height,
          ...(saved.name === undefined ? {} : { name: saved.name }),
          ...(saved.originalDimensions === undefined
            ? {}
            : { originalDimensions: { ...saved.originalDimensions } }),
        },
      }
    },
    presentCall(args) {
      // The same pending card the native image read builds: a read of one path.
      return {
        card: 'generic',
        title: `Read image ${args.file_path}`,
        kind: 'read',
        locations: [{ path: args.file_path }],
      }
    },
  })
}
