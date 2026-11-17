/**
 * The process-wide record of subagent activations this host started.
 *
 * Two facts live here and nowhere else: which activations are still owned by a
 * live parent, and what a settled child reported. The record is deliberately
 * in-memory: a runtime Agent is process-local, its parent is process-local, and
 * a wait can only observe children this process started.
 *
 * The ledger is the wait port's only view of subagents. Completion delivery is
 * performed by the subagent wrapper itself, exactly once; the ledger records
 * that it happened so a later wait can report the child as settled without ever
 * sending a second message.
 */
import type { SubagentActivation, SubagentResult } from '@deepseek-ai/dsh-subagent'

/** One child's terminal state, as the ledger retains it. */
export type ActivationStatus = 'running' | 'completed' | 'failed'

/** One ledger row: identity, owner, state, and the one delivery mark. */
export interface ActivationEntry {
  /** Durable child Session id. */
  readonly id: string
  /** Live parent Session id that started this child. */
  readonly parentId: string
  readonly status: ActivationStatus
  /** Provider stop reason once settled. */
  readonly stopReason?: string
  /** Closing assistant text, when the child produced any. */
  readonly text?: string
  /** Provider failure detail for a non-completed result. */
  readonly diagnostic?: string
  /** Whether the wrapper already delivered this child's one completion message. */
  readonly delivered: boolean
}

/** The readable ledger face the wait port consumes. */
export interface ActivationLedgerView {
  get(id: string): ActivationEntry | undefined
  onChange(listener: () => void): () => void
}

/** The text blocks a settled child's output carries, joined for its one message. */
export function settledText(result: SubagentResult): string {
  return result.output
    .flatMap((block) => (block.type === 'text' && block.text.length > 0 ? [block.text] : []))
    .join('\n\n')
}

/**
 * Record and notify. One class owns both so a status change and the wait wake-up
 * cannot be written in one place and forgotten in another.
 */
export class ActivationLedger implements ActivationLedgerView {
  readonly #entries = new Map<string, ActivationEntry>()
  readonly #listeners = new Set<() => void>()

  /** Record a child this host is about to start. */
  begin(id: string, parentId: string): void {
    this.#entries.set(id, { id, parentId, status: 'running', delivered: false })
    this.#changed()
  }

  /** Record the terminal result of one child, preserving its delivery mark. */
  settle(id: string, result: SubagentResult): ActivationEntry {
    const current = this.#entries.get(id)
    const text = settledText(result)
    const entry: ActivationEntry = {
      id,
      parentId: current?.parentId ?? '',
      status: result.stopReason === 'completed' ? 'completed' : 'failed',
      stopReason: result.stopReason,
      ...(text.length === 0 ? {} : { text }),
      ...(result.diagnostic === undefined ? {} : { diagnostic: result.diagnostic }),
      delivered: current?.delivered ?? false,
    }
    // A parent that was already forgotten must not be resurrected by a child
    // settling later: the id may now name a resumed Agent in a new conversation.
    if (current === undefined) return entry
    this.#entries.set(id, entry)
    this.#changed()
    return entry
  }

  /** Mark the one completion message as delivered; this never wakes a wait. */
  markDelivered(id: string): void {
    const current = this.#entries.get(id)
    if (current === undefined || current.delivered) return
    this.#entries.set(id, { ...current, delivered: true })
  }

  get(id: string): ActivationEntry | undefined {
    return this.#entries.get(id)
  }

  /** Forget one child. A failed start owns no row, so this is the rollback path. */
  remove(id: string): void {
    if (this.#entries.delete(id)) this.#changed()
  }

  /** Forget every child one disposed parent owns; delivery has nowhere to go. */
  removeParent(parentId: string): void {
    let removed = false
    for (const [id, entry] of this.#entries) {
      if (entry.parentId !== parentId) continue
      this.#entries.delete(id)
      removed = true
    }
    if (removed) this.#changed()
  }

  /** Drop every row; a plugin unload owns no live child state. */
  clear(): void {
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
        // A wait listener is a wake-up, not a decision: one that throws must not
        // stop the ledger from recording the state the next reader needs.
      }
    }
  }
}

/** One live activation plus the parent that authorized it. */
export interface OwnedActivation {
  readonly parentId: string
  readonly activation: SubagentActivation
}

/**
 * Activations this host keeps by child id.
 *
 * Keeping the activation is what lets this plugin address the exact execution it
 * started instead of a later same-id resume. It does not own teardown: dsh's
 * subagent manager disposes the child, and this table merely stops retaining the
 * handle once its parent is gone.
 */
export class ActivationTable {
  readonly #entries = new Map<string, OwnedActivation>()

  keep(childId: string, owned: OwnedActivation): void {
    this.#entries.set(childId, owned)
  }

  get(childId: string): OwnedActivation | undefined {
    return this.#entries.get(childId)
  }

  /** Stop retaining every child a disposed parent started. */
  forgetParent(parentId: string): void {
    for (const [id, owned] of this.#entries) {
      if (owned.parentId === parentId) this.#entries.delete(id)
    }
  }

  /** Drop every handle; a reload does not own the children it never started. */
  clear(): void {
    this.#entries.clear()
  }
}
