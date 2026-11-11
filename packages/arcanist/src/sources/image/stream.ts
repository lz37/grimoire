import { IMAGE_CHUNK_BYTES, MAX_IMAGE_BYTES } from 'sigil'

import type { RequestEvent } from 'sigil'

/** Standard padded base64, the only encoding one image fragment may use. */
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/u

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
export class ImageStream {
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
