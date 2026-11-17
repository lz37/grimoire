import { METHOD_RESULT_LIST, METHOD_RESULT_READ } from 'sigil'

import { CoreError } from '#arcanist/domain/errors'
import { formatTarget } from '#arcanist/domain/target'
import { textProduced } from '#arcanist/render/text'

import type { ResultListResult, ResultReadResult } from 'sigil'

import type { HostResultPort, RpcPort } from '#arcanist/ports/types'
import type {
  HostResultPlace,
  ResultPlace,
  ResultSource,
  ToolSurface,
} from '#arcanist/sources/types'
import type { Produced } from '#arcanist/tools/produced'

/** One stored result as one line: what it costs to read is the line count. */
function renderResult(result: ResultListResult['results'][number]): string {
  const state = result.closed ? 'closed' : 'running'
  return `${result.id} (${state}, ${result.lines} lines, ${result.bytes} B)`
}

/** Whether one place names the host's own store rather than a node's. */
function isHostPlace(place: ResultPlace): place is HostResultPlace {
  return 'kind' in place && place.kind === 'global'
}

/**
 * The canonical target spelling a continuation hint must hand back.
 *
 * The hint repeats the address the caller already used, so a workspace stays a
 * workspace (`ws:<name>`) even though its node answered, and the host store
 * stays `global`.
 */
function placeTarget(place: ResultPlace): string {
  if (isHostPlace(place)) return formatTarget({ kind: 'global' })
  if (place.workspace === undefined) return formatTarget({ kind: 'node', node: place.node })
  return formatTarget({ kind: 'workspace', workspace: place.workspace })
}

/** The tool family and address a continuation must use on this caller's surface. */
export function continuationAddress(place: ResultPlace, surface: ToolSurface) {
  const flat = surface === 'flat' || isHostPlace(place)
  const address = flat
    ? `target: ${JSON.stringify(placeTarget(place))}`
    : place.workspace === undefined
      ? `node: ${JSON.stringify(place.node)}`
      : `node: ${JSON.stringify(place.node)}, workspace: ${JSON.stringify(place.workspace)}`
  return { flat, address }
}

/**
 * One result-read continuation. Global results exist only on the flat surface;
 * grouped node/workspace calls keep separate `node` / `workspace` fields.
 */
export function resultReadContinuation(
  place: ResultPlace,
  surface: ToolSurface,
  id: string,
  selector: readonly string[],
): string {
  const { flat, address } = continuationAddress(place, surface)
  return `${flat ? 'result_read' : 'result'} { ${address}, id: ${JSON.stringify(id)}, selector: ${JSON.stringify(selector)} }`
}

/** The page plus the facts a caller needs to decide whether to read on. */
function renderPage(
  page: ResultReadResult,
  place: ResultPlace,
  id: string,
  surface: ToolSurface,
): string {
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
    notes.push(`next: ${resultReadContinuation(place, surface, id, page.next_selector)}`)
  }
  if (page.facts.incomplete_reason !== undefined) {
    notes.push(`incomplete (${page.facts.incomplete_reason})`)
  }
  return notes.length === 0 ? page.text : `${page.text}\n${notes.join('\n')}`
}

/**
 * Stored execution results, read from whichever provider holds them.
 *
 * A node or workspace place keeps the node's own provider: this source forwards
 * an id, a selector and a budget, and renders what came back. The host place
 * asks the deployment's host provider the same question, with the calling
 * Agent's id, so ownership is explicit rather than inferred from the target.
 * Neither path slices, caches or parses a selector, and neither ever falls back
 * to the other: a deployment with no host provider refuses `global` instead of
 * reading a node or a global file.
 */
export function resultSource(rpc: RpcPort, agentId: string, host?: HostResultPort): ResultSource {
  const hostProvider = (): HostResultPort => {
    if (host === undefined) {
      throw new CoreError('gone', 'no host result provider is mounted', {
        reason: 'result_unavailable',
      })
    }
    return host
  }

  return {
    async list(place, selector, surface = 'grouped') {
      const result = isHostPlace(place)
        ? await hostProvider().list(agentId, selector)
        : await rpc.request<ResultListResult>(
            place.node,
            METHOD_RESULT_LIST,
            selector === undefined ? {} : { selector },
          )
      const text = result.results.map(renderResult).join('\n') || '(no results)'
      if (result.next_selector === undefined) return textProduced(result, text)
      const { flat, address } = continuationAddress(place, surface)
      const continuation = `${flat ? 'result_ls' : 'result'} { ${address}, selector: ${JSON.stringify(result.next_selector)} }`
      return textProduced(result, `${text}\nnext: ${continuation}`)
    },

    async read(place, id, input, surface = 'grouped'): Promise<Produced> {
      const page = isHostPlace(place)
        ? await hostProvider().read(agentId, id, input)
        : await rpc.request<ResultReadResult>(place.node, METHOD_RESULT_READ, {
            id,
            ...(input.selector === undefined ? {} : { selector: input.selector }),
            ...(input.maxBytes === undefined ? {} : { max_bytes: input.maxBytes }),
          })
      return textProduced(page, renderPage(page, place, id, surface))
    },
  }
}
