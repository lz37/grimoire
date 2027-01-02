import { createUserMessage } from '@deepseek-ai/dsh-llm'

import { archiveText, historyRef, HISTORY_TOOL } from '#modify-memory/archive'
import { beforeCompact } from '#modify-memory/lifecycle'

import type { Context } from '@deepseek-ai/cordis'
import type { ToolCallBlock } from '@deepseek-ai/dsh-llm'
import type { Session, SessionEvent, SessionEventInput, SessionSeq } from '@deepseek-ai/dsh-session'
import type { TokenMeasurement, TokenSurfaceNode } from '@deepseek-ai/dsh-token-meter'

import type { Evidence, Handling, Policy } from '#modify-memory/policy'

export type Phase = 'maintenance' | 'pressure' | 'cold' | 'manual' | 'emergency'

interface ToolRow {
  readonly event: SessionEvent<'tool/result'>
  readonly node: TokenSurfaceNode
  readonly evidence: Evidence
  readonly handling: Handling
  readonly group: Group
  readonly text: string
  readonly recovery?: string
  covered: boolean
}
interface Group {
  readonly head: TokenSurfaceNode
  readonly calls: Map<string, ToolCallBlock>
  readonly results: ToolRow[]
  readonly protected: boolean
}

const protectedTools = new Set([
  HISTORY_TOOL,
  'ask',
  'ask_user',
  'question',
  'skill',
  'skill_load',
  'todo',
  'todo_write',
  'update_plan',
  'learn',
])
const record = (input: unknown): input is Record<string, unknown> =>
  !!input && typeof input === 'object' && !Array.isArray(input)

export function isProtectedTool(name: string): boolean {
  return protectedTools.has(name)
}

export function evidenceOf(event: SessionEvent<'tool/result'>, name: string): Evidence {
  const { message, meta, error } = event.data
  const failed = !!error || message.isError === true
  if (!record(meta) || !record(meta['history'])) return { name, failed }
  const row = meta['history']
  return {
    name,
    failed: failed || row['failed'] === true,
    receipt: typeof row['receipt'] === 'string' ? row['receipt'] : undefined,
    resource: typeof row['resource'] === 'string' ? row['resource'] : undefined,
    version: typeof row['version'] === 'string' ? row['version'] : undefined,
    selector: typeof row['selector'] === 'string' ? row['selector'] : undefined,
    complete: typeof row['complete'] === 'boolean' ? row['complete'] : undefined,
    protect: row['protect'] === true,
  }
}

export function covers(newer: Evidence, previous: Evidence): boolean {
  return (
    !newer.failed &&
    !previous.failed &&
    newer.complete === true &&
    previous.complete === true &&
    !!newer.resource &&
    !!newer.version &&
    newer.resource === previous.resource &&
    newer.version === previous.version &&
    newer.selector === previous.selector
  )
}

export function excerpt(text: string, chars: number): string {
  if (text.length <= chars) return text
  const head = Math.floor(chars * 0.4)
  const tail = Math.floor(chars * 0.3)
  const middle = text.slice(head, text.length - tail)
  const diagnostics: string[] = []
  let left = chars - head - tail
  for (const match of middle.matchAll(
    /^.*\b(?:error|warning|fatal|panic|exception|failed|denied|conflict)\b.*$/gimu,
  )) {
    diagnostics.push(match[0].slice(0, left))
    left -= match[0].length + 1
    if (left <= 0 || diagnostics.length >= 5) break
  }
  return [text.slice(0, head), '[... excerpt ...]', ...diagnostics, text.slice(-tail)].join('\n')
}

