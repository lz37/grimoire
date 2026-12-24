import { object } from 'e2e/harness/arguments'

import { sdkFailure, turnReason } from './inference.ts'

type VisibleBlock =
  | { type: 'text'; text: string }
  | { type: 'tool-call'; id: string; name: string; arguments: string }

function visibleContent(content: unknown, allowToolCalls = false): VisibleBlock[] {
  const blocks: VisibleBlock[] = []
  if (!Array.isArray(content)) return blocks
  for (const block of content) {
    if (!object(block)) continue
    if (block.type === 'text' && typeof block.text === 'string') {
      blocks.push({ type: 'text', text: block.text })
    } else if (
      allowToolCalls &&
      block.type === 'tool-call' &&
      typeof block.id === 'string' &&
      typeof block.name === 'string' &&
      typeof block.arguments === 'string'
    ) {
      blocks.push({ type: 'tool-call', id: block.id, name: block.name, arguments: block.arguments })
    }
  }
  return blocks
}

// Only committed visible content belongs in the private transcript, never raw SDK data.
export function transcriptEvent(frame: Record<string, unknown>) {
  const { method, params } = frame
  if (!object(params)) return undefined
  if (method === 'subagent.started' || method === 'subagent.finished') {
    const { parentSessionId, childSessionId } = params
    if (typeof parentSessionId === 'string' && typeof childSessionId === 'string') {
      return { type: method, parentSessionId, childSessionId }
    }
    return undefined
  }
  const { sessionId, event } = params
  if (method !== 'session.event' || typeof sessionId !== 'string' || !object(event))
    return undefined
  const { type, seq, time, surfaceOp, data } = event
  if (!object(data)) return undefined
  const location = {
    sessionId,
    ...(typeof seq === 'number' && { seq }),
    ...(typeof time === 'number' && { time }),
    ...(typeof data.turn === 'number' && { turn: data.turn }),
    ...(typeof data.step === 'number' && { step: data.step }),
  }

  switch (type) {
    case 'user/message': {
      if (surfaceOp !== 'append') return undefined
      const source = object(data.source) ? data.source : undefined
      return {
        ...location,
        type,
        content: visibleContent(data.content),
        ...(typeof source?.kind === 'string' && { sourceKind: source.kind }),
        ...(typeof source?.senderSessionId === 'string' && {
          senderSessionId: source.senderSessionId,
        }),
      }
    }
    case 'assistant/message': {
      const { message } = data
      if (surfaceOp === 'append' && object(message)) {
        return { ...location, type, content: visibleContent(message.content, true) }
      }
      return undefined
    }
    case 'tool/call': {
      const { callId, name, arguments: args } = data
      if (typeof callId === 'string' && typeof name === 'string' && typeof args === 'string') {
        return { ...location, type, callId, name, arguments: args }
      }
      return undefined
    }
    case 'tool/result': {
      const { message } = data
      if (surfaceOp === 'append' && object(message) && typeof message.toolCallId === 'string') {
        return {
          ...location,
          type,
          callId: message.toolCallId,
          isError: message.isError === true,
          content: visibleContent(message.content),
        }
      }
      return undefined
    }
    case 'turn/start':
      return { ...location, type }
    case 'turn/end': {
      const details = object(data.reason) ? data.reason : undefined
      const reason = turnReason(details?.kind)
      const failure = reason === 'error' ? sdkFailure(details?.error) : undefined
      return failure
        ? { ...location, type, reason, sdkFailure: failure }
        : { ...location, type, reason }
    }
    default:
      return undefined
  }
}
