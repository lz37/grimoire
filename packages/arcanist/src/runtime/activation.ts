/** The wait-facing state for one activation started by this runtime. */
export interface ActivationEntry {
  readonly id: string
  readonly parentId: string
  readonly status: 'running' | 'completed' | 'failed'
  readonly stopReason?: string
  readonly text?: string
  readonly diagnostic?: string
  readonly delivered: boolean
}

export interface ActivationLedgerView {
  get(id: string): ActivationEntry | undefined
  onChange(listener: () => void): () => void
}

export interface ActivationReport<StopReason extends string = string> {
  readonly stopReason: StopReason
  readonly text?: string
  readonly diagnostic?: string
}

type RunningActivation = ActivationEntry & { readonly status: 'running' }
export type SettledActivation<StopReason extends string = string> = ActivationEntry &
  ActivationReport<StopReason> & { readonly status: 'completed' | 'failed' }

/** Live activations belong to a runtime, not to a persisted Session. */
export class ActivationLedger implements ActivationLedgerView {
  readonly #entries = new Map<string, ActivationEntry>()
  readonly #listeners = new Set<() => void>()
  #closed = false

  get closed(): boolean {
    return this.#closed
  }

  begin(id: string, parentId: string): RunningActivation {
    const started: RunningActivation = { id, parentId, status: 'running', delivered: false }
    this.#entries.set(id, started)
    this.#changed()
    return started
  }

  /** Record one terminal result, but never replace a later activation with the same id. */
  settle<StopReason extends string>(
    started: RunningActivation,
    report: ActivationReport<StopReason>,
  ): SettledActivation<StopReason> | undefined {
    if (this.#entries.get(started.id) !== started) return undefined
    const settled: SettledActivation<StopReason> = {
      ...started,
      ...report,
      status: report.stopReason === 'completed' ? 'completed' : 'failed',
    }
    this.#entries.set(settled.id, settled)
    this.#changed()
    return settled
  }

  /** Mark delivery without a second ledger wake. */
  markDelivered(settled: SettledActivation): void {
    if (this.#entries.get(settled.id) !== settled) return
    this.#entries.set(settled.id, { ...settled, delivered: true })
  }

  get(id: string): ActivationEntry | undefined {
    return this.#entries.get(id)
  }

  removeParent(parentId: string): void {
    let removed = false
    for (const [id, entry] of this.#entries) {
      if (entry.parentId === parentId) {
        this.#entries.delete(id)
        removed = true
      }
    }
    if (removed) this.#changed()
  }

  /** An unload retires this ledger, even if its live Agents outlast it. */
  close(): void {
    this.#closed = true
    if (this.#entries.size === 0) return
    this.#entries.clear()
    this.#changed()
  }

  onChange(listener: () => void): () => void {
    this.#listeners.add(listener)
    return () => this.#listeners.delete(listener)
  }

  #changed(): void {
    for (const listener of this.#listeners) {
      try {
        listener()
      } catch {
        // An observer cannot prevent other waiters from seeing the recorded transition.
      }
    }
  }
}
