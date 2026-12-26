import fs from 'node:fs'

import { object } from './arguments.ts'

/** The dsh `--json` event stream: one object per line, a truncated tail allowed. */
export interface DshEvent {
  readonly type?: string
  readonly tool?: string
  readonly callId?: string
  readonly input?: unknown
  readonly status?: string
  readonly result?: unknown
  readonly text?: unknown
  readonly reason?: unknown
}

/** One tool call with the result it settled on, in call order. */
export interface ToolRow {
  readonly callId: string
  readonly tool: string
  readonly input: unknown
  status: string
  result: string
}

export interface ProviderSurface {
  readonly name: string
  readonly bytes: number
  readonly digest: string
}

export interface ToolAudit {
  readonly toolCount: number
  readonly resultEntry: 'read' | 'legacy' | 'none'
  readonly readPresent: boolean
  readonly legacyResultTools: boolean
  readonly requiredTimeouts: number
  readonly readPathRequired: boolean
  readonly readTargetProperty: boolean
  readonly shellRequiresCommand: boolean
  readonly shellRequiresWorkdir: boolean
  readonly shellRequiresTimeout: boolean
  readonly shellRequiresTarget: boolean
  readonly shellOnlyCommandRequired: boolean
  readonly invalidSchemas: number
}

/** One request the loopback stub answered; it writes this log, not dsh. */
export interface ProviderEntry {
  readonly kind?: unknown
  readonly delegated?: boolean
  readonly branch?: number
  readonly index?: unknown
  readonly runId?: unknown
  readonly tools?: unknown
  readonly step?: unknown
  readonly messageCount?: unknown
  readonly phase?: unknown
  readonly priorAssistant?: unknown
  readonly feedbackVisible?: unknown
  readonly toolCalls?: unknown
  readonly totalBytes?: unknown
  readonly toolBytes?: unknown
  readonly messageBytes?: unknown
  readonly appendedBytes?: unknown
  readonly appendedCount?: unknown
  readonly firstResultBytes?: unknown
  readonly firstResultCount?: unknown
  readonly historyResultBytes?: unknown
  readonly historyResultCount?: unknown
  readonly historyBytes?: unknown
  readonly dedupKey?: unknown
  readonly surface?: readonly ProviderSurface[]
  readonly toolAudit?: ToolAudit
}

/** Read an ndjson log, ignoring a partially written last line. */
export function readNdjson<T>(file: string): T[] {
  if (!fs.existsSync(file)) return []
  const entries: T[] = []
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    if (line.trim().length === 0) continue
    try {
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The caller supplies the type of its known log producer.
      entries.push(JSON.parse(line) as T)
    } catch {
      // a truncated tail is not an entry
    }
  }
  return entries
}

const isToolCall = (
  event: DshEvent,
): event is DshEvent & {
  readonly type: 'tool_call'
  readonly tool: string
  readonly callId: string
} =>
  event.type === 'tool_call' && typeof event.tool === 'string' && typeof event.callId === 'string'

const isToolResult = (
  event: DshEvent,
): event is DshEvent & {
  readonly type: 'tool_result'
  readonly callId: string
  readonly status: string
} =>
  event.type === 'tool_result' &&
  typeof event.callId === 'string' &&
  typeof event.status === 'string'

/**
 * Pair every `tool_call` with its `tool_result` by `callId`, in call order.
 *
 * A duplicate call id cannot silently replace the first call: the repeated call
 * stays pending so a corrupted stream is visible rather than masked. A result
 * settles the first matching pending call only once.
 */
export function toolOutcomes(events: readonly DshEvent[]): ToolRow[] {
  const calls = new Map<string, ToolRow>()
  const order: ToolRow[] = []
  for (const event of events) {
    if (isToolCall(event)) {
      const row: ToolRow = {
        callId: event.callId,
        tool: event.tool,
        input: event.input,
        status: 'pending',
        result: '',
      }
      order.push(row)
      if (!calls.has(event.callId)) calls.set(event.callId, row)
      continue
    }
    if (isToolResult(event)) {
      const row = calls.get(event.callId)
      if (row === undefined || row.status !== 'pending') continue
      row.status = event.status
      row.result =
        typeof event.result === 'string'
          ? event.result
          : event.result === undefined
            ? ''
            : (JSON.stringify(event.result) ?? '')
    }
  }
  return order
}

/** The turn's last `text` event; `final` repeats it, `text` is the stream. */
export function finalText(events: readonly DshEvent[]): string {
  const texts = events.filter(
    (event): event is DshEvent & { readonly text: string } =>
      event.type === 'text' && typeof event.text === 'string',
  )
  return texts.at(-1)?.text ?? ''
}

/**
 * The terminal `final` event, present only after the turn committed its end.
 *
 * The stream's `text` events are partial assistant messages; a missing or
 * truncated `final` must not be replaced by the last of them.
 */
export function terminalFinal(events: readonly DshEvent[]): DshEvent | undefined {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    if (events[index].type === 'final') return events[index]
  }
  return undefined
}

/** Parse a tool result that carries the structured value dsh validated. */
export function valueOf(row: ToolRow): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(row.result)
    return object(value) ? value : undefined
  } catch {
    return undefined
  }
}
