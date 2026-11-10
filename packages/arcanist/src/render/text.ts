import type { Json } from '#arcanist/domain/errors'
import type { ContentPart } from '#arcanist/tools/outcome'
import type { Produced } from '#arcanist/tools/produced'

/** One text-only result: the value plus the body the model reads. */
export function textProduced(value: Json, text: string): Produced {
  return { value, text }
}

/** Join content parts into one text block, naming any attachment it meets. */
export function textOf(content: readonly ContentPart[]): string {
  return content
    .map((part) => (part.type === 'text' ? part.text : `[attachment ${part.attachment.mediaType}]`))
    .join('\n')
}
