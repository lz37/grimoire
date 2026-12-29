import { HarnessError } from '@deepseek-ai/dsh-llm'
import { isSigilError } from 'sigil'

import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type {
  ToolDefinition,
  ToolExecutionResult,
  ToolExecutionToken,
} from '@deepseek-ai/dsh-tools'
import type { SigilError } from 'sigil'

/**
 * A node-reported failure as dsh sees it.
 *
 * Everything the SDK failure carried survives: `message` and `code` verbatim,
 * the node's structured `data`, the SDK's own `name`, and the SDK error as
 * `cause` for a full diagnostic chain. Nothing here parses `data`; a consumer
 * that needs the discriminator narrows it, exactly as it did before the split.
 */
export class SigilHarnessError extends HarnessError {
  /** The node's structured `data` body, when it sent one. */
  readonly data: unknown

  /**
   * @param error - the SDK failure being crossed into dsh.
   */
  constructor(error: SigilError) {
    super(error.message, error.code, { cause: error })
    this.name = 'SigilError'
    this.data = error.data
  }
}

export interface SigilFailureDetails {
  readonly code: string
  readonly message: string
  readonly data: unknown
}

/** Encode one captured failure as a model-facing content block. */
export type SigilFailureContentEncoder = (details: SigilFailureDetails) => ContentBlock | undefined

/** Keep one oversized diagnostic from consuming a model turn by itself. */
export const SIGIL_FAILURE_DETAILS_MAX_CHARS = 16 * 1024

/** Default, loss-bounded JSON projection of a node failure's structured body. */
export const encodeSigilFailureContent: SigilFailureContentEncoder = (details) => {
  try {
    const encoded = JSON.stringify(details.data, null, 2)
    if (encoded === undefined) return undefined
    const truncated = encoded.length > SIGIL_FAILURE_DETAILS_MAX_CHARS
    const text = truncated ? encoded.slice(0, SIGIL_FAILURE_DETAILS_MAX_CHARS) : encoded
    return {
      type: 'text',
      text: `Sigil error details (${details.code})${truncated ? ', truncated' : ''}:\n${text}${truncated ? '\n…' : ''}`,
    }
  } catch {
    // Error presentation must not replace the original failure with a new one.
    return undefined
  }
}

/**
 * Adapt SDK failures and project their structured details into dsh tool content.
 *
 * The one place a wire failure becomes a dsh failure.
 *
 * The link SDK is host-neutral: it must run without dsh, so its `SigilError` is
 * an ordinary `Error` carrying the frozen wire code and the node's structured
 * `data` body. dsh, in turn, routes a failed tool call by `HarnessError.code`.
 * This class is that crossing: it retags an SDK failure as a `HarnessError`
 * subtype while keeping the message, the wire code, the `data` body, the `name`
 * the SDK gave it, and the SDK error itself as `cause`, and it rethrows every
 * other value untouched — `fail()` already raises a `HarnessError`, and a native
 * `FsError` is one too.
 *
 * Adaptation happens at registration, not inside each tool. A definition made by
 * `create*Tool` therefore keeps throwing the SDK error its unit tests assert on,
 * and each registration path wraps once: the global `res` tool before
 * `ctx.tools.register`, and every Agent definition as the installer takes them.
 *
 * One boundary is shared by every registration in a plugin instance. Captures are
 * keyed by dsh's per-call token, consumed once by `finalizeContent`, and can also
 * be cleared from `tools/result` so skipped finalizers never retain their data.
 */
export class SigilToolErrorBoundary {
  readonly #originals = new WeakMap<ToolDefinition, ToolDefinition>()
  readonly original = (tool: ToolDefinition): ToolDefinition | undefined =>
    this.#originals.get(tool)
  readonly #pending = new Map<ToolExecutionToken, SigilFailureDetails>()
  readonly #encode: SigilFailureContentEncoder

  constructor(encoder: SigilFailureContentEncoder = encodeSigilFailureContent) {
    this.#encode = encoder
  }

  /** Release any capture left by a skipped or replaced finalization path. */
  readonly clear = (token: ToolExecutionToken): void => {
    this.#pending.delete(token)
  }

  /** Drop every capture when the owning plugin is unloaded. */
  readonly clearAll = (): void => {
    this.#pending.clear()
  }

  /** Wrap one definition with SDK error adaptation and failure content projection. */
  readonly adapt = (definition: ToolDefinition): ToolDefinition => {
    const wrapped: ToolDefinition = {
      ...definition,
      execute: async (args, exec) => {
        try {
          return await definition.execute(args, exec)
        } catch (error) {
          if (!isSigilError(error)) throw error
          const adapted = new SigilHarnessError(error)
          if (adapted.data !== undefined) {
            this.#pending.set(exec.token, {
              code: adapted.code,
              message: adapted.message,
              data: adapted.data,
            })
          }
          throw adapted
        }
      },
      finalizeContent: (exec, result: ToolExecutionResult) => {
        let details = this.#pending.get(exec.token)
        this.#pending.delete(exec.token)
        try {
          const projected = definition.finalizeContent?.(exec, result)
          if (
            !result.isError ||
            details === undefined ||
            result.error.info?.code !== details.code ||
            result.error.message !== details.message
          ) {
            return projected
          }
          const block = this.#encode(details)
          return block === undefined ? projected : [...(projected ?? result.content), block]
        } catch {
          // The default dsh content remains a truthful failure if projection fails.
          return undefined
        } finally {
          details = undefined
        }
      },
    }
    this.#originals.set(wrapped, definition)
    return wrapped
  }
}
