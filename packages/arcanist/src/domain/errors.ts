/**
 * The core error type and the one failure vocabulary behind it.
 *
 * Codes are stable and shared with the dsh adapter, which maps them onto the
 * harness error type. `data` is structured JSON only; nothing here parses text.
 */
import type { ErrorCode } from 'sigil'

/** Lossless JSON, as the wire and the tool results speak it. */
export type Json = null | boolean | number | string | Json[] | { readonly [key: string]: Json }

/**
 * The names this surface decides itself, registered once.
 *
 * Every other failure name is a wire code, so this table is the whole local
 * vocabulary: a new condition adds a row here, and the derived union is what
 * every producer and the adapter compile against. No other module lists these
 * names, and no test keeps them in step — the compiler does.
 */
export const LOCAL_CODES = {
  node_required: {},
  ws_ambiguous: {},
  result_too_large: {},
} as const satisfies Record<string, unknown>

/** One registered local code. */
export type LocalCode = keyof typeof LOCAL_CODES

/** Every failure name a call can raise: the wire's own plus the ones above. */
export type FailureCode = ErrorCode | LocalCode

/** One typed failure; the adapter maps `code` and `data` without reading text. */
export class CoreError extends Error {
  readonly code: FailureCode
  readonly data?: Json

  constructor(code: FailureCode, message: string, data?: Json) {
    super(message)
    this.name = 'CoreError'
    this.code = code
    this.data = data
  }
}
