import { object, toolArguments } from 'e2e/harness/arguments'

import type { ProviderCall } from 'e2e/harness/arguments'

function json(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch (error) {
    if (error instanceof SyntaxError) return undefined
    throw error
  }
}

const stopReasons = new Set([
  'end_turn',
  'tool_use',
  'stop_sequence',
  'max_tokens',
  'pause_turn',
  'refusal',
  'model_context_window_exceeded',
])
const errorTypes = new Set([
  'api_error',
  'overloaded_error',
  'invalid_request_error',
  'authentication_error',
  'permission_error',
  'not_found_error',
  'request_too_large',
  'rate_limit_error',
  'timeout_error',
])

export interface ResponseReceipt {
  httpStatus?: number
  messageStop?: boolean
  stopReason?: string
  errorType?: string
  failure?: 'http' | 'connection' | 'stream' | 'incomplete' | 'invalid-response'
  text: boolean
  incompleteTools: number
}

// Observe the actual response, never the tool history echoed in later requests.
// Only a closed, parseable input block is evidence. A truncated delta must not
// turn the initial streaming placeholder into evidence for an empty object.
export function modelResponse(request: number, streaming: boolean, calls: ProviderCall[]) {
  const started = performance.now()
  const blocks = new Map<number, { block: Record<string, unknown>; partial?: string }>()
  const decoder = new TextDecoder()
  const receipt: ResponseReceipt = {
    text: false,
    incompleteTools: 0,
    messageStop: streaming ? false : undefined,
  }
  let buffer = ''
  let toolCalls = 0
  function stop(reason: unknown) {
    if (typeof reason === 'string') receipt.stopReason = stopReasons.has(reason) ? reason : 'other'
  }
  function emit(block: unknown, partial?: string) {
    if (object(block) && block.type === 'text' && typeof block.text === 'string' && block.text)
      receipt.text = true
    if (
      !object(block) ||
      block.type !== 'tool_use' ||
      typeof block.id !== 'string' ||
      typeof block.name !== 'string'
    )
      return
    const input = partial === undefined ? block.input : json(partial)
    if (partial !== undefined && input === undefined) {
      receipt.incompleteTools++
      return
    }
    toolCalls++
    calls.push({
      request,
      callId: block.id,
      tool: block.name,
      ...toolArguments(block.name, input),
      elapsedMs: performance.now() - started,
    })
  }
  function event(value: unknown, explicitError: boolean) {
    if (explicitError || (object(value) && value.type === 'error')) {
      const type = object(value) && object(value.error) ? value.error.type : undefined
      receipt.errorType = typeof type === 'string' && errorTypes.has(type) ? type : 'other'
      receipt.failure = 'stream'
      return
    }
    if (!object(value)) {
      receipt.failure ??= 'invalid-response'
      return
    }
    const { index, content_block: block, delta } = value
    if (value.type === 'message_stop') receipt.messageStop = true
    if (value.type === 'message_delta' && object(delta)) stop(delta.stop_reason)
    if (typeof index !== 'number') return
    if (value.type === 'content_block_start' && object(block) && block.type === 'text') emit(block)
    if (
      value.type === 'content_block_delta' &&
      object(delta) &&
      delta.type === 'text_delta' &&
      typeof delta.text === 'string' &&
      delta.text
    )
      receipt.text = true
    if (value.type === 'content_block_start' && object(block) && block.type === 'tool_use') {
      blocks.set(index, { block })
      return
    }
    const active = blocks.get(index)
    if (!active) return
    if (value.type === 'content_block_stop') {
      emit(active.block, active.partial)
      blocks.delete(index)
    } else if (
      value.type === 'content_block_delta' &&
      object(delta) &&
      delta.type === 'input_json_delta' &&
      typeof delta.partial_json === 'string'
    ) {
      active.partial = (active.partial ?? '') + delta.partial_json
    }
  }
  return {
    write(chunk: Uint8Array) {
      buffer += decoder.decode(chunk, { stream: true })
      if (!streaming) return
      const frames = buffer.split(/\r?\n\r?\n/u)
      buffer = frames.pop() ?? ''
      for (const frame of frames) {
        const data = frame
          .split(/\r?\n/u)
          .filter((line) => line.startsWith('data:'))
          .map((line) => line.slice(5))
          .join('\n')
        const error = /^event:\s*error\s*$/mu.test(frame)
        if (data || error) event(json(data), error)
      }
    },
    finish(httpStatus?: number, disconnected = false) {
      receipt.httpStatus = httpStatus
      if (httpStatus !== undefined && (httpStatus < 200 || httpStatus >= 300))
        receipt.failure = 'http'
      else if (disconnected) receipt.failure ??= 'connection'
      else if (streaming) {
        if (!receipt.messageStop) receipt.failure ??= 'incomplete'
      } else {
        const response = json(buffer + decoder.decode())
        if (object(response) && Array.isArray(response.content)) {
          stop(response.stop_reason)
          for (const block of response.content) emit(block)
        } else if (object(response) && response.type === 'error') event(response, true)
        else receipt.failure = 'invalid-response'
      }
      receipt.incompleteTools += blocks.size
      if (receipt.incompleteTools > 0) receipt.failure ??= 'incomplete'
      const kind = toolCalls
        ? 'tool'
        : receipt.failure
          ? 'error'
          : receipt.text
            ? 'text'
            : 'unknown'
      return { response: receipt, toolCalls, kind }
    },
  }
}
