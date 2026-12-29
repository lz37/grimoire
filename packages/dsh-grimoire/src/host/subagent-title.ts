import { extractTextContent } from '@deepseek-ai/dsh-llm/message'

import type { SessionEvent } from '@deepseek-ai/dsh-session'

const FIRST_PROMPT_PROVIDER = 'session-title-first-prompt-llm'
const TITLE_INPUT = 'Generate the session title from this JSON array of human messages:\n'

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function route(value: unknown): boolean {
  return (
    record(value) &&
    typeof value.provider === 'string' &&
    typeof value.model === 'string' &&
    Object.keys(value).length === 2
  )
}

function stockTitlePrompt(value: unknown): boolean {
  if (typeof value !== 'string') return false
  const lines = value.split('\n')
  return (
    lines.length === 5 &&
    lines[0] ===
      'Create a concise title for an AI coding-assistant session from the supplied human messages.' &&
    lines[1] ===
      'Return only the title on one line, **in plain text of natural language**, with no quotes, prefix, explanation, Markdown, XML, or terminal control codes. No code is allowed.' &&
    lines[2] === 'Use the language of the messages.' &&
    lines[3] !== undefined &&
    /^Aim for about [1-9][0-9]* words in non-CJK languages or [1-9][0-9]* CJK characters\.$/u.test(
      lines[3],
    ) &&
    lines[4] ===
      'If the messages give little to name, still return a short best-effort title, such as Greeting, instead of explaining.'
  )
}

const REQUEST_FIELDS = {
  titleProvider: true,
  messageSeqs: true,
  route: true,
  system: true,
  messages: true,
  maxTokens: true,
  reasoningEffort: true,
} as const

function stockTitleRequest(
  data: Record<string, unknown>,
  input: SessionEvent<'user/message'>,
): boolean {
  if (
    data.titleProvider !== FIRST_PROMPT_PROVIDER ||
    !stockTitlePrompt(data.system) ||
    !route(data.route) ||
    typeof data.maxTokens !== 'number' ||
    (data.reasoningEffort !== undefined && typeof data.reasoningEffort !== 'string') ||
    !Object.keys(data).every((key) => Object.hasOwn(REQUEST_FIELDS, key)) ||
    !Array.isArray(data.messages) ||
    data.messages.length !== 1
  )
    return false
  const message: unknown = data.messages[0]
  if (
    !record(message) ||
    message.role !== 'user' ||
    typeof message.id !== 'string' ||
    !record(message.source) ||
    message.source.kind !== 'dsh-session-title-llm' ||
    Object.keys(message.source).length !== 1 ||
    Object.keys(message).length !== 4 ||
    !Array.isArray(message.content) ||
    message.content.length !== 1
  )
    return false
  const block: unknown = message.content[0]
  const text = extractTextContent(input.data.content, { separator: '\n' })
  return (
    record(block) &&
    block.type === 'text' &&
    Object.keys(block).length === 2 &&
    block.text === TITLE_INPUT + JSON.stringify([{ seq: input.seq, text }])
  )
}

function titleResult(data: Record<string, unknown>, hasRequest: boolean): boolean {
  const { source } = data
  if (typeof data.title !== 'string' || !record(source) || Object.keys(data).length !== 3) {
    return false
  }
  if (source.kind === 'fallback') return Object.keys(source).length === 1
  return (
    hasRequest &&
    source.kind === 'provider' &&
    source.provider === FIRST_PROMPT_PROVIDER &&
    (source.model === undefined
      ? Object.keys(source).length === 2
      : Object.keys(source).length === 3 && route(source.model))
  )
}

/** Native title events are log-only, but the raw fork seed still carries their inputs. */
export function titleProvenance(events: readonly SessionEvent[]) {
  let requestedFrom: number | undefined
  return (event: {
    readonly type: string
    readonly seq: number
    readonly data: unknown
  }): boolean | undefined => {
    const { type, data } = event
    if (type !== 'session/title' && type !== 'session/title-llm-request') return undefined
    if (!record(data) || !Array.isArray(data.messageSeqs) || data.messageSeqs.length !== 1) {
      return false
    }
    const seq: unknown = data.messageSeqs[0]
    if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 0 || seq >= event.seq)
      return false
    const input = events[seq]
    // Earlier events in this prefix have already passed the history audit.
    if (input?.type !== 'user/message' || input.data.source.kind !== 'user') return false
    if (type === 'session/title') return titleResult(data, requestedFrom === seq)
    if (!stockTitleRequest(data, input)) return false
    requestedFrom = seq
    return true
  }
}