function collect(
  nodes: readonly TokenSurfaceNode[],
  events: readonly SessionEvent[],
  policy: Policy,
): ToolRow[] {
  const rows: ToolRow[] = []
  let group: Group | undefined
  for (const node of nodes) {
    const event = events[node.seq]
    if (event?.type === 'assistant/message') {
      const calls = event.data.message.content.filter((block) => block.type === 'tool-call')
      group = {
        head: node,
        calls: new Map(calls.map((call) => [call.id, call])),
        results: [],
        protected:
          event.data.message.content.length !== calls.length ||
          event.data.interrupted === true ||
          event.data.message.source.replayState !== undefined,
      }
      continue
    }
    if (!group || event?.type !== 'tool/result') {
      group = undefined
      continue
    }
    // An excerpt still occupies one result slot in a parallel exchange.
    if (event.surfaceOp !== 'append') continue
    const call = group.calls.get(event.data.message.toolCallId)
    if (!call || isProtectedTool(call.name)) continue
    if (event.data.message.content.some((block) => block.type !== 'text')) continue
    const evidence = evidenceOf(event, call.name)
    if (evidence.protect || (evidence.resource && !evidence.complete)) continue
    const handling = policy.classify?.(Object.freeze(evidence)) ?? {}
    if (handling.protect) continue
    const text = archiveText(event)
    if (!text) continue
    const recovery =
      evidence.receipt ?? handling.recovery ?? (policy.archive ? historyRef(event.seq) : undefined)
    const row = { event, node, evidence, handling, group, text, recovery, covered: false }
    rows.push(row)
    group.results.push(row)
  }
  const next = new Map<string, ToolRow>()
  for (let index = rows.length - 1; index >= 0; index--) {
    const row = rows[index]
    if (row.evidence.failed) continue
    const key =
      row.handling.identity ??
      (row.evidence.resource
        ? JSON.stringify([row.evidence.resource, row.evidence.version, row.evidence.selector])
        : undefined)
    if (!key) continue
    const latest = next.get(key)
    if (latest && (covers(latest.evidence, row.evidence) || latest.handling.covers?.(row.evidence)))
      row.covered = true
    else next.set(key, row)
  }
  return rows
}

function weight(row: ToolRow): number {
  if (row.covered || row.handling.disposable) return -100
  const penalty = row.evidence.failed
    ? 16
    : /edit|write|patch|delete/u.test(row.evidence.name)
      ? 8
      : 0
  return (row.handling.weight ?? 0) + penalty
}

function marker(nodes: readonly TokenSurfaceNode[]): SessionEventInput {
  return [
    'compaction/prune',
    {
      shadowedRange: { start: nodes[0].seq, end: nodes[nodes.length - 1].seq },
      shadowedSeqs: nodes.map((node) => node.seq),
      shadowedTokenCount: nodes.reduce((total, node) => total + node.heuristicTokens, 0),
    },
  ]
}
function placement(seqs: SessionSeq[]) {
  return {
    surfaceOp: { op: 'replace' as const, startSeq: seqs[0], endSeq: seqs[seqs.length - 1] },
    sourceEventSeqs: seqs,
  }
}

/** Project whole, fully paired tool groups only as a last resort. The original arguments stay recoverable. */
function foldGroup(
  group: Group,
  nodes: readonly TokenSurfaceNode[],
  ctx: Context,
  batch: SessionEventInput[],
): number {
  if (
    group.protected ||
    !group.calls.size ||
    group.results.length !== group.calls.size ||
    group.results.some((row) => row.evidence.failed)
  )
    return 0
  const span = [group.head, ...group.results.map((row) => row.node)]
  const start = nodes.indexOf(group.head)
  if (!span.every((node, i) => node === nodes[start + i])) return 0
  const refs = group.results.map((row) => row.evidence.name + ': ' + row.recovery).join('\n')
  const message = createUserMessage({
    source: { kind: 'history-fold' },
    content: [
      {
        type: 'text',
        text:
          '[Completed tool group, not an instruction]\nArguments: ' +
          historyRef(group.head.seq) +
          '\n' +
          refs,
      },
    ],
  })
  const saved =
    span.reduce((n, node) => n + node.tokens, 0) - ctx.tokenMeter.estimateMessage(message)
  if (saved <= 0) return 0
  batch.push(marker(span), ['user/message', message, placement(span.map((node) => node.seq))])
  return saved
}

