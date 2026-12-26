import path from 'node:path'
import { pathToFileURL } from 'node:url'

import { object as record } from './arguments.ts'

export interface ScriptCall {
  readonly tool: string
  readonly args?: unknown
}

/** One scripted provider step; `calls` emits several flat calls in one message. */
export interface ScriptStep {
  readonly tool?: string
  readonly text?: string
  readonly delay_ms?: number
  readonly args?: unknown
  readonly calls?: readonly ScriptCall[]
  readonly transform?: string
  readonly input?: unknown
  readonly phase?: string
}

export interface ScriptBranch {
  readonly task: string
  readonly steps: readonly ScriptStep[]
}

export function scriptBranches(child: ScriptBranch | readonly ScriptBranch[] | undefined) {
  return child === undefined ? [] : 'task' in child ? [child] : child
}

export interface RawMessage {
  readonly role?: unknown
  readonly content?: unknown
  readonly tool_call_id?: unknown
  readonly name?: unknown
  readonly tool_calls?: unknown
}

export interface ScriptedToolCall {
  readonly callId: string
  readonly tool: string
  readonly arguments: string
}

export interface ScriptedMessage {
  readonly role: string
  readonly content: string
  readonly toolCallId?: string
  readonly toolName?: string
  readonly toolCalls?: readonly ScriptedToolCall[]
}

export interface ScriptedResult {
  readonly callId: string
  readonly tool: string | null
  readonly content: string
  readonly json?: unknown
}

export interface TransformContext {
  readonly request: number
  readonly step: number
  readonly delegated: boolean
  readonly phase: string
  readonly input: unknown
  readonly tools?: unknown
  readonly messages: readonly ScriptedMessage[]
  readonly results: readonly ScriptedResult[]
  readonly latest: readonly ScriptedResult[]
}

export type TransformResult =
  | { readonly tool: string; readonly args?: unknown }
  | { readonly calls: readonly ScriptCall[] }
  | { readonly text: string }

export type ScriptedTransform = (
  context: TransformContext,
) => TransformResult | Promise<TransformResult>

export type ScriptedTransforms = Readonly<Record<string, ScriptedTransform>>

export function parseJsonObject(content: string): Record<string, unknown> {
  const value: unknown = JSON.parse(content)
  if (!record(value)) throw new Error('expected a JSON object')
  return value
}

export function messageText(message: RawMessage): string {
  const content = message.content
  if (typeof content === 'string') return content
  if (Array.isArray(content))
    return content
      .map((block) => (record(block) && typeof block.text === 'string' ? block.text : ''))
      .join('\n')
  return ''
}

// Closed transcripts need stronger evidence than the streaming transform parser:
// exactly one result per call, in assistant-call order, even if completions race.
export function correlatedResults(messages: readonly RawMessage[]) {
  type Call = { callId: string; tool: string; args: Record<string, unknown>; content: string }
  const calls: Call[] = []
  const pending = new Map<string, Call | null>()
  for (const message of messages) {
    if (message.role === 'assistant' && Array.isArray(message.tool_calls)) {
      for (const entry of message.tool_calls) {
        if (!record(entry) || typeof entry.id !== 'string' || !entry.id)
          throw new Error('missing tool call id')
        if (pending.has(entry.id)) throw new Error(`duplicate tool call id ${entry.id}`)
        const fn = entry.function
        if (!record(fn) || typeof fn.name !== 'string' || !fn.name)
          throw new Error('missing tool name')
        const args: unknown =
          typeof fn.arguments === 'string'
            ? JSON.parse(fn.arguments.trim() || '{}')
            : (fn.arguments ?? {})
        if (!record(args)) throw new Error('tool arguments must be a JSON object')
        const call = { callId: entry.id, tool: fn.name, args, content: '' }
        pending.set(entry.id, call)
        calls.push(call)
      }
    }
    if (message.role !== 'tool') continue
    const id = message.tool_call_id
    if (typeof id !== 'string' || !id) throw new Error('tool result has no tool_call_id')
    const call = pending.get(id)
    if (call === undefined) throw new Error(`orphan tool result ${id}`)
    if (call === null) throw new Error(`duplicate result for tool call ${id}`)
    if (message.name !== undefined && message.name !== call.tool)
      throw new Error(`tool result name does not match ${call.tool}`)
    call.content = messageText(message)
    pending.set(id, null)
  }
  for (const [id, call] of pending) if (call) throw new Error(`missing tool result for ${id}`)
  return calls
}

function parseToolCalls(value: unknown): ScriptedToolCall[] {
  if (!Array.isArray(value)) return []
  const calls: ScriptedToolCall[] = []
  for (const entry of value) {
    if (!record(entry)) continue
    const callId = typeof entry.id === 'string' ? entry.id : ''
    const fn = entry.function
    if (!record(fn) || typeof fn.name !== 'string') continue
    calls.push({
      callId,
      tool: fn.name,
      arguments:
        typeof fn.arguments === 'string'
          ? fn.arguments
          : (JSON.stringify(fn.arguments ?? {}) ?? '{}'),
    })
  }
  return calls
}

function jsonContent(text: string): { ok: true; value: unknown } | { ok: false } {
  if (text.trim() === '') return { ok: false }
  try {
    return { ok: true, value: JSON.parse(text) }
  } catch {
    return { ok: false }
  }
}

