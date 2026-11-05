/**
 * The `read ... :img` branch as this deployment can actually complete it.
 *
 * An image is not a text window with a different renderer: the node opens the
 * path in its own filesystem world, enforces its own path policy, and streams
 * the file back as ordered base64 slices on the request's own id. Those bytes
 * are handed to the deployment's attachment store exactly once — this side never
 * decodes, resizes, or writes an image itself — and what comes back is the
 * store's reference, which the model-facing content block names.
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
 * padded base64, sequence numbers must run 0..chunks-1 without a gap or a
 * repeat, no fragment may be marked lost, the announced `chunks` must be exactly
 * `ceil(bytes / IMAGE_CHUNK_BYTES)`, every non-final fragment must be exactly
 * `IMAGE_CHUNK_BYTES`, and the last must carry the remainder. The accumulated
 * length must equal both the declared byte count and the assembled buffer.
 * Anything else is `bad_frame`: a half-assembled image must never reach the
 * attachment store, because a silent splice would show the model a picture that
 * is not the file, and a stream of micro-fragments would escape the
 * per-fragment memory bound the chunk size exists to give.
 *
 * The image is bounded before it is read and again before it is saved: the
 * effective limit is `min(MAX_IMAGE_BYTES, maxImageBytes, maxMessageImageBytes)`,
 * so a file this deployment could never attach into one message is refused while
 * it streams instead of after it has been buffered and handed to the store.
 *
 * Capability refusals happen before the RPC whenever this side can decide them:
 * no mounted attachment store, or a deployment whose image policy rejects the
 * media type. Each is a `path_invalid` carrying a stable `data.reason`
 * (`attachments_unavailable`, `image_type_not_accepted`) and a message naming the
 * repair: this deployment will not read that path as an image, so the node is not
 * asked for bytes. A path with an unsupported extension, or an image above the
 * deployment's byte limit, stays `path_invalid`. A failure the node itself
 * reports is re-raised with its own code and structured `data` intact, so
 * `data.reason` and `data.detail` reach the caller. Nothing here can read this
 * machine's disk.
 */
import { basename, extname } from 'node:path'
import type { CallContext, ImageAttachment, ImagePort, Scope, StoredImage } from 'arcanist'
import {
  DETAIL_IMAGE_TOO_LARGE,
  IMAGE_CHUNK_BYTES,
  MAX_IMAGE_BYTES,
  METHOD_FS_IMAGE,
  SigilError,
  isSigilError,
  type FsImageParams,
  type ImageMediaType,
  type LinkRequestOptions,
  type NodeRegistry,
  type RequestEvent,
} from 'sigil'
import { fail } from '#src/errors'

/** Relative deadline for one `fs.image`, matching the documented image budget. */
export const IMAGE_DEADLINE_MS = 60_000

/** `data.reason` for a deployment with no image attachment store mounted. */
export const IMAGE_REASON_ATTACHMENTS_UNAVAILABLE = 'attachments_unavailable'

/** `data.reason` for a media type this deployment's image policy will not store. */
export const IMAGE_REASON_TYPE_NOT_ACCEPTED = 'image_type_not_accepted'

/**
 * `data.reason` of a `path_invalid` failure the target's own path policy raised.
 *
 * weaved's path-level reason rather than a protocol constant: the frozen table
 * has no code for "this file cannot be read as an image", so the size refusal
 * reuses the same discriminator and the `image_too_large` detail the node uses.
 * It is wire vocabulary compared literally, not a second protocol definition.
 */
const REASON_ILLEGAL_ON_TARGET = 'illegal_on_target'

/** Extensions an image read accepts, exactly as the native image contract declares them. */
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
 * The link face one streaming image request needs: one request, whose answer is
 * accompanied by `event` frames on the same id.
 *
 * A real `SigilLink` satisfies this structurally, and naming the narrow face
 * keeps this module independent of the socket's lifecycle: an image read needs
 * routing, a deadline, and an event sink, and nothing else the link owns.
 */
export interface ImageLink {
  request<Result = unknown>(
    method: string,
    params: unknown,
    options: LinkRequestOptions,
  ): Promise<Result>
}

/** What building the image port needs: routing, the live links, and the context. */
export interface ImagePortDeps {
  /** Registry of admitted nodes, by name. */
  readonly registry: NodeRegistry
  /** The live link for one admitted identity, when one is attached. */
  readonly linkFor: (nodeId: string) => ImageLink | undefined
  /** The plugin context, read structurally for the optional attachment service. */
  readonly ctx: unknown
}

/**
 * Route one registry name to the link an image request goes to.
 *
 * The order is the one the model can act on: unknown name, then offline, then a
 * registry entry that outlived its socket. None of the three falls back to this
 * machine — a quiet local answer is the bug a remote tool must not have.
 *
 * @param deps - registry and live links.
 * @param node - the node alias the call resolved to.
 * @returns the name to label failures with and the link to send on.
 * @throws HarnessError `node_unknown` or `node_offline`.
 */
function route(deps: ImagePortDeps, node: string): { name: string; link: ImageLink } {
  const meta = deps.registry.findByName(node)
  if (meta === undefined) fail('node_unknown', `no node is registered as ${node}`)
  if (meta.status !== 'online') fail('node_offline', `node ${node} is offline`)
  const link = deps.linkFor(meta.node_id)
  if (link === undefined) fail('node_offline', `node ${node} has no live link`)
  return { name: node, link }
}

