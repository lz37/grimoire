import { isCompactCheckpointSource, ManualCompactionError } from '@deepseek-ai/dsh-compaction'

import { historyRef } from '#modify-memory/archive'
import { evidenceOf, isProtectedTool } from '#modify-memory/shake'

import type { ContentBlock, Message } from '@deepseek-ai/dsh-llm'
import type { Session, SessionEvent, SessionSeq } from '@deepseek-ai/dsh-session'
import type { TokenSurfaceNode } from '@deepseek-ai/dsh-token-meter'

import type { Policy } from '#modify-memory/policy'

export const SNAP_ID_PREFIX = 'snap-v1:'
const MAX_SOURCES = 512
const MAX_EXACT_CHARS = 65_536

export interface Row {
  readonly node: TokenSurfaceNode
  readonly event: SessionEvent
  readonly message: Message | null
}

function snapCheckpoint(event: SessionEvent): boolean {
  if (event.type !== 'user/message') return false
  const { source } = event.data
  return isCompactCheckpointSource(source) && source.compactionId.startsWith(SNAP_ID_PREFIX)
}

function resultOrigin(
  event: SessionEvent<'tool/result'>,
  events: readonly SessionEvent[],
): SessionEvent<'tool/result'> | undefined {
  // Shake replacements cite the original result; don't read an excerpt as its own source.
  if (event.surfaceOp === 'append') return event
  for (const seq of event.sourceEventSeqs ?? []) {
    const source = events[seq]
    if (
      source?.type === 'tool/result' &&
      source.surfaceOp === 'append' &&
      source.data.message.toolCallId === event.data.message.toolCallId
    )
      return source
  }
  return undefined
}

function canFoldTool(
  event: SessionEvent<'tool/result'>,
  name: string,
  events: readonly SessionEvent[],
  policy: Policy,
  method: SelectionMethod,
): boolean {
  if (isProtectedTool(name)) return false
  const origin = resultOrigin(event, events)
  if (origin === undefined) return false
  const evidence = evidenceOf(origin, name)
  return (
    !evidence.protect &&
    evidence.complete !== false &&
    !policy.classify?.(Object.freeze(evidence))?.protect &&
    (method === 'summary' || policy.archive || (!evidence.failed && !!evidence.receipt))
  )
}

type SelectionMethod = 'snap' | 'summary'

function foldable({ event, message }: Row, method: SelectionMethod): boolean {
  const summary = method === 'summary'
  switch (event.type) {
    case 'user/message':
      return (
        (summary ? isCompactCheckpointSource(event.data.source) : snapCheckpoint(event)) ||
        (event.surfaceOp === 'append' &&
          (summary ||
            event.data.content.every(
              (block) => block.type === 'text' || block.type === 'image' || block.type === 'file',
            )))
      )
    case 'assistant/message':
      return (
        message !== null &&
        event.data.interrupted !== true &&
        (summary ||
          message.content.every(
            (block) =>
              block.type === 'text' ||
              block.type === 'reasoning' ||
              block.type === 'tool-call' ||
              block.type === 'image' ||
              block.type === 'file',
          ))
      )
    case 'tool/result':
      return (
        message !== null &&
        (summary ||
          message.content.every(
            (block) => block.type === 'text' || block.type === 'image' || block.type === 'file',
          ))
      )
    default:
      return false
  }
}

interface SpanOptions {
  readonly manual: boolean
  readonly start?: SessionSeq
  readonly end?: SessionSeq
}

export function selectSpan(
  rows: readonly Row[],
  events: readonly SessionEvent[],
  policy: Policy,
  options: SpanOptions,
): readonly Row[] {
  return selectSettledSpan(rows, events, policy, options, 'snap')
}

/** Text summaries do not need visual source or archive recovery eligibility. */
export function selectSummarySpan(
  rows: readonly Row[],
  events: readonly SessionEvent[],
  policy: Policy,
  options: SpanOptions,
): readonly Row[] {
  return selectSettledSpan(rows, events, policy, options, 'summary')
}

