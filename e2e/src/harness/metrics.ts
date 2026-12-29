import { createHash } from 'node:crypto'

import { messageText } from './scripted.ts'

import type { ProviderSurface, ToolAudit } from './events.ts'

/**
 * What the byte fields mean and what they do not measure.
 *
 * `totalBytes` is the exact request-body length. The subfields are measured
 * from the parsed body and canonical JSON serialization while it is still in
 * memory; raw prompt, tool text, results and keys are never persisted. They are
 * UTF-8 wire-size proxies, not token counts, not deduplicated storage bytes,
 * and not proof of how a remote provider bills or caches a request.
 */
export const BYTE_ATTRIBUTION = {
  dedupKey:
    'OpenAI role=tool messages by tool_call_id and Anthropic tool_result blocks by tool_use_id; fallback message/block index',
  total: 'exact UTF-8 byte length of the request body',
  toolDefinitions: 'UTF-8 bytes of JSON.stringify(body.tools)',
  messages: 'UTF-8 bytes of JSON.stringify(body.messages)',
  appended:
    'per-message JSON bytes beyond the previous request message count in the same parent/child conversation (messageBytes also includes the messages array brackets)',
  history: 'per-message JSON bytes already within the previous request message count',
  firstResult:
    'UTF-8 bytes of role=tool message text first seen in this conversation (all new results in a multi-call turn summed)',
  historyResult:
    'UTF-8 bytes of role=tool message text seen in an earlier request of the same conversation',
  scope:
    'loopback request bodies only; subfields use parsed-body canonical JSON; not token, dedup-store or remote billing data',
} as const

export interface RequestMeasurementState {
  messageCount: number
  seenResults: Set<string>
}

export function createRequestMeasurement(): RequestMeasurementState {
  return { messageCount: 0, seenResults: new Set<string>() }
}

