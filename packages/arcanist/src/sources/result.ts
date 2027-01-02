import { isSigilError, METHOD_RESULT_READ } from 'sigil'

import { textProduced } from '#arcanist/render/text'
import { providerMiss, resultUnavailable } from '#arcanist/runtime/result-index'
import { readResultPage } from '#arcanist/selection/core'
import { resultReadContinuation } from '#arcanist/tools/history'
import { programOf } from '#arcanist/tools/produced'

import type { ResultReadResult } from 'sigil'

import type { HostResultPort, RpcPort } from '#arcanist/ports/types'
import type { ResultFacts, ResultIndex, SnapshotAccess } from '#arcanist/runtime/result-index'
import type { ResultPlace, ResultSource } from '#arcanist/sources/types'
import type { Execution } from '#arcanist/tools/outcome'

export type RegisterResult = (
  place: ResultPlace,
  id: string,
  facts: ResultFacts,
) => string | undefined

export function placeTarget(place: ResultPlace): string {
  if ('kind' in place) return 'global'
  return place.workspace === undefined ? `node:${place.node}` : `ws:${place.workspace}`
}

export { resultReadContinuation } from '#arcanist/tools/history'

/** Only emit a read address after durable registration. Keep execution and storage failure separate. */
export function storedReceipt(
  register: RegisterResult | undefined,
  place: ResultPlace,
  id: string,
  facts: ResultFacts,
  selector: readonly string[] = [facts.lines > 200 ? '-200' : `1-${Math.max(facts.lines, 1)}`],
): Pick<Execution, 'stored' | 'storageError'> {
  const path = register?.(place, id, facts)
  return path === undefined
    ? { storageError: 'result_unavailable' }
    : { stored: { target: 'result', path, selector } }
}

type BodyCompleteness = Pick<
  NonNullable<Execution['facts']>,
  'source_complete' | 'head_dropped' | 'partial_first_line' | 'incomplete_reason'
>

/** A registered body can be offered for reuse only if nothing was lost. */
export function completeStoredBody(facts: BodyCompleteness): boolean {
  return (
    facts.source_complete &&
    !facts.head_dropped &&
    !facts.partial_first_line &&
    facts.incomplete_reason === undefined
  )
}

/** The registered path and retention facts a host provides for a sealed program body. */
export interface ProgramResultPublication {
  readonly path: string
  readonly body: Pick<ResultFacts, 'bytes' | 'lines'> & BodyCompleteness
}

export function programOutputReceipt(
  bytes: number,
  publication: ProgramResultPublication | undefined,
): Execution {
  const target = 'code_mode'
  if (publication === undefined)
    return { target, storageError: 'result_unavailable', recovery: 'read_only' }
  const { path, body } = publication
  return {
    target,
    stored: { target: 'result', path, selector: [body.head_dropped ? '-200' : '1-200'] },
    facts: {
      bytes_seen: bytes,
      bytes_kept: body.bytes,
      total_lines: body.lines,
      source_complete: body.source_complete,
      head_dropped: body.head_dropped,
      partial_first_line: body.partial_first_line,
      ...(body.incomplete_reason === undefined
        ? {}
        : { incomplete_reason: body.incomplete_reason }),
    },
  }
}

export function storedHint(
  receipt: Pick<Execution, 'stored' | 'storageError'>,
  prefix = 'read with ',
): string {
  const stored = receipt.stored
  return stored === undefined
    ? 'execution accepted; result registration unavailable. Do not repeat the operation.'
    : `${prefix}${resultReadContinuation(stored.path, stored.selector)}`
}

// The host otherwise spills a second copy at 50,000 bytes and tells the model to
// open a host path. Reserve space for status, trusted read hints and advisories.
// This is only the preview: never clip an explicitly requested result page.
export const PREVIEW_BYTES = 46_000

function previewWidth(point: number, quoted: boolean): number {
  if (quoted) {
    if (point === 34 || point === 92) return 2
    // Overestimate control escapes rather than serializing another copy of a rejection.
    if (point < 32 || (point >= 0xd800 && point <= 0xdfff)) return 6
  }
  if (point < 128) return 1
  if (point < 2048) return 2
  return point < 65536 ? 3 : 4
}

