/** One read window. `mode: "img"` is only valid for fs files. */
export interface Window {
  readonly offset: number
  readonly limit: number
  readonly mode: 'text' | 'img'
}

/** The default window for a read that did not ask for one. */
export function defaultWindow(): Window {
  return { offset: 1, limit: 200, mode: 'text' }
}
