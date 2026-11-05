import type { Json } from '#arcanist/domain/errors'
import type { ContentPart, ToolOutcome } from '#arcanist/tools/outcome'

/** One text-only outcome. */
export function textOutcome(value: Json, text: string): ToolOutcome {
  return { value, content: [{ type: 'text', text }] }
}

/** Join content parts into one text block, naming any attachment it meets. */
export function textOf(content: readonly ContentPart[]): string {
  return content
    .map((part) => (part.type === 'text' ? part.text : `[attachment ${part.attachment.mediaType}]`))
    .join('\n')
}