/**
 * Read one optional service from the host registry.
 *
 * The lookup is deliberately untyped at the registry edge and narrowed by the
 * interface above: `attachments` is a deployment service, not a dependency of
 * this package, and a composition without it must reach the refusal below
 * rather than fail to load.
 *
 * @param ctx - the plugin context that owns the registry.
 * @returns the service, or undefined when this deployment does not mount it.
 */
function attachmentStore(ctx: unknown): ImageAttachmentStore | undefined {
  if (typeof ctx !== 'object' || ctx === null) return undefined
  if (!('get' in ctx)) return undefined
  const { get } = ctx
  if (typeof get !== 'function') return undefined
  const lookup = get as (name: string) => unknown
  return lookup.call(ctx, 'attachments') as ImageAttachmentStore | undefined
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
function refuseCapability(reason: string, message: string): never {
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

  /** The assembled bytes, or undefined when assembly was stopped. */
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
 * @returns the display path, media type, and assembled bytes.
 * @throws SigilError `bad_frame`, `upstream_error`, or `path_invalid` when they
 *   disagree or when the file is above the deployment's limit.
 */
function imageResult(
  raw: unknown,
  stream: ImageStream,
  declared: ImageMediaType | undefined,
  node: string,
  limit: number,
): { readonly path: string; readonly mediaType: ImageMediaType; readonly data: Uint8Array } {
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
  if (declared !== undefined && wireType !== declared) {
    throw new SigilError(
      'upstream_error',
      `node ${node} answered fs.image with ${wireType} for a path that declares ${declared}`,
    )
  }
  if (typeof bytes !== 'number' || !Number.isSafeInteger(bytes) || bytes < 0) {
    throw new SigilError('upstream_error', `node ${node} answered fs.image without a byte count`)
  }
  if (typeof chunks !== 'number' || !Number.isSafeInteger(chunks) || chunks < 0) {
    throw new SigilError('upstream_error', `node ${node} answered fs.image without a chunk count`)
  }
  // The wire contract requires a version even though nothing on this surface
  // observes one; an answer that omits it is malformed, not merely unused.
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
  return { path, mediaType: wireType, data }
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
 * @throws SigilError with the mapped code.
 */
function saveFailure(
  error: unknown,
  displayPath: string,
  declared: ImageMediaType | undefined,
  extension: string,
  mediaType: ImageMediaType,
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

/**
 * Build the image port this deployment's `read` uses.
 *
 * @param deps - the registry, the live links, and the plugin context.
 * @param call - the running call, whose signal and Agent label the request carries.
 * @returns the port the filesystem source calls for `mode: "img"`.
 */
export function imagePort(deps: ImagePortDeps, call: CallContext): ImagePort {
  return {
    async read(scope: Scope, path: string, options): Promise<StoredImage> {
      const extension = extname(path).toLowerCase()
      const declared = IMAGE_EXTENSIONS[extension]
      if (declared === undefined && extension !== '') {
        throw new SigilError(
          'path_invalid',
          `cannot read "${path}": the ${extension} extension does not declare a supported image format; image reads accept PNG/JPEG/WebP/GIF files, including extension-less files in those formats`,
        )
      }
      const store = attachmentStore(deps.ctx)
      if (store === undefined) {
        refuseCapability(
          IMAGE_REASON_ATTACHMENTS_UNAVAILABLE,
          `cannot read "${path}" as an image: no attachment service is mounted in this deployment`,
        )
      }
      if (declared !== undefined) assertDeploymentAccepts(store, declared, path)

      // The bytes an image may carry are bounded by the protocol ceiling and by
      // the deployment's own policy. The message limit decides whether the stored
      // attachment can travel, so a file above it is refused while it streams.
      const limit = effectiveImageLimit(store)
      const node = route(deps, scope.node)
      const params: FsImageParams = {
        path,
        ...(scope.workspace === undefined ? {} : { workspace: scope.workspace }),
      }
      const stream = new ImageStream(limit)
      let answer: unknown
      try {
        answer = await node.link.request(METHOD_FS_IMAGE, params, {
          deadlineMs: IMAGE_DEADLINE_MS,
          signal: options?.signal ?? call.signal,
          onEvent: (event) => {
            stream.accept(event)
          },
          agent: call.agentId,
        })
      } catch (error) {
        // The node's own code, structured body, and cause survive the re-raise: the
        // discriminator in `data.reason`/`data.detail` is what tells the model which
        // repair applies, and collapsing it into a bare message would lose it.
        if (isSigilError(error)) {
          throw new SigilError(error.code, `${node.name}: ${error.message}`, {
            cause: error,
            data: error.data,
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
      const image: ImageAttachment = {
        attachmentId: saved.attachmentId,
        mediaType: saved.mediaType,
        bytes: saved.bytes,
        width: saved.width,
        height: saved.height,
        ...(saved.name === undefined ? {} : { name: saved.name }),
        ...(saved.originalDimensions === undefined
          ? {}
          : { originalDimensions: { ...saved.originalDimensions } }),
      }
      return { path: read.path, image }
    },
  }
}
