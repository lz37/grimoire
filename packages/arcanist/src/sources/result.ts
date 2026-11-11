import { METHOD_RESULT_LIST, METHOD_RESULT_READ } from 'sigil'

import { textProduced } from '#arcanist/render/text'

import type { ResultListResult, ResultReadResult } from 'sigil'

import type { RpcPort } from '#arcanist/ports/types'
import type { ResultSource } from '#arcanist/sources/types'
import type { Produced } from '#arcanist/tools/produced'

/** One stored result as one line: what it costs to read is the line count. */
function renderResult(result: ResultListResult['results'][number]): string {
  const state = result.closed ? 'closed' : 'running'
  return `${result.id} (${state}, ${result.lines} lines, ${result.bytes} B)`
}

/** The page plus the facts a caller needs to decide whether to read on. */
function renderPage(page: ResultReadResult, node: string, id: string): string {
  const notes: string[] = []
  if (page.truncated) {
    notes.push('the page stopped at its byte budget')
  }
  if (page.facts.head_dropped) {
    notes.push(`the head was dropped; this result starts at line ${page.first_line}`)
  }
  if (page.facts.partial_first_line) {
    notes.push('the first line is only its tail')
  }
  if (page.next_selector !== undefined) {
    notes.push(
      `next: result { node: "${node}", id: "${id}", selector: ${JSON.stringify(page.next_selector)} }`,
    )
  }
  if (page.facts.incomplete_reason !== undefined) {
    notes.push(`incomplete (${page.facts.incomplete_reason})`)
  }
  return notes.length === 0 ? page.text : `${page.text}\n${notes.join('\n')}`
}

/**
 * Stored results on one node.
 *
 * The node owns the bytes and the numbering: this source forwards an id, a
 * selector and a budget, and renders what came back. It never slices, never
 * caches and never parses a selector — that is the whole point of the node's read
 * view.
 */
export function resultSource(rpc: RpcPort): ResultSource {
  return {
    async list(scope, selector) {
      const result = await rpc.request<ResultListResult>(
        scope.node,
        METHOD_RESULT_LIST,
        selector === undefined ? {} : { selector },
      )
      const text = result.results.map(renderResult).join('\n') || '(no results)'
      const notes =
        result.next_selector === undefined
          ? text
          : `${text}\nnext: result { node: "${scope.node}", selector: ${JSON.stringify(result.next_selector)} }`
      return textProduced(result, notes)
    },

    async read(scope, id, input): Promise<Produced> {
      const page = await rpc.request<ResultReadResult>(scope.node, METHOD_RESULT_READ, {
        id,
        ...(input.selector === undefined ? {} : { selector: input.selector }),
        ...(input.maxBytes === undefined ? {} : { max_bytes: input.maxBytes }),
      })
      return textProduced(page, renderPage(page, scope.node, id))
    },
  }
}
