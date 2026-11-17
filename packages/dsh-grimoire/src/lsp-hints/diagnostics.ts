import { ADVICE_DEADLINE_MS, LspDiagnostics } from 'arcanist'
import { METHOD_LSP_DIAGNOSTICS, describeError } from 'sigil'

import type { Logger } from '@deepseek-ai/cordis'
import type {
  AdviceDocumentSync,
  AdviceInput,
  AdviceProvider,
  Advisory,
  Json,
  LspDiagnostic,
  LspDiagnosticLevel,
} from 'arcanist'

import type { RemoteLink } from '#dsh-grimoire/tools/link'

/** How many of one mutation's server receipts this advice will ask. */
export const LSP_DIAGNOSTICS_MAX_SERVERS = 8

/** How many delivered snapshots the dedupe remembers before the oldest leaves. */
export const LSP_DIAGNOSTICS_MAX_HISTORY = 256

/** A record view of a wire value, for the fields an advisory reads. */
function recordOf(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

/** One LSP position, as the server published it. */
function positionOf(
  value: unknown,
): { readonly line: number; readonly character: number } | undefined {
  const record = recordOf(value)
  if (record === undefined) return undefined
  const line = record['line']
  const character = record['character']
  if (typeof line !== 'number' || typeof character !== 'number') return undefined
  if (!Number.isSafeInteger(line) || !Number.isSafeInteger(character)) return undefined
  return { line, character }
}

/**
 * The four severity names this advice carries, from the server's number.
 *
 * An absent severity is an error — that is what the protocol tells a client to
 * assume when the field is missing — and a number outside the declared range is
 * not a severity at all, so the diagnostic is left out rather than relabelled.
 */
function levelOf(severity: unknown): LspDiagnosticLevel | undefined {
  if (severity === undefined || severity === 1) return 'error'
  if (severity === 2) return 'warning'
  if (severity === 3) return 'information'
  if (severity === 4) return 'hint'
  return undefined
}

/**
 * One published diagnostic, narrowed to the fields an advisory promises.
 *
 * A value this reading cannot trust is dropped rather than carried half-filled:
 * the advisory names a range, a severity, and a message, and inventing any of
 * them would put a position in front of the model that no server produced.
 */
function diagnosticOf(value: unknown): LspDiagnostic | undefined {
  const record = recordOf(value)
  if (record === undefined) return undefined
  const published = record['severity']
  const level = levelOf(published)
  const message = record['message']
  const start = positionOf(recordOf(record['range'])?.['start'])
  const end = positionOf(recordOf(record['range'])?.['end'])
  if (level === undefined || typeof message !== 'string') return undefined
  if (start === undefined || end === undefined) return undefined
  const code = record['code']
  const source = record['source']
  return {
    severity: typeof published === 'number' ? published : 1,
    level,
    // The LSP range is exactly these two ends, so the copy loses nothing the
    // server published and gains nothing this side invented.
    range: { start, end },
    message,
    ...(typeof code === 'string' || typeof code === 'number' ? { code } : {}),
    ...(typeof source === 'string' ? { source } : {}),
  }
}

/** The diagnostics one server's answer carries, or `undefined` for no usable answer. */
function answerOf(raw: unknown, server: string, version: number): readonly unknown[] | undefined {
  const record = recordOf(raw)
  if (record === undefined) return undefined
  // The result names the version every entry describes. A different one is a
  // server that already moved past this mutation, so its list belongs to another
  // write and must not ride this one's result.
  if (record['version'] !== version) return undefined
  const servers = record['servers']
  if (!Array.isArray(servers)) return undefined
  for (const entry of servers) {
    const answer = recordOf(entry)
    if (answer === undefined || answer['server'] !== server) continue
    // One failed server leaves the others intact, and for this one the only
    // honest advice is none: it was not running, refused the file, or failed.
    if (answer['error'] !== undefined) return undefined
    const diagnostics = answer['diagnostics']
    return Array.isArray(diagnostics) ? diagnostics : undefined
  }
  return undefined
}

/** The dedupe key of one snapshot: agent, node identity, document, and content. */
function snapshotKey(input: AdviceInput, receipt: AdviceDocumentSync, snapshot: Json): string {
  return [
    input.agentId,
    input.nodeId,
    input.path ?? '',
    receipt.server,
    String(receipt.version),
    JSON.stringify(snapshot),
  ].join('\u0000')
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
  readonly #link: (nodeId: string) => RemoteLink | undefined
  readonly #log: Logger
  /** Delivered snapshot keys, oldest first, capped at the history bound. */
  readonly #delivered = new Map<string, true>()

  constructor(options: {
    /** The connection one node identity is currently served by. */
    readonly link: (nodeId: string) => RemoteLink | undefined
    readonly log: Logger
  }) {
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
    const budget = input.deadlineMs ?? ADVICE_DEADLINE_MS
    const started = Date.now()
    const advisories: Advisory[] = []
    for (const receipt of receipts.slice(0, LSP_DIAGNOSTICS_MAX_SERVERS)) {
      if (input.signal.aborted) break
      // Each request is bounded by what is left of this collection's budget, so a
      // slow server cannot hold the result past it or spend the next one's time.
      const remaining = budget - (Date.now() - started)
      if (remaining <= 0) break
      const published = await this.#ask(link, input, workspacePath, receipt, remaining)
      if (published === undefined) continue
      const diagnostics: LspDiagnostic[] = []
      for (const item of published) {
        const diagnostic = diagnosticOf(item)
        if (diagnostic !== undefined) diagnostics.push(diagnostic)
      }
      // An empty list is not advice: saying "no problems" on every successful
      // mutation would be noise, and the file itself is the evidence.
      if (diagnostics.length === 0) continue
      const advisory = new LspDiagnostics({
        path,
        version: receipt.version,
        server: receipt.server,
        diagnostics,
      })
      // The dedupe keys on exactly the structured value the advisory carries, so
      // what the caller sees and what was suppressed can never disagree.
      const key = snapshotKey(input, receipt, advisory.fields())
      if (this.#delivered.has(key)) continue
      this.#remember(key)
      advisories.push(advisory)
    }
    return advisories
  }

  /** One accepted snapshot, evicting the oldest once the history is full. */
  #remember(key: string): void {
    this.#delivered.set(key, true)
    while (this.#delivered.size > LSP_DIAGNOSTICS_MAX_HISTORY) {
      const oldest = this.#delivered.keys().next()
      if (oldest.done === true) return
      this.#delivered.delete(oldest.value)
    }
  }

  /** One server's answer for the exact version, or `undefined` for any failure. */
  async #ask(
    link: RemoteLink,
    input: AdviceInput,
    workspacePath: string,
    receipt: AdviceDocumentSync,
    remaining: number,
  ): Promise<readonly unknown[] | undefined> {
    let raw: unknown
    try {
      raw = await link.request(
        METHOD_LSP_DIAGNOSTICS,
        {
          // Keep the exact workspace that produced the receipts. The relative
          // path is required beside it and cannot fall through to deepest-root
          // attribution when another workspace nests below this one.
          workspace: input.workspace,
          path: workspacePath,
          server: receipt.server,
          // The version is the mutation's own receipt: asking for a later one
          // would describe a document this write did not produce.
          version: receipt.version,
          // One server's wait inside the budget that is left; the node clamps it.
          wait_ms: remaining,
        },
        { deadlineMs: remaining, signal: input.signal, agent: input.agentId },
      )
    } catch (error) {
      // No server, no running server, a withdrawn call, a timeout and a wire
      // failure are one answer here: no diagnostic advisory.
      this.#log.debug(
        `arcanist: LSP diagnostics for ${receipt.server} unavailable: ${describeError(error)}`,
      )
      return undefined
    }
    return answerOf(raw, receipt.server, receipt.version)
  }

  /** Drop what one agent was told; its identity may be reused by a later agent. */
  forgetAgent(agentId: string): void {
    this.#forget((key) => key.startsWith(`${agentId}\u0000`))
  }

  /** Drop what one node identity was told; the replaced machine is not this one. */
  forgetNode(nodeId: string): void {
    this.#forget((key) => {
      const [agent, node] = key.split('\u0000')
      return agent !== undefined && node === nodeId
    })
  }

  #forget(matches: (key: string) => boolean): void {
    for (const key of this.#delivered.keys()) {
      if (matches(key)) this.#delivered.delete(key)
    }
  }
}
