import { describeError } from 'sigil'

import { ADVICE_DEADLINE_MS } from '#arcanist/runtime/advice'
import { requestPinnedDiagnostics } from '#arcanist/sources/lsp-diagnostics'
import { LspDiagnostics } from '#arcanist/tools/advisory'

import type { AdviceDocumentSync, AdviceInput, AdviceProvider } from '#arcanist/runtime/advice'
import type { LspDiagnosticsLink, PinnedDiagnosticsAnswer } from '#arcanist/sources/lsp-diagnostics'
import type { Advisory, LspDiagnostic } from '#arcanist/tools/advisory'

/** How many of one mutation's server receipts this advice will ask. */
export const LSP_DIAGNOSTICS_MAX_SERVERS = 8

/** How many delivered snapshots the dedupe remembers before the oldest leaves. */
export const LSP_DIAGNOSTICS_MAX_HISTORY = 256

/** Marks a collection stopped by its own budget or the call's cancellation. */
const STOPPED = Symbol('lsp-diagnostics-stopped')

/** One delivered snapshot: its dedupe key and the identities it was filed under. */
interface DeliveredSnapshot {
  readonly key: string
  readonly agentId: string
  readonly nodeId: string
}

/** Minimal logging surface for advice failures; hosts supply their logger. */
export interface LspDiagnosticsLog {
  debug(message: string): void
  warn(message: string): void
}

/** What one host supplies to collect and remember mutation diagnostics. */
export interface LspDiagnosticsAdviceOptions {
  /** The connection one node identity is currently served by. */
  readonly link: (nodeId: string) => LspDiagnosticsLink | undefined
  readonly log: LspDiagnosticsLog
}

/** The dedupe key of one snapshot: agent, node identity, document, server, version and content. */
function snapshotKey(
  input: AdviceInput,
  receipt: AdviceDocumentSync,
  document: string,
  diagnostics: readonly LspDiagnostic[],
): string {
  return JSON.stringify([
    input.agentId,
    input.nodeId,
    document,
    receipt.server,
    receipt.version,
    diagnostics,
  ])
}

/**
 * LSP diagnostics for the version a mutation queued.
 *
 * A `write` or `edit` that resolved to a workspace already told us, in its own
 * answer, which language servers received the new document and at which
 * version. This advice asks exactly those servers about exactly that version and
 * turns a non-empty answer into one `lsp-diagnostics` advisory per server, with
 * the errors, warnings, information and hints alike. It never re-reads the file,
 * never asks for a newer version, and never turns a successful mutation into a
 * failed one: every failure of this advice is silence.
 *
 * The dedupe is per agent, node identity, document, server and version, keyed by
 * the snapshot itself, so an unchanged answer to a second trigger says nothing
 * and a changed one does. The history is bounded — the oldest snapshot leaves
 * once the cap is reached — because a long session must not accumulate one entry
 * per mutation forever.
 *
 * `delete` never reaches this provider: a removed document has no version to
 * diagnose, and the contract declares no diagnostic advisory for it.
 */
export class LspDiagnosticsAdvice implements AdviceProvider {
  readonly #link: (nodeId: string) => LspDiagnosticsLink | undefined
  readonly #log: LspDiagnosticsLog
  /** Delivered snapshots, oldest first, capped at the history bound. */
  readonly #delivered = new Map<string, DeliveredSnapshot>()

  constructor(options: LspDiagnosticsAdviceOptions) {
    this.#link = options.link
    this.#log = options.log
  }

  async collect(input: AdviceInput): Promise<readonly Advisory[]> {
    try {
      return await this.#collect(input)
    } catch (error) {
      // The mutation already succeeded; nothing this provider can see may change
      // that result or interrupt its exit.
      this.#log.warn(`arcanist: LSP diagnostics advice failed: ${describeError(error)}`)
      return []
    }
  }

