import { basename, extname } from 'node:path'

import { isSigilError, METHOD_FS_IMAGE, SigilError } from 'sigil'

import { imageResult } from '#arcanist/sources/image/render'
import {
  assertDeploymentAccepts,
  effectiveImageLimit,
  IMAGE_EXTENSIONS,
  refuseCapability,
} from '#arcanist/sources/image/sniff'
import { saveFailure } from '#arcanist/sources/image/store'
import { ImageStream } from '#arcanist/sources/image/stream'

import type { FsImageParams, RequestEvent } from 'sigil'

import type { ImageAttachment } from '#arcanist/domain/image'
import type { Scope } from '#arcanist/domain/scope'
import type { ImagePort, ImageReadOptions, RpcPort, StoredImage } from '#arcanist/ports/types'
import type { ImageAttachmentStore } from '#arcanist/sources/image/store'

export { IMAGE_REASON_TYPE_NOT_ACCEPTED } from '#arcanist/sources/image/sniff'
export type { ImageAttachmentStore }

/** Relative deadline for one `fs.image`, matching the documented image budget. */
export const IMAGE_DEADLINE_MS = 60_000

/** `data.reason` for a deployment with no image attachment store mounted. */
export const IMAGE_REASON_ATTACHMENTS_UNAVAILABLE = 'attachments_unavailable'

/** What building the image port needs: the routed request face and the store. */
export interface ImagePortDeps {
  /** Per-call request face; routing stays in the RPC port. */
  readonly rpc: RpcPort
  /** The deployment's attachment store, when one is mounted. */
  readonly store?: ImageAttachmentStore
}

/**
 * Build the image port this deployment's `read` uses.
 *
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
 * A requested transform changes only what the stream carries. The node decodes
 * the source, applies the one rect or scale, and re-encodes PNG, so the answer's
 * media type is the output's and need not match the extension that declared the
 * source; without a transform the answer must still name the declared type. Both
 * cases are assembled and stored the same way, the source file's `version` stays
 * the observation token a later write is compared against, and this side never
 * decodes, resizes, or re-encodes anything itself.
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
 * asked for bytes. A transformed read is checked against the PNG the node will
 * produce rather than the extension it read, because that is what the store would
 * receive. A path with an unsupported extension, or an image above the
 * deployment's byte limit, stays `path_invalid`. A failure the node itself
 * reports is re-raised with its own code and structured `data` intact, so
 * `data.reason` and `data.detail` reach the caller. Nothing here can read this
 * machine's disk.
 *
 * @param deps - the registry, the live links, and the plugin context.
 * @param call - the running call, whose signal and Agent label the request carries.
 * @returns the port the filesystem source calls for `mode: "img"`.
 */
export function imagePort(deps: ImagePortDeps): ImagePort {
  return {
    async read(scope: Scope, path: string, options: ImageReadOptions = {}): Promise<StoredImage> {
      const extension = extname(path).toLowerCase()
      const declared = IMAGE_EXTENSIONS[extension]
      if (declared === undefined && extension !== '') {
        throw new SigilError(
          'path_invalid',
          `cannot read "${path}": the ${extension} extension does not declare a supported image format; image reads accept PNG/JPEG/WebP/GIF files, including extension-less files in those formats`,
        )
      }
      const store = deps.store
      if (store === undefined) {
        refuseCapability(
          IMAGE_REASON_ATTACHMENTS_UNAVAILABLE,
          `cannot read "${path}" as an image: no attachment service is mounted in this deployment`,
        )
      }
      const { transform } = options
      // The pre-flight policy check names the type the store will actually
      // receive: a raw read keeps the file's declared type, and a transform is
      // always answered as PNG because the node re-encodes it.
      const acceptedType = transform === undefined ? declared : 'image/png'
      if (acceptedType !== undefined) assertDeploymentAccepts(store, acceptedType, path)

      // The bytes an image may carry are bounded by the protocol ceiling and by
      // the deployment's own policy. The message limit decides whether the stored
      // attachment can travel, so a file above it is refused while it streams.
      const limit = effectiveImageLimit(store)
      const params: FsImageParams = {
        path,
        ...(transform === undefined ? {} : { transform }),
        ...(scope.workspace === undefined ? {} : { workspace: scope.workspace }),
      }
      const stream = new ImageStream(limit)
      let answer: unknown
      try {
        answer = await deps.rpc.request(scope.node, METHOD_FS_IMAGE, params, {
          deadlineMs: IMAGE_DEADLINE_MS,
          ...(options.signal === undefined ? {} : { signal: options.signal }),
          ...(options.agent === undefined ? {} : { agent: options.agent }),
          ...(options.binding === undefined ? {} : { binding: options.binding }),
          onEvent: (event) => {
            stream.accept(event as RequestEvent)
          },
        })
      } catch (error) {
        if (!isSigilError(error)) throw error
        throw new SigilError(error.code, `${scope.node}: ${error.message}`, {
          cause: error,
          data: error.data,
        })
      }
      const read = imageResult(answer, stream, declared, scope.node, limit, transform)
      if (declared === undefined) assertDeploymentAccepts(store, read.mediaType, read.path)

      const saved = await store
        .saveImage({ data: read.data, mediaType: read.mediaType, name: basename(read.path) })
        .catch((error: unknown) =>
          saveFailure(
            error,
            read.path,
            declared,
            extension,
            read.mediaType,
            transform !== undefined,
          ),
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
      return { path: read.path, image, version: read.version }
    },
  }
}