export function storedPreview(
  text: string,
  receipt: Pick<Execution, 'stored' | 'storageError'>,
  kind: 'tail' | 'json-tail' | 'first-page' = 'tail',
  maxBytes = PREVIEW_BYTES,
): string {
  if (receipt.stored === undefined && receipt.storageError === undefined) return text
  const quoted = kind === 'json-tail'
  // Even JSON control escapes cost at most six bytes per UTF-16 unit.
  if (text.length * (quoted ? 6 : 3) <= maxBytes) return text
  if (!quoted && Buffer.byteLength(text) <= maxBytes) return text

  // Select on the unescaped body so the caller can still produce valid JSON.
  const first = kind === 'first-page'
  let start = first ? 0 : text.length
  let remaining = maxBytes
  while (remaining > 0 && (first ? start < text.length : start > 0)) {
    let index = first ? start : start - 1
    if (!first && index > 0 && text.codePointAt(index - 1)! >= 65536) index--
    const point = text.codePointAt(index)!
    const bytes = previewWidth(point, quoted)
    if (remaining < bytes) break
    remaining -= bytes
    start = first ? index + (point >= 65536 ? 2 : 1) : index
  }
  if (start === (first ? text.length : 0)) return text
  if (!first) return `[preview shortened]\n${text.slice(start)}`
  // The continuation still refers to the next complete page, not to the
  // preview boundary. The current one remains available without a selector.
  const line = text.lastIndexOf('\n', start)
  const recovery = receipt.stored
    ? '; to read this first page in full, omit selector on the same result'
    : ''
  return `${text.slice(0, line > 0 ? line : start)}\n[preview shortened${recovery}]`
}

function renderPage(page: ResultReadResult, path: string): string {
  const notes: string[] = []
  if (page.facts.head_dropped)
    notes.push(`the head was dropped; this result starts at line ${page.first_line}`)
  if (page.facts.partial_first_line) notes.push('the first line is only its tail')
  if (page.next_selector !== undefined)
    notes.push(`next: ${resultReadContinuation(path, page.next_selector)}`)
  if (page.facts.incomplete_reason !== undefined)
    notes.push(`incomplete (${page.facts.incomplete_reason})`)
  return notes.length === 0 ? page.text : `${page.text}\n${notes.join('\n')}`
}

/**
 * Listings are index-only and scoped to the Agent that owns the index. A read
 * addresses the stored physical place for that same owner and carries the
 * caller's selector; no current source-target permission is consulted.
 */
export function resultSource(
  rpc: RpcPort,
  agent: string,
  index: ResultIndex,
  host?: HostResultPort,
  maxBytes?: number,
): ResultSource {
  const produce = (result: Parameters<typeof textProduced>[0], text: string) => {
    const display = textProduced(result, text)
    return maxBytes === undefined ? display : { ...display, program: programOf(result, maxBytes) }
  }
  return {
    async list(selector, options) {
      const access: SnapshotAccess = {
        ...(options?.signal === undefined ? {} : { signal: options.signal }),
        ...(options?.checkSnapshot === undefined ? {} : { check: options.checkSnapshot }),
      }
      const result = readResultPage(await index.list(agent, access), selector)
      const { text, next_selector: next } = result.page
      return produce(
        result,
        next === undefined ? text : `${text}\nnext: ${resultReadContinuation('.', next)}`,
      )
    },
    async read(path, input) {
      const access: SnapshotAccess = {
        ...(input.signal === undefined ? {} : { signal: input.signal }),
        ...(input.checkSnapshot === undefined ? {} : { check: input.checkSnapshot }),
      }
      const { entry, place } = await index.resolve(agent, path, access)
      let page: ResultReadResult
      try {
        if ('kind' in place) {
          if (host === undefined) throw resultUnavailable()
          page = await host.read(agent, entry.localId, { selector: input.selector })
        } else {
          page = await rpc.request<ResultReadResult>(place.node, METHOD_RESULT_READ, {
            id: entry.localId,
            ...(place.workspace === undefined ? {} : { workspace: place.workspace }),
            ...(input.selector === undefined ? {} : { selector: input.selector }),
          })
        }
      } catch (error) {
        if (isSigilError(error) && error.code === 'precondition_failed') throw resultUnavailable()
        if (!providerMiss(error) || ('kind' in place && host === undefined)) throw error
        index.observe(agent, entry, undefined)
        throw resultUnavailable()
      }
      // Recheck a captured snapshot after the provider await: a revocation
      // during the read must not release bytes the Agent has lost access to.
      if (entry.snapshot !== undefined) {
        await index.resolve(agent, path, { ...access, refresh: false })
      }
      index.observe(agent, entry, {
        bytes: page.facts.bytes_kept,
        lines: page.facts.total_lines,
        closed: page.closed,
      })
      return produce(page, renderPage(page, path))
    },
  }
}
