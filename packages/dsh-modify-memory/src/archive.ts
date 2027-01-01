import { SessionLogOffset } from '@deepseek-ai/dsh-session'
import { defineTool } from '@deepseek-ai/dsh-tools'

import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'

const pageSize = 4096
export const HISTORY_TOOL = 'read_history'

export function historyRef(seq: number): string {
  return 'read_history({"seq":' + seq + '})'
}

export function archiveText(event: SessionEvent): string | undefined {
  if (event.type === 'tool/result') {
    const blocks = event.data.message.content
    const lines = blocks.filter((block) => block.type === 'text').map((block) => block.text)
    return lines.length ? lines.join('\n') : undefined
  }
  if (event.type === 'assistant/message') {
    const visible = event.data.message.content.flatMap((block) => {
      if (block.type === 'text') return [block.text]
      if (block.type === 'tool-call')
        return [JSON.stringify({ id: block.id, name: block.name, arguments: block.arguments })]
      return []
    })
    if (visible.length) return visible.join('\n')
  }
  return undefined
}

/** The current branch's own event log is the archive. Never open a caller-supplied session. */
export async function historyPage(session: Session, seq: number, offset = 0): Promise<string> {
  if (
    !Number.isSafeInteger(seq) ||
    seq < 0 ||
    seq >= session.seq ||
    !Number.isSafeInteger(offset) ||
    offset < 0
  )
    throw new Error('History reference is outside this branch')
  const [event] = await session.readEvents(SessionLogOffset(seq), SessionLogOffset(seq + 1))
  if (!event || event.surfaceOp !== 'append') throw new Error('History source is unavailable')
  const text = archiveText(event)
  if (text === undefined || offset > text.length)
    throw new Error('No recoverable page at this offset')
  let end = Math.min(offset + pageSize, text.length)
  if (end < text.length && /[\uD800-\uDBFF]/u.test(text.charAt(end - 1))) end--
  const next =
    end < text.length ? '\nNext: read_history(' + JSON.stringify({ seq, offset: end }) + ')' : ''
  return text.slice(offset, end) + next
}

export const historyTool = defineTool({
  name: HISTORY_TOOL,
  host: 'independent',
  description:
    'Recover original tool output or call arguments from this branch. Use a history reference and the next page offset it returns.',
  parameters: { seq: { type: 'integer', required: true }, offset: { type: 'integer' } },
  output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
  async execute({ seq, offset }, exec) {
    if (!exec.agent) throw new Error('An active session is required')
    return historyPage(exec.agent.session, seq, offset)
  },
})