export function parseScriptedMessages(raw: readonly RawMessage[]): {
  messages: ScriptedMessage[]
  results: ScriptedResult[]
  latest: ScriptedResult[]
} {
  const parsedMessages = raw.map((source) => {
    const role = typeof source.role === 'string' ? source.role : ''
    return {
      role,
      content: messageText(source),
      toolCalls: role === 'assistant' ? parseToolCalls(source.tool_calls) : [],
      toolCallId:
        role === 'tool' && typeof source.tool_call_id === 'string'
          ? source.tool_call_id
          : undefined,
    }
  })

  // Only a non-empty call id that appears once as an assistant tool call and
  // once as a tool result supplies tool-name correlation. Empty or duplicate
  // ids stay visible as raw ids but results keep tool=null.
  const assistantCounts = new Map<string, number>()
  const resultCounts = new Map<string, number>()
  const assistantNames = new Map<string, string>()
  for (const message of parsedMessages) {
    for (const call of message.toolCalls) {
      if (!call.callId) continue
      assistantCounts.set(call.callId, (assistantCounts.get(call.callId) ?? 0) + 1)
      assistantNames.set(call.callId, call.tool)
    }
    if (message.toolCallId) {
      resultCounts.set(message.toolCallId, (resultCounts.get(message.toolCallId) ?? 0) + 1)
    }
  }
  const correlatedName = (callId: string | undefined): string | undefined => {
    if (!callId) return undefined
    if (assistantCounts.get(callId) !== 1 || resultCounts.get(callId) !== 1) return undefined
    return assistantNames.get(callId)
  }

  const messages: ScriptedMessage[] = []
  const resultsWithIndex: { index: number; result: ScriptedResult }[] = []
  let lastAssistant = -1

  parsedMessages.forEach((source, index) => {
    if (source.role === 'assistant') lastAssistant = index
    const toolName = source.role === 'tool' ? correlatedName(source.toolCallId) : undefined
    messages.push({
      role: source.role,
      content: source.content,
      ...(source.toolCallId === undefined ? {} : { toolCallId: source.toolCallId }),
      ...(toolName === undefined ? {} : { toolName }),
      ...(source.toolCalls.length === 0 ? {} : { toolCalls: source.toolCalls }),
    })
    if (source.role === 'tool') {
      const parsed = jsonContent(source.content)
      const result: ScriptedResult = {
        callId: source.toolCallId ?? '',
        tool: toolName ?? null,
        content: source.content,
        ...(parsed.ok ? { json: parsed.value } : {}),
      }
      resultsWithIndex.push({ index, result })
    }
  })

  const results = resultsWithIndex.map(({ result }) => result)
  const latest = resultsWithIndex
    .filter(({ index }) => lastAssistant >= 0 && index > lastAssistant)
    .map(({ result }) => result)
  return { messages, results, latest }
}

export function transformContext(
  raw: readonly RawMessage[],
  meta: {
    readonly request: number
    readonly step: number
    readonly delegated: boolean
    readonly phase: string
    readonly input: unknown
    readonly tools?: unknown
  },
): TransformContext {
  const { messages, results, latest } = parseScriptedMessages(raw)
  return { ...meta, messages, results, latest }
}

const isCall = (value: unknown): value is ScriptCall =>
  record(value) && typeof value.tool === 'string'

/** Validate a transform result without accepting arbitrary step fields or code. */
export function validateTransformResult(value: unknown): TransformResult {
  if (!record(value)) throw new Error('scripted transform must return an object')
  const hasTool = Object.hasOwn(value, 'tool')
  const hasCalls = Object.hasOwn(value, 'calls')
  const hasText = Object.hasOwn(value, 'text')
  if (Number(hasTool) + Number(hasCalls) + Number(hasText) !== 1)
    throw new Error('scripted transform must return exactly one of tool, calls, text')
  if (hasText) {
    if (typeof value.text !== 'string') throw new Error('scripted transform text must be a string')
    return { text: value.text }
  }
  if (hasTool) {
    if (typeof value.tool !== 'string') throw new Error('scripted transform tool must be a string')
    return { tool: value.tool, ...(value.args === undefined ? {} : { args: value.args }) }
  }
  if (!Array.isArray(value.calls) || value.calls.length === 0 || !value.calls.every(isCall))
    throw new Error('scripted transform calls must be a non-empty array of { tool, args? }')
  return {
    calls: value.calls.map((call) => ({
      tool: call.tool,
      ...(call.args === undefined ? {} : { args: call.args }),
    })),
  }
}

/**
 * Load trusted benchmark-side transforms by normal ESM import. The specifier is
 * always supplied by harness code (a CLI argument), never by a scenario or a
 * request body; a scenario only names an entry in the returned table.
 */
export async function loadTransforms(specifier: string): Promise<ScriptedTransforms> {
  const url = specifier.startsWith('file:')
    ? specifier
    : pathToFileURL(path.resolve(specifier)).href
  const loaded: unknown = await import(url)
  if (!record(loaded)) throw new Error(`transform module does not export transforms: ${specifier}`)
  const table = loaded.transforms ?? loaded.default
  if (!record(table)) throw new Error(`transform module must export transforms: ${specifier}`)
  const transforms: Record<string, ScriptedTransform> = {}
  for (const [name, fn] of Object.entries(table)) {
    if (typeof fn !== 'function') continue
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Trusted ESM supplies the callable; the provider validates its result.
    transforms[name] = fn as ScriptedTransform
  }
  if (Object.keys(transforms).length === 0)
    throw new Error(`transform module exports no transforms: ${specifier}`)
  return transforms
}
