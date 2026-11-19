import type { ReadPage } from 'sigil'

import type { Json } from '#arcanist/domain/errors'
import type { ContentPart } from '#arcanist/tools/outcome'
import type { Produced } from '#arcanist/tools/produced'

/** One text-only result: the value plus the body the model reads. */
export function textProduced(value: Json, text: string): Produced {
  return { value, text }
}

/**
 * The one page field a continuation hint reads.
 *
 * Structural on purpose: a node answer and a host-local core page spell the
 * same field, and a consumer's own page type need not restate the whole wire
 * record to be continued.
 */
interface ContinuablePage {
  readonly next_selector?: readonly string[]
}

/**
 * The copyable continuation of one page, or nothing when the selector served it
 * whole.
 *
 * The hint names the tool and every parameter the call used, so replaying it
 * with the page's own `next_selector` reads the same document: a directory
 * keeps the path it was read with, a node description keeps its target, and a
 * workspace listing keeps the node it was narrowed to.
 */
export function continuation(
  page: ContinuablePage,
  tool: string,
  params: Record<string, unknown>,
): string | undefined {
  if (page.next_selector === undefined) return undefined
  const fields = Object.entries({ ...params, selector: [...page.next_selector] })
    .map(([key, value]) => `${key}: ${JSON.stringify(value)}`)
    .join(', ')
  return `next: ${tool} { ${fields} }`
}

/** The page body plus its continuation line, when there is one. */
export function pageText(page: { readonly text: string }, next: string | undefined): string {
  return next === undefined ? page.text : `${page.text}\n${next}`
}

/**
 * One page's own coordinates, in the spelling the wire carries.
 *
 * A generated listing publishes the page's line address and continuation as
 * fields next to the rows it served; the text stays in the model-facing body.
 */
export function pageFields(page: ReadPage): Record<string, Json> {
  return {
    first_line: page.first_line,
    last_line: page.last_line,
    total_lines: page.total_lines,
    truncated: page.truncated,
    ...(page.next_selector === undefined ? {} : { next_selector: [...page.next_selector] }),
  }
}

/** Join content parts into one text block, naming any attachment it meets. */
export function textOf(content: readonly ContentPart[]): string {
  return content
    .map((part) => (part.type === 'text' ? part.text : `[attachment ${part.attachment.mediaType}]`))
    .join('\n')
}
