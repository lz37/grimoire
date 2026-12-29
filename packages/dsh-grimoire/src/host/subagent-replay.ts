import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { SessionEvent } from '@deepseek-ai/dsh-session'

const RESPONSE_FIELDS = {
  kind: true,
  version: true,
  api: true,
  provider: true,
  model: true,
  responseModel: true,
  responseId: true,
  providerThinkingLevel: true,
  stopReason: true,
} as const

/** Pi's standard text/tool replay contains identity only. Unknown opaque state is not shareable. */
function publicReplay(value: unknown): boolean {
  if (value === undefined) return true
  if (
    typeof value !== 'object' ||
    value === null ||
    !('response' in value) ||
    !('blocks' in value) ||
    !Object.keys(value).every((key) => key === 'response' || key === 'blocks')
  )
    return false
  const { response, blocks } = value
  if (
    typeof response !== 'object' ||
    response === null ||
    !('kind' in response) ||
    response.kind !== 'pi-ai' ||
    !('version' in response) ||
    response.version !== 2 ||
    !Object.entries(response).every(
      ([key, field]) =>
        key === 'version' || (Object.hasOwn(RESPONSE_FIELDS, key) && typeof field === 'string'),
    ) ||
    !Array.isArray(blocks)
  )
    return false
  return blocks.every(
    (block: unknown) =>
      typeof block === 'object' &&
      block !== null &&
      'type' in block &&
      (block.type === 'text' || block.type === 'tool-call') &&
      Object.keys(block).length === 1,
  )
}

function publicBlock(block: ContentBlock): boolean {
  return (
    block.type === 'text' || (block.type === 'tool-call' && block.name === 'get_default_target')
  )
}

/** Audit the retained stream as well as the rendered assistant message. */
export function publicAssistant({
  message,
  stream,
  interrupted,
}: SessionEvent<'assistant/message'>['data']): boolean {
  if (
    interrupted ||
    !message.content.every(publicBlock) ||
    !publicReplay(message.source.replayState)
  ) {
    return false
  }
  for (const record of stream) {
    switch (record.type) {
      case 'text-chunks':
        break
      case 'tool-call-chunks':
        if (record.name !== undefined && record.name !== 'get_default_target') return false
        break
      case 'chunk': {
        const { chunk } = record
        if (chunk.type === 'usage') break
        if (
          chunk.type === 'block-start' &&
          (chunk.blockType === 'text' || chunk.blockType === 'tool-call')
        )
          break
        if (chunk.type === 'block-end' && publicBlock(chunk.block)) break
        if (
          chunk.type === 'finish' &&
          (chunk.reason.kind === 'stop' || chunk.reason.kind === 'tool-calls') &&
          publicReplay(chunk.replayState)
        )
          break
        return false
      }
      default:
        return false
    }
  }
  return true
}
