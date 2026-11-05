/** Convert core outcomes into the canonical value dsh validates and renders. */
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { ContentPart, Json, ToolOutcome } from 'arcanist'

/** The canonical value one adapter tool returns. */
export interface CanonicalOutcome {
  readonly value: Json
  readonly content: readonly ContentPart[]
  readonly isError: boolean
}

/** Wrap a core outcome; dsh validates this object against `{type:"json"}`. */
export function toCanonical(outcome: ToolOutcome): CanonicalOutcome {
  return {
    value: outcome.value,
    content: [...outcome.content],
    isError: outcome.isError ?? false,
  }
}

/** Model-visible content for a canonical outcome. */
export function renderOutcome(value: CanonicalOutcome): ContentBlock[] {
  return value.content.map((part) =>
    part.type === 'text'
      ? { type: 'text', text: part.text }
      : { type: 'text', text: `[attachment ${part.mediaType}, ${part.bytes} bytes]` },
  )
}
