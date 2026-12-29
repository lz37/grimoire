import { CoreError } from '#arcanist/domain/errors'

/** Internal lifetime propagated to nested operations, never to a guest. */
export interface ExecutionWindow {
  readonly id?: string
  readonly background: boolean
  readonly remainingMs: number
  start(): void
  /** Atomically hold every foreground wait until this interaction closes. */
  interact(): () => void
}

export function interactionUnavailable(): CoreError {
  return new CoreError('interaction_unavailable', 'Interactions require a foreground Root call', {
    reason: 'interaction_unavailable',
  })
}

/** The hard deadline includes queue time. The handoff clock starts only at dispatch. */
export class Foreground implements ExecutionWindow {
  readonly id?: string
  readonly #deadline: number
  readonly #parent?: ExecutionWindow
  readonly #handoff: () => void
  #left: number
  #since = 0
  #holds = 0
  #started = false
  #background = false
  #closed = false
  #timer?: NodeJS.Timeout

  constructor(options: {
    readonly id?: string
    readonly waitMs: number
    readonly timeoutMs: number
    readonly parent?: ExecutionWindow
    readonly handoff: () => void
  }) {
    this.id = options.id
    this.#deadline = performance.now() + options.timeoutMs
    this.#parent = options.parent
    this.#left = options.waitMs
    this.#handoff = options.handoff
  }

  get background(): boolean {
    return this.#background || this.#parent?.background === true
  }

  get remainingMs(): number {
    return Math.min(this.#deadline - performance.now(), this.#parent?.remainingMs ?? Infinity)
  }

  start(): void {
    if (this.#started || this.#closed) return
    this.#started = true
    this.#resume()
  }

  #resume(): void {
    if (this.#closed || this.#background || this.#holds > 0 || !this.#started) return
    if (this.remainingMs <= 0 || this.#left >= this.remainingMs) return
    if (this.#left <= 0) {
      this.#background = true
      this.#handoff()
      return
    }
    this.#since = performance.now()
    this.#timer = setTimeout(() => {
      this.#pause()
      this.#resume()
    }, Math.ceil(this.#left))
  }

  #pause(): void {
    if (this.#timer === undefined) return
    clearTimeout(this.#timer)
    this.#timer = undefined
    this.#left -= performance.now() - this.#since
  }

  interact(): () => void {
    if (this.#closed || this.background || this.remainingMs <= 0) throw interactionUnavailable()
    const release = this.#parent?.interact()
    this.#pause()
    this.#holds++
    let open = true
    return () => {
      if (!open) return
      open = false
      release?.()
      this.#holds--
      this.#resume()
    }
  }

  close(): void {
    this.#closed = true
    this.#pause()
  }
}
