import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { ContentPart, Json, ToolHistory, ToolOutcome } from 'arcanist'

/**
 * The canonical value one adapter tool returns.
 */
export interface CanonicalOutcome {
  readonly execution?: ToolOutcome['execution']
  /** Trusted history metadata for `tool/result.meta.history`, never model content. */
  readonly history?: ToolHistory
  readonly value: Json
  readonly content: readonly ContentPart[]
  readonly advisories: readonly { readonly kind: string; readonly fields: Json }[]
  readonly isError: boolean
}

/** One image content block, as dsh's content vocabulary declares it. */
type ImageBlock = Extract<ContentBlock, { type: 'image' }>

/**
 * Wrap a core outcome; dsh validates this object against `{type:"json"}`.
 *
 * Convert core outcomes into the canonical value dsh validates and renders.
 *
 * The content parts travel whole, attachment reference included: the reference is
 * the attachment store's own identity for bytes it already holds, and dropping
 * its fields here would make the rendered image block name something the store
 * cannot resolve.
 */
export function toCanonical(outcome: ToolOutcome): CanonicalOutcome {
  const ordered = [...outcome.advisories].sort((left, right) => left.order - right.order)
  // A suggestion is a sentence the model reads *and* a fact the caller can act
  // on. The sentence joins the content beside the body; the fact travels in
  // `advisories`. Both come from the same object, so they cannot disagree.
  //
  // The body keeps its exact bytes; every suggestion is its own Markdown block,
  // separated from what precedes it by one blank line. A result with no body —
  // or an empty one — opens with the suggestion instead of a leading blank line.
  const content = [...outcome.content]
  let separated = content.some((part) => part.type === 'attachment' || part.text.length > 0)
  for (const advisory of ordered) {
    const text = advisory.render()
    content.push({ type: 'text' as const, text: separated ? `\n\n${text}` : text })
    separated = true
  }
  return {
    value: outcome.value,
    ...(outcome.execution === undefined ? {} : { execution: outcome.execution }),
    ...(outcome.history === undefined ? {} : { history: outcome.history }),
    content,
    advisories: ordered.map((advisory) => ({ kind: advisory.kind, fields: advisory.fields() })),
    isError: outcome.isError ?? false,
  }
}

/**
 * Model-visible content for a canonical outcome.
 *
 * Adjacent text already carries its own separators. Render one block per run:
 * the provider inserts newlines between blocks, but headless joins them verbatim.
 * An attachment part is the image block the model
 * receives: the bytes were saved once by the deployment's store, so the block
 * carries only that reference. The cast is the one place the two vocabularies
 * meet — the core names the store's reference structurally, and dsh's block
 * wants its own branded type for the same value — and no field is added,
 * dropped, or reordered here.
 *
 * @param value - the canonical outcome a tool returned.
 * @returns the blocks dsh materializes for the model.
 */
export function renderOutcome(value: CanonicalOutcome): ContentBlock[] {
  const blocks: ContentBlock[] = []
  for (const part of value.content) {
    if (part.type === 'attachment') {
      // oxlint-disable-next-line no-unsafe-type-assertion -- The store minted the same attachment reference with dsh's branded identity.
      const attachment = part.attachment as ImageBlock['attachment']
      blocks.push({ type: 'image', attachment })
      continue
    }
    const previous = blocks.at(-1)
    if (previous?.type === 'text') previous.text += part.text
    else blocks.push({ type: 'text', text: part.text })
  }
  return blocks
}