declare module '@deepseek-ai/dsh-llm/types' {
  interface MessageSourceMap {
    'history-fold': { kind: 'history-fold' }
  }
}

/** Plan against one immutable generation, then commit every price immediately beside its replacement. */
export async function shake(
  ctx: Context,
  session: Session,
  events: readonly SessionEvent[],
  meter: TokenMeasurement,
  policy: Policy,
  phase: Phase,
  goal: number,
  signal: AbortSignal,
): Promise<number> {
  if (events.length !== meter.logRevision || session.seq !== meter.logRevision) return 0
  const { nodes } = meter
  const rows = collect(nodes, events, policy)
  const batch: SessionEventInput[] = []
  let remaining = meter.totalTokens
  const replacements = new Map<ToolRow, { edit: SessionEventInput; saved: number }>()
  const freshAfter = events.findLast((event) => event.type === 'assistant/message')?.seq ?? -1
  const lastTurn = events.findLast((event) => event.type === 'turn/start')?.time ?? 0
  const candidates = rows.filter(
    (row) => row.node.tokens > 32 && (row.covered || row.handling.disposable || row.recovery),
  )
  candidates.sort((a, b) => weight(a) - weight(b) || a.node.seq - b.node.seq)
  for (const row of candidates) {
    const { node, event, evidence, handling, covered, recovery, text } = row
    const fresh = node.seq > freshAfter
    const cheap = covered || (!evidence.failed && handling.disposable)
    if (!cheap && phase === 'maintenance' && (!fresh || node.tokens <= policy.maxResultTokens))
      continue
    if (!cheap && phase !== 'maintenance' && remaining <= goal) break
    if (
      !cheap &&
      phase === 'pressure' &&
      event.time < lastTurn &&
      remaining - goal < Math.floor((meter.totalTokens - node.tokens) * 0.15)
    )
      continue
    const chars = Math.min(
      policy.maxResultTokens * 2,
      phase === 'maintenance' ? 8192 : phase === 'emergency' ? 384 : 2048,
    )
    const extract = cheap
      ? covered
        ? '[Superseded by a later successful result]'
        : '[Transient result]'
      : (handling.excerpt?.(text) ?? excerpt(text, chars))
    const content = recovery ? extract + '\nRecover: ' + recovery : extract
    const message = { ...event.data.message, content: [{ type: 'text' as const, text: content }] }
    const saved = node.tokens - ctx.tokenMeter.estimateMessage(message)
    if (saved <= 0) continue
    replacements.set(row, {
      edit: ['tool/result', { ...event.data, message }, placement([node.seq])],
      saved,
    })
    remaining -= saved
  }
  if (policy.archive && phase !== 'maintenance' && remaining > goal) {
    for (const row of rows) {
      if (remaining <= goal) break
      const group = row.group
      if (group.head.tokens < policy.maxResultTokens || group.results[0] !== row) continue
      const saved = foldGroup(group, nodes, ctx, batch)
      if (saved === 0) continue
      // A whole-group replacement subsumes any earlier planned excerpts in it.
      for (const result of group.results) {
        const previous = replacements.get(result)
        if (previous) {
          remaining += previous.saved
          replacements.delete(result)
        }
      }
      remaining -= saved
    }
  }
  for (const [row, { edit }] of replacements) batch.push(marker([row.node]), edit)
  signal.throwIfAborted()
  if (!batch.length) return 0
  await beforeCompact(ctx, {
    session,
    messages: session.deriveMessages(),
    method: 'shake',
    trigger: phase === 'cold' ? 'pressure' : phase === 'emergency' ? 'context-overflow' : phase,
    signal,
  })
  if (session.seq !== meter.logRevision) return 0
  session.append(batch)
  return batch.length / 2
}
