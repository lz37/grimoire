/**
 * One read window: the selector tokens, a byte budget, and the mode.
 *
 * A window is a *selection*, not a slice — the node owns the selector grammar and
 * the rendering, so nothing on this side computes a line range. `mode: "img"` is
 * only valid for fs files, which is the one read that is not a text window.
 */
export interface Window {
  /** Line ranges and the `raw` modifier, in the grammar `result` shares. */
  readonly selector?: readonly string[]
  /** Byte budget for the page; absent asks the node for its default. */
  readonly maxBytes?: number
  readonly mode: 'text' | 'img'
}

/** The default window: the node's first page, as a text read. */
export function defaultWindow(): Window {
  return { mode: 'text' }
}
