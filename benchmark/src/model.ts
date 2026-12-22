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

// Observe the actual response, never the tool history echoed in later requests.
// Only a closed, parseable input block is evidence. A truncated delta must not
// turn the initial streaming placeholder into evidence for an empty object.
export function modelResponse(request: number, streaming: boolean, calls: ProviderCall[]) {
  const started = performance.now()
  const blocks = new Map<number, { block: Record<string, unknown>; partial?: string }>()
  const decoder = new TextDecoder()
  let buffer = ''
  function emit(block: unknown, partial?: string) {
    if (
      !object(block) ||
      block.type !== 'tool_use' ||
      typeof block.id !== 'string' ||
      typeof block.name !== 'string'
    )
      return
    const input = partial === undefined ? block.input : json(partial)
    if (partial !== undefined && input === undefined) return
    calls.push({
      request,
      callId: block.id,
      tool: block.name,
      ...toolArguments(block.name, input),
      elapsedMs: performance.now() - started,
    })
  }
  function event(value: unknown) {
    if (!object(value) || typeof value.index !== 'number') return
    const { index, content_block: block, delta } = value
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
        if (data) event(json(data))
      }
    },
    finish() {
      if (streaming) return
      const response = json(buffer + decoder.decode())
      if (object(response) && Array.isArray(response.content))
        for (const block of response.content) emit(block)
    },
  }
}