/** Whole settled tool exchanges are indivisible; system, tool declarations and the newest user stay live. */
function selectSettledSpan(
  rows: readonly Row[],
  events: readonly SessionEvent[],
  policy: Policy,
  options: SpanOptions,
  method: SelectionMethod,
): readonly Row[] {
  const { start, end } = options
  const explicit = start !== undefined || end !== undefined
  const startAt = explicit ? rows.findIndex(({ node }) => node.seq === start) : 0
  const endAt = explicit ? rows.findIndex(({ node }) => node.seq === end) : rows.length - 1
  if (explicit && (startAt < 0 || endAt < startAt)) {
    throw new ManualCompactionError(
      'changed',
      'Compaction range must name two ordered surface positions.',
    )
  }
  const latestUser = rows.findLastIndex(
    ({ event }) => event.type === 'user/message' && event.data.source.kind === 'user',
  )
  const latestReply = rows.findLastIndex(({ message }) => message?.role === 'assistant')
  // A result is unread until a later assistant message has entered the surface.
  const unread = rows[latestReply]?.message?.content.some((block) => block.type === 'tool-call')
  let limit = explicit ? endAt + 1 : latestReply + (unread ? 0 : 1)
  if (!explicit && !options.manual && policy.retainTokens !== undefined) {
    let cut = rows.length
    let retained = 0
    while (cut > 0 && retained < policy.retainTokens) {
      retained += rows[--cut]?.node.tokens ?? 0
    }
    limit = Math.min(limit, cut)
  }
  const pending = new Map<string, string>()
  let unitFrom = 0
  let safe = true
  let potential = 0
  let runFrom = 0
  let runPotential = 0
  let bestFrom = 0
  let bestTo = 0
  let bestPotential = 0
  for (let at = 0; at < limit; at++) {
    const row = rows[at]
    if (row === undefined) break
    if (pending.size === 0) {
      unitFrom = at
      safe = true
      potential = 0
    }
    const { event, message } = row
    safe = safe && at >= startAt && at !== latestUser && foldable(row, method)
    if (event.type === 'assistant/message' && message?.role === 'assistant') {
      if (pending.size !== 0) break
      for (const block of message.content) {
        if (block.type === 'tool-call') {
          if (pending.has(block.id)) return []
          pending.set(block.id, block.name)
        }
        if (block.type === 'text' && (method === 'summary' || policy.archive))
          potential += block.text.length
      }
      if (at === latestReply && pending.size !== 0) safe = false
    } else if (event.type === 'tool/result' && message?.role === 'tool') {
      const name = pending.get(message.toolCallId)
      if (name === undefined) return []
      pending.delete(message.toolCallId)
      if (safe) safe = canFoldTool(event, name, events, policy, method)
      for (const block of message.content) if (block.type === 'text') potential += block.text.length
    }
    if (pending.size !== 0) continue
    if (!safe) {
      runFrom = at + 1
      runPotential = 0
      continue
    }
    if (unitFrom === startAt) runFrom = startAt
    runPotential += potential
    if (runPotential >= bestPotential && runPotential > 0) {
      bestFrom = runFrom
      bestTo = at + 1
      bestPotential = runPotential
    }
  }
  if (explicit && (bestFrom !== startAt || bestTo !== endAt + 1)) return []
  return rows.slice(bestFrom, bestTo)
}

interface Projection {
  readonly exact: ContentBlock[]
  readonly visual: { readonly label: string; readonly text: string }[]
  readonly sourceSeqs: SessionSeq[]
}

/** Use only this branch's immutable cited source events, never a previous checkpoint's pixels. */
function sourceRows(
  rows: readonly Row[],
  events: readonly SessionEvent[],
): SessionEvent[] | undefined {
  const sources = new Map<SessionSeq, SessionEvent>()
  for (const { event } of rows) {
    if (event.type !== 'user/message' || !snapCheckpoint(event)) {
      sources.set(event.seq, event)
    } else {
      const citations = event.sourceEventSeqs
      if (citations === undefined || citations.length > MAX_SOURCES * 2 + 2) return undefined
      const [startSeq, summarySeq] = citations
      const start = startSeq === undefined ? undefined : events[startSeq]
      const summary = summarySeq === undefined ? undefined : events[summarySeq]
      const end = events[event.seq + 1]
      const { source } = event.data
      if (
        !isCompactCheckpointSource(source) ||
        start?.type !== 'compaction/start' ||
        start.data.compactionId !== source.compactionId ||
        summary?.type !== 'compaction/summary' ||
        summary.data.compactionId !== source.compactionId ||
        summary.seq !== event.seq - 1 ||
        end?.type !== 'compaction/end' ||
        end.data.compactionId !== source.compactionId ||
        end.data.error !== undefined
      )
        return undefined
      for (let i = 2; i < citations.length; i++) {
        const seq = citations[i]
        const leaf = seq === undefined ? undefined : events[seq]
        if (leaf === undefined || leaf.seq >= start.seq) return undefined
        if (!snapCheckpoint(leaf)) sources.set(leaf.seq, leaf)
      }
    }
    if (sources.size > MAX_SOURCES) return undefined
  }
  return [...sources.values()]
}