export interface RequestBytes {
  readonly totalBytes: number
  readonly toolBytes: number
  readonly messageBytes: number
  readonly appendedBytes: number
  readonly appendedCount: number
  readonly firstResultBytes: number
  readonly firstResultCount: number
  readonly historyResultBytes: number
  readonly historyResultCount: number
  readonly historyBytes: number
  readonly toolResultCount: number
  readonly dedupKey: string
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function jsonBytes(value: unknown): number {
  const text = JSON.stringify(value)
  return text === undefined ? 0 : Buffer.byteLength(text, 'utf8')
}

/** Compare ordered tool definitions without retaining descriptions, schemas or prompts. */
export function toolSurface(tools: unknown): ProviderSurface[] {
  if (!Array.isArray(tools)) return []
  const surface: ProviderSurface[] = []
  for (const entry of tools) {
    const serialized = JSON.stringify(entry)
    if (serialized === undefined) continue
    const wrapper = record(entry) && record(entry.function) ? entry.function : undefined
    const name =
      wrapper !== undefined && typeof wrapper.name === 'string'
        ? wrapper.name
        : record(entry) && typeof entry.name === 'string'
          ? entry.name
          : ''
    surface.push({
      name,
      bytes: Buffer.byteLength(serialized, 'utf8'),
      digest: createHash('sha256').update(serialized).digest('hex'),
    })
  }
  return surface
}

/** Inspect only schema metadata actually sent to the provider, never examples or default values. */
export function auditTools(tools: unknown) {
  const raw: unknown[] = Array.isArray(tools) ? tools : []
  let invalidSchemas = 0
  let requiredTimeouts = 0
  let legacyResultTools = false
  let readPresent = false
  let readPathRequired = false
  let readTargetProperty = false
  let shell: readonly unknown[] = []
  for (const tool of raw) {
    const wrapped = record(tool) && record(tool.function) ? tool.function : tool
    if (!record(wrapped) || typeof wrapped.name !== 'string' || !wrapped.name) {
      invalidSchemas++
      continue
    }
    const schema = record(wrapped.parameters) ? wrapped.parameters : wrapped.input_schema
    if (!record(schema)) {
      invalidSchemas++
      continue
    }
    const required: readonly unknown[] = Array.isArray(schema.required) ? schema.required : []
    if (required.includes('timeout') || required.includes('timeout_ms')) requiredTimeouts++
    if (wrapped.name === 'result_read' || wrapped.name === 'result_ls') legacyResultTools = true
    if (wrapped.name === 'read') {
      readPresent = true
      readPathRequired = required.includes('path')
      readTargetProperty = record(schema.properties) && Object.hasOwn(schema.properties, 'target')
    }
    if (wrapped.name === 'shell') shell = required
  }
  const audit: ToolAudit = {
    toolCount: raw.length,
    resultEntry: legacyResultTools ? 'legacy' : readPresent ? 'read' : 'none',
    readPresent,
    legacyResultTools,
    requiredTimeouts,
    readPathRequired,
    readTargetProperty,
    shellRequiresCommand: shell.includes('command'),
    shellRequiresWorkdir: shell.includes('workdir'),
    shellRequiresTimeout: shell.includes('timeout') || shell.includes('timeout_ms'),
    shellRequiresTarget: shell.includes('target'),
    shellOnlyCommandRequired: shell.length === 1 && shell[0] === 'command',
    invalidSchemas,
  }
  return { surface: toolSurface(raw), audit }
}

function contentText(value: unknown): string {
  if (typeof value === 'string') return value
  if (Array.isArray(value))
    return value
      .map((block) => (record(block) && typeof block.text === 'string' ? block.text : ''))
      .join('\n')
  return record(value) && typeof value.text === 'string' ? value.text : ''
}

function resultBlocks(
  message: Record<string, unknown>,
  index: number,
): { readonly key: string; readonly content: string }[] {
  const blocks: { key: string; content: string }[] = []
  if (message.role === 'tool') {
    const key =
      typeof message.tool_call_id === 'string' && message.tool_call_id.length > 0
        ? `id:${message.tool_call_id}`
        : `index:${index}`
    blocks.push({ key, content: messageText(message) })
  }
  if (Array.isArray(message.content)) {
    message.content.forEach((value, position) => {
      if (!record(value) || value.type !== 'tool_result') return
      const key =
        typeof value.tool_use_id === 'string' && value.tool_use_id.length > 0
          ? `id:${value.tool_use_id}`
          : `index:${index}:${position}`
      blocks.push({ key, content: contentText(value.content) })
    })
  }
  return blocks
}

/**
 * Measure scalar UTF-8 attribution for one request body and advance the
 * conversation state. No message, result or tool text is retained in state:
 * only the previous message count and the set of seen tool_call_id keys.
 */
export function measureRequest(
  state: RequestMeasurementState,
  body: unknown,
  totalBytes: number,
): RequestBytes {
  const parsed = record(body) ? body : {}
  const tools = parsed.tools
  const toolBytes = tools === undefined ? 0 : jsonBytes(tools)
  const rawMessages: unknown[] = Array.isArray(parsed.messages) ? parsed.messages : []
  const messageBytes = jsonBytes(rawMessages)
  const previousCount = state.messageCount
  let appendedBytes = 0
  let appendedCount = 0
  let historyBytes = 0
  let firstResultBytes = 0
  let firstResultCount = 0
  let historyResultBytes = 0
  let historyResultCount = 0
  let toolResultCount = 0

  rawMessages.forEach((value, index) => {
    const size = jsonBytes(value)
    if (index < previousCount) historyBytes += size
    else {
      appendedBytes += size
      appendedCount += 1
    }
    if (!record(value)) return
    for (const result of resultBlocks(value, index)) {
      const bytes = Buffer.byteLength(result.content, 'utf8')
      toolResultCount += 1
      if (state.seenResults.has(result.key)) {
        historyResultBytes += bytes
        historyResultCount += 1
      } else {
        state.seenResults.add(result.key)
        firstResultBytes += bytes
        firstResultCount += 1
      }
    }
  })

  state.messageCount = rawMessages.length
  return {
    totalBytes,
    toolBytes,
    messageBytes,
    appendedBytes,
    appendedCount,
    firstResultBytes,
    firstResultCount,
    historyResultBytes,
    historyResultCount,
    historyBytes,
    toolResultCount,
    dedupKey: 'tool_call_id',
  }
}
