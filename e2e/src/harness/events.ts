import fs from 'node:fs'

/** The dsh `--json` event stream: one object per line, a truncated tail allowed. */
export interface DshEvent {
  readonly type?: string
  readonly tool?: string
  readonly callId?: string
  readonly input?: unknown
  readonly status?: string
  readonly result?: unknown
  readonly text?: unknown
}

/** One tool call with the result it settled on, in call order. */
export interface ToolRow {
  readonly tool: string
  readonly input: unknown
  status: string
  result: string
}

/** One request the loopback stub answered; it writes this log, not dsh. */
export interface ProviderEntry {
  readonly kind?: unknown
  readonly index?: unknown
  readonly runId?: unknown
  readonly tools?: unknown
  readonly step?: unknown
  readonly messageCount?: unknown
}

/** Read an ndjson log, ignoring a partially written last line. */
export function readNdjson<T>(file: string): T[] {
  if (!fs.existsSync(file)) return []
  const entries: T[] = []
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    if (line.trim().length === 0) continue
    try {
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

/** Pair every `tool_call` with its `tool_result`, in call order. */
export function toolOutcomes(events: readonly DshEvent[]): ToolRow[] {
  const calls = new Map<string, ToolRow>()
  const order: ToolRow[] = []
  for (const event of events) {
    if (isToolCall(event)) {
      const row: ToolRow = { tool: event.tool, input: event.input, status: 'pending', result: '' }
      calls.set(event.callId, row)
      order.push(row)
    }
    if (isToolResult(event)) {
      const row = calls.get(event.callId)
      if (row === undefined) continue
      row.status = event.status
      row.result = typeof event.result === 'string' ? event.result : JSON.stringify(event.result)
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

/** Parse a tool result that carries the structured value dsh validated. */
export function valueOf(row: ToolRow): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(row.result)
    return typeof value === 'object' && value !== null
      ? (value as Record<string, unknown>)
      : undefined
  } catch {
    return undefined
  }
}
