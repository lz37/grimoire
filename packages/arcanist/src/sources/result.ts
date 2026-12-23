import { METHOD_RESULT_LIST, METHOD_RESULT_READ } from 'sigil'

import { CoreError } from '#arcanist/domain/errors'
import { formatTarget } from '#arcanist/domain/target'
import { textProduced } from '#arcanist/render/text'

import type { ResultListResult, ResultReadResult } from 'sigil'

import type { HostResultPort, RpcPort } from '#arcanist/ports/types'
import type { HostResultPlace, ResultPlace, ResultSource } from '#arcanist/sources/types'
import type { Produced } from '#arcanist/tools/produced'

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
export function placeTarget(place: ResultPlace): string {
  if (isHostPlace(place)) return formatTarget({ kind: 'global' })
  if (place.workspace === undefined) return formatTarget({ kind: 'node', node: place.node })
  return formatTarget({ kind: 'workspace', workspace: place.workspace })
}

/** The `target: "..."` address a continuation hint hands back. */
export function continuationAddress(place: ResultPlace): string {
  return `target: ${JSON.stringify(placeTarget(place))}`
}

/** The initial window for command output and dynamic MCP answers. */
export function storedTail(id: string, lines: number) {
  return { id, selector: [lines > 200 ? '-200' : `1-${Math.max(lines, 1)}`] }
}

/** Format exactly the read address handed to programmatic callers. */
export function storedHint(
  target: string,
  stored: { id: string; selector: readonly string[] },
): string {
  return `result_read { target: ${JSON.stringify(target)}, id: ${JSON.stringify(stored.id)}, selector: ${JSON.stringify(stored.selector)} }`
}

/** One `result_read` continuation for the same place. */
export function resultReadContinuation(
  place: ResultPlace,
  id: string,
  selector: readonly string[],
): string {
  return storedHint(placeTarget(place), { id, selector })
}

/** The page plus the facts a caller needs to decide whether to read on. */
function renderPage(page: ResultReadResult, place: ResultPlace, id: string): string {
  const notes: string[] = []
  if (page.facts.head_dropped) {
    notes.push(`the head was dropped; this result starts at line ${page.first_line}`)
  }
  if (page.facts.partial_first_line) {
    notes.push('the first line is only its tail')
  }
  if (page.next_selector !== undefined) {
    notes.push(`next: ${resultReadContinuation(place, id, page.next_selector)}`)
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
 * the workspace as well as the id or selector. A listing's body is the
 * provider's page as it came — the shared renderer decides the rows, their order
 * and the page coordinates, so the only thing added here is the continuation
 * envelope. The host place asks the deployment's host provider the same question,
 * with the calling Agent's id, so ownership is explicit rather than inferred from
 * the target. Neither path slices, caches or parses a selector, and neither ever
 * falls back to the other: a deployment with no host provider refuses `global`
 * instead of reading a node or a global file.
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
    async list(place, selector) {
      const result = isHostPlace(place)
        ? await hostProvider().list(agentId, selector)
        : await rpc.request<ResultListResult>(place.node, METHOD_RESULT_LIST, {
            ...(place.workspace === undefined ? {} : { workspace: place.workspace }),
            ...(selector === undefined ? {} : { selector }),
          })
      // The body is the shared renderer's page as it came: the rows, their order
      // and the page coordinates are decided once, so a node and the host store
      // read the same catalogue the same way.
      const text = result.page.text
      if (result.page.next_selector === undefined) return textProduced(result, text)
      const continuation = `result_ls { ${continuationAddress(place)}, selector: ${JSON.stringify(result.page.next_selector)} }`
      return textProduced(result, `${text}\nnext: ${continuation}`)
    },

    async read(place, id, input): Promise<Produced> {
      const page = isHostPlace(place)
        ? await hostProvider().read(agentId, id, input)
        : await rpc.request<ResultReadResult>(place.node, METHOD_RESULT_READ, {
            id,
            ...(place.workspace === undefined ? {} : { workspace: place.workspace }),
            ...(input.selector === undefined ? {} : { selector: input.selector }),
          })
      return textProduced(page, renderPage(page, place, id))
    },
  }
}