export function project(
  session: Session,
  rows: readonly Row[],
  events: readonly SessionEvent[],
  policy: Policy,
): Projection | undefined {
  const sources = sourceRows(rows, events)
  if (sources === undefined) return undefined
  const exact: ContentBlock[] = []
  const visual: Projection['visual'] = []
  const calls = new Map<string, string>()
  const selected = new Set(rows.map(({ node }) => node.seq))
  let exactChars = 0
  for (const event of sources) {
    const message = session.deriveEventMessage(event)
    if (message === null) continue
    if (event.type === 'user/message') {
      if (event.surfaceOp !== 'append') return undefined
      exact.push({ type: 'text', text: `[Earlier context, event ${event.seq}]` })
    } else if (event.type === 'tool/result') {
      const name = calls.get(event.data.message.toolCallId)
      if (name === undefined) return undefined
      calls.delete(event.data.message.toolCallId)
      const origin = resultOrigin(event, events)
      if (origin === undefined || isProtectedTool(name)) return undefined
      const evidence = evidenceOf(origin, name)
      if (evidence.protect || evidence.complete === false) return undefined
      if (!policy.archive && (evidence.failed || !evidence.receipt)) return undefined
      if (!selected.has(event.seq) && policy.classify?.(Object.freeze(evidence))?.protect)
        return undefined
      const receipt = evidence.receipt ? `\nReceipt: ${evidence.receipt}` : ''
      const resource = evidence.resource ? `\nResource: ${evidence.resource}` : ''
      const version = evidence.version ? `\nVersion: ${evidence.version}` : ''
      const selector = evidence.selector ? `\nSelector: ${evidence.selector}` : ''
      const ref =
        policy.archive && origin.data.message.content.some((block) => block.type === 'text')
          ? `\nExact text: ${historyRef(origin.seq)}`
          : ''
      exact.push({
        type: 'text',
        text: `${name}: ${evidence.failed ? 'failed' : 'completed'}${resource}${version}${selector}${receipt}${ref}`,
      })
    } else if (
      event.type === 'assistant/message' &&
      policy.archive &&
      event.data.message.content.some(
        (block) => block.type === 'text' || block.type === 'tool-call',
      )
    ) {
      exact.push({ type: 'text', text: `Assistant history: ${historyRef(event.seq)}` })
    } else if (event.type !== 'assistant/message') return undefined

    for (const block of message.content) {
      if (block.type === 'image' || block.type === 'file') exact.push(block)
      else if (block.type === 'tool-call' && event.type === 'assistant/message') {
        calls.set(block.id, block.name)
        exact.push({ type: 'text', text: `Tool: ${block.name}\nArguments:\n${block.arguments}` })
      } else if (block.type === 'text') {
        if (
          event.type === 'user/message' ||
          (event.type === 'assistant/message' && !policy.archive)
        ) {
          exact.push(block)
        } else if (block.text.trim()) {
          visual.push({ label: `${message.role} event ${event.seq}`, text: block.text })
        }
      } else if (block.type !== 'reasoning') return undefined
    }
  }
  for (const block of exact) if (block.type === 'text') exactChars += block.text.length
  if (calls.size !== 0 || exactChars > MAX_EXACT_CHARS || visual.length === 0) return undefined
  return { exact, visual, sourceSeqs: sources.map(({ seq }) => seq) }
}

/** Favor both ends of long source entries; the exact index is never sampled. */
export function preview(source: Projection['visual'], chars: number): string {
  const perEntry = Math.floor(chars / source.length)
  // Too many entries for every label: keep equally sized chronological ends.
  const keep = Math.min(source.length, Math.max(1, Math.floor(chars / 128)))
  const half = Math.ceil(keep / 2)
  const pieces: string[] = []
  const quota = Math.max(32, Math.max(perEntry, Math.floor(chars / keep)) - 48)
  for (let i = 0; i < keep; i++) {
    const item = source[i < half ? i : source.length - keep + i]
    if (item === undefined) continue
    const { label, text } = item
    if (i === half && keep < source.length) pieces.push('[intervening events omitted]')
    let shown = text
    if (text.length > quota) {
      const mid = Math.floor(quota / 2)
      let head = mid
      let tail = text.length - mid
      if (/[\uD800-\uDBFF]/u.test(text.charAt(head - 1))) head--
      if (/[\uDC00-\uDFFF]/u.test(text.charAt(tail))) tail++
      shown = `${text.slice(0, head)}\n[excerpt]\n${text.slice(tail)}`
    }
    pieces.push(`[${label}]\n${shown}`)
  }
  return pieces.join('\n\n')
}