  async #collect(input: AdviceInput): Promise<readonly Advisory[]> {
    const receipts = input.lsp
    // Only a mutation carries receipts, and a mutation outside a workspace
    // carries none at all: both cases have nothing to diagnose.
    if (input.trigger !== 'mutation' || receipts === undefined || receipts.length === 0) return []
    const path = input.path
    const workspacePath = input.workspacePath
    // Without the mutation's own bound spelling, an absolute path would be
    // re-attributed to the deepest nested workspace. Silence is safer than
    // asking a different workspace's server about this version.
    if (path === undefined || workspacePath === undefined) return []
    const link = this.#link(input.nodeId)
    if (link === undefined) return []
    if (input.signal.aborted) return []
    const budget = input.deadlineMs ?? ADVICE_DEADLINE_MS
    const started = Date.now()
    const advisories: Advisory[] = []
    // The collection owns its deadline so a later server exhausting the budget
    // returns what already succeeded before the caller's backstop timer fires.
    // Created before the first await, this timer is registered before any caller
    // that starts its own backstop after collecting this promise.
    const stop = Promise.withResolvers<typeof STOPPED>()
    const deadline = setTimeout(() => stop.resolve(STOPPED), Math.max(0, budget))
    const onAbort = (): void => stop.resolve(STOPPED)
    input.signal.addEventListener('abort', onAbort, { once: true })
    try {
      for (const receipt of receipts.slice(0, LSP_DIAGNOSTICS_MAX_SERVERS)) {
        if (input.signal.aborted) break
        // Each request is bounded by what is left of this collection's budget, so a
        // slow server cannot hold the result past it or spend the next one's time.
        const remaining = budget - (Date.now() - started)
        if (remaining <= 0) break
        // oxlint-disable-next-line no-await-in-loop -- The next server gets only the budget left after this request.
        const published = await Promise.race([
          this.#ask(link, input, workspacePath, receipt, remaining),
          stop.promise,
        ])
        if (published === STOPPED) break
        if (published === undefined || published.diagnostics.length === 0) continue
        const key = snapshotKey(input, receipt, published.path, published.diagnostics)
        if (this.#delivered.has(key)) continue
        this.#remember({ key, agentId: input.agentId, nodeId: input.nodeId })
        advisories.push(
          new LspDiagnostics({
            path,
            version: receipt.version,
            server: receipt.server,
            diagnostics: published.diagnostics,
          }),
        )
      }
      return advisories
    } finally {
      clearTimeout(deadline)
      input.signal.removeEventListener('abort', onAbort)
    }
  }

  /** One accepted snapshot, evicting the oldest once the history is full. */
  #remember(snapshot: DeliveredSnapshot): void {
    this.#delivered.set(snapshot.key, snapshot)
    while (this.#delivered.size > LSP_DIAGNOSTICS_MAX_HISTORY) {
      const oldest = this.#delivered.keys().next()
      if (oldest.done === true) return
      this.#delivered.delete(oldest.value)
    }
  }

  /** One server's answer for the exact version, or `undefined` for any failure. */
  async #ask(
    link: LspDiagnosticsLink,
    input: AdviceInput,
    workspacePath: string,
    receipt: AdviceDocumentSync,
    remaining: number,
  ): Promise<PinnedDiagnosticsAnswer | undefined> {
    try {
      return await requestPinnedDiagnostics(link, {
        workspace: input.workspace,
        path: workspacePath,
        server: receipt.server,
        version: receipt.version,
        waitMs: remaining,
        deadlineMs: remaining,
        signal: input.signal,
        agentId: input.agentId,
      })
    } catch (error) {
      // No server, no running server, a withdrawn call, a timeout and a wire
      // failure are one answer here: no diagnostic advisory.
      this.#log.debug(
        `arcanist: LSP diagnostics for ${receipt.server} unavailable: ${describeError(error)}`,
      )
      return undefined
    }
  }

  /** Drop what one agent was told; its identity may be reused by a later agent. */
  forgetAgent(agentId: string): void {
    this.#forget((snapshot) => snapshot.agentId === agentId)
  }

  /** Drop what one node identity was told; the replaced machine is not this one. */
  forgetNode(nodeId: string): void {
    this.#forget((snapshot) => snapshot.nodeId === nodeId)
  }

  #forget(matches: (snapshot: DeliveredSnapshot) => boolean): void {
    for (const [key, snapshot] of this.#delivered) {
      if (matches(snapshot)) this.#delivered.delete(key)
    }
  }
}
