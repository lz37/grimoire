/**
 * The core error type.
 *
 * Codes are stable and shared with the dsh adapter, which maps them onto the
 * harness error type. `data` is structured JSON only; nothing here parses text.
 */

/** Lossless JSON, as the wire and the tool results speak it. */
export type Json = null | boolean | number | string | Json[] | { readonly [key: string]: Json }

/** Stable failure codes the core can raise. */
export type CoreErrorCode =
  | 'node_required'
  | 'node_unknown'
  | 'node_offline'
  | 'ws_unknown'
  | 'ws_ambiguous'
  | 'target_required'
  | 'path_invalid'
  | 'edit_no_match'
  | 'edit_ambiguous'
  | 'cancelled'
  | 'timeout'
  | 'upstream_error'

/** One typed failure; the adapter maps `code` and `data` without reading text. */
export class CoreError extends Error {
  readonly code: CoreErrorCode
  readonly data?: Json

  constructor(code: CoreErrorCode, message: string, data?: Json) {
    super(message)
    this.name = 'CoreError'
    this.code = code
    this.data = data
  }
}
