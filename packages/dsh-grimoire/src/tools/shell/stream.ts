/**
 * Partial output collection for one `shell.run` call.
 *
 * A command that fails — a command timeout, a cancel, a node-side error — has
 * still produced output, and that output is the only evidence of how far it got.
 * The node sends it as `event` frames on the request's own id, so this module
 * keeps a bounded tail of each stream while the request is in flight:
 *
 * - `stdout` and `stderr` are kept separately, because they answer different
 *   questions and a merged buffer could not be split again;
 * - each stream keeps at most {@link SHELL_STREAM_TAIL_BYTES} of its own tail,
 *   so a chatty command cannot grow this process's memory without a bound;
 * - `seq` is checked rather than trusted. A gap means fragments never arrived, a
 *   duplicate or a regression cannot be placed in the stream at all, and both
 *   set `lost` instead of silently splicing text out of order;
 * - trimming the front of a stream also sets `lost`, because the beginning of
 *   the output is then gone.
 *
 * The tail is a failure-time fallback, not the answer: a successful call returns
 * the node's own frozen `shell.run` result, which already carries the final tails
 * and their `*_lost` flags. Rendering both would double-count the same bytes.
 */
import type { RequestEvent } from '#src/sigil/frame'

/** Largest tail kept per stream, in UTF-8 bytes. */
export const SHELL_STREAM_TAIL_BYTES = 1024 * 1024

/** The two streams a command produces, as `shell.run` names them. */
export type ShellStreamName = 'stdout' | 'stderr'

/** One bound of retained output, in the frozen result's own spelling. */
export interface ShellOutput {
  readonly stdout: string
  readonly stderr: string
  /** Set when any part of stdout was dropped: a gap, a duplicate, or the cap. */
  readonly stdout_lost: boolean
  /** Set when any part of stderr was dropped. */
  readonly stderr_lost: boolean
}

/**
 * The last `limit` bytes of one string, starting at a code point boundary.
 *
 * Cutting a UTF-8 buffer at an arbitrary byte offset can split a multi-byte
 * sequence, so leading continuation bytes are skipped: the retained text is
 * still valid UTF-8 and still a suffix of the input.
 *
 * @param text - the text to shorten.
 * @param limit - how many UTF-8 bytes to keep, from the end.
 * @returns the suffix, or the input unchanged when it already fits.
 */
function tailBytes(text: string, limit: number): string {
  const bytes = Buffer.from(text, 'utf8')
  if (bytes.length <= limit) return text
  let start = Math.max(bytes.length - limit, 0)
  while (start < bytes.length && (bytes[start] & 0xc0) === 0x80) start += 1
  return bytes.subarray(start).toString('utf8')
}

/** One stream's retained tail, its loss flag, and the next `seq` it expects. */
class StreamTail {
  readonly #limit: number
  /** Fragments still retained; everything before `#head` was already dropped. */
  readonly #chunks: string[] = []
  #head = 0
  #bytes = 0
  #lost = false
  #nextSeq = 0

  constructor(limit: number) {
    this.#limit = limit
  }

  /** Whether anything was dropped: a gap, a duplicate, or trimmed bytes. */
  get lost(): boolean {
    return this.#lost
  }

  /** The retained tail, in arrival order. */
  text(): string {
    return this.#chunks.slice(this.#head).join('')
  }

  /**
   * Append one fragment, or record that it could not be placed.
   * @param seq - the fragment's per-stream sequence number.
   * @param data - the decoded text the node sent.
   * @param lost - whether the node already reported dropped bytes for this stream.
   */
  append(seq: number, data: string, lost: boolean): void {
    if (lost) this.#lost = true
    if (seq !== this.#nextSeq) {
      // A gap is unrecoverable and a replayed fragment cannot be ordered, so
      // neither is spliced in: the stream is marked incomplete and continues
      // from the fragment that did arrive.
      this.#lost = true
      if (seq < this.#nextSeq) return
    }
    this.#nextSeq = seq + 1
    if (data.length === 0) return
    this.#chunks.push(data)
    this.#bytes += Buffer.byteLength(data, 'utf8')
    this.#trim()
  }

  /** Drop whole fragments, then a fragment's front, until the tail fits. */
  #trim(): void {
    while (this.#bytes > this.#limit && this.#head < this.#chunks.length) {
      const first = this.#chunks[this.#head]
      const firstBytes = Buffer.byteLength(first, 'utf8')
      const excess = this.#bytes - this.#limit
      if (firstBytes <= excess) {
        this.#head += 1
        this.#bytes -= firstBytes
        this.#lost = true
        continue
      }
      const kept = tailBytes(first, firstBytes - excess)
      this.#chunks[this.#head] = kept
      this.#bytes -= firstBytes - Buffer.byteLength(kept, 'utf8')
      this.#lost = true
    }
    this.#compact()
  }

  /** Reclaim the dropped prefix once it dominates the array. */
  #compact(): void {
    if (this.#head < 32 || this.#head * 2 < this.#chunks.length) return
    this.#chunks.splice(0, this.#head)
    this.#head = 0
  }
}

/** Both streams of one in-flight command. */
export class ShellStreamTails {
  readonly #stdout: StreamTail
  readonly #stderr: StreamTail

  /**
   * @param limit - largest tail kept per stream, in UTF-8 bytes.
   */
  constructor(limit: number = SHELL_STREAM_TAIL_BYTES) {
    this.#stdout = new StreamTail(limit)
    this.#stderr = new StreamTail(limit)
  }

  /**
   * Record one `event` frame.
   *
   * Streams this slice does not know are ignored rather than failed: the frozen
   * contract lets a node introduce one, and an unknown stream carries no text
   * this call would render.
   *
   * @param event - the fragment, as the link delivered it.
   */
  accept(event: RequestEvent): void {
    if (event.stream === 'stdout') {
      this.#stdout.append(event.seq, event.data, event.lost === true)
      return
    }
    if (event.stream === 'stderr') {
      this.#stderr.append(event.seq, event.data, event.lost === true)
    }
  }

  /** The retained tails and their loss flags, as a frozen-shaped value. */
  output(): ShellOutput {
    return {
      stdout: this.#stdout.text(),
      stderr: this.#stderr.text(),
      stdout_lost: this.#stdout.lost,
      stderr_lost: this.#stderr.lost,
    }
  }
}
