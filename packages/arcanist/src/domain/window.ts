/**
 * One read window: the selector tokens, a byte budget, and the mode.
 *
 * A window is a *selection*, not a slice — the shared vfs-core owns the selector
 * grammar and rendering, so this interface carries tokens without interpreting a
 * line range. `mode: "img"` is only valid for fs files, whose selector may carry
 * one `img`, `img:rect=…`, or `img:scale=…` token instead of text ranges.
 */
export interface Window {
  /** Text ranges/`raw`, or one image token when `mode` is `img`. */
  readonly selector?: readonly string[]
  /** Byte budget for the page; absent asks the node for its default. */
  readonly maxBytes?: number
  readonly mode: 'text' | 'img'
}
