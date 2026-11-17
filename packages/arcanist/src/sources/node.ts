import { CoreError } from '#arcanist/domain/errors'
import { textProduced } from '#arcanist/render/text'
import { READ_CAPABILITIES } from '#arcanist/selection/capabilities'
import { readItems } from '#arcanist/selection/items'
import { readLines } from '#arcanist/selection/lines'

import type { Json } from '#arcanist/domain/errors'
import type { NodeRegistryPort } from '#arcanist/ports/types'
import type { NodeInfo } from '#arcanist/ports/types'
import type { LinePage } from '#arcanist/selection/lines'
import type { NodeSource } from '#arcanist/sources/types'

/** The identity and metadata half of one node: what a selector never pages. */
function identityOf(info: NodeInfo): Record<string, Json> {
  return {
    name: info.name,
    online: info.online,
    ...(info.machine === undefined ? {} : { machine: info.machine }),
    ...(info.nodeId === undefined ? {} : { nodeId: info.nodeId }),
    ...(info.version === undefined ? {} : { version: info.version }),
    ...(info.agentsRoot === undefined ? {} : { agentsRoot: info.agentsRoot }),
    ...(info.capabilities === undefined ? {} : { capabilities: [...info.capabilities] }),
  }
}

/** One node row as the listing reports it: identity plus the whole description. */
function fullNodeValue(info: NodeInfo): Json {
  return {
    ...identityOf(info),
    ...(info.description === undefined ? {} : { description: info.description }),
  }
}

function render(info: NodeInfo): string {
  const state = info.online ? 'online' : 'offline'
  return `${info.name} (${state})${info.machine === undefined ? '' : ` — ${info.machine}`}`
}

/** One description answer: identity complete, plus the page coordinates. */
function infoValue(identity: Record<string, Json>, page: LinePage): Json {
  return {
    ...identity,
    first_line: page.firstLine,
    last_line: page.lastLine,
    total_lines: page.totalLines,
    truncated: page.truncated,
    ...(page.nextSelector === undefined ? {} : { next_selector: [...page.nextSelector] }),
  }
}

/** The page body, plus the public flat call continued when text did not fit. */
function renderPage(page: LinePage, name: string): string {
  const text =
    page.totalLines === 0 ? '(no description)' : page.text.length === 0 ? '(empty page)' : page.text
  if (page.nextSelector === undefined) return text
  const selector = JSON.stringify(page.nextSelector)
  return `${text}\nnext: node_info { target: ${JSON.stringify(`node:${name}`)}, selector: ${selector} }`
}

/**
 * The global virtual node as this host can honestly describe it.
 *
 * The global layer is a text store with no operator prose, so the only real
 * runtime facts are its reserved name and the fact that this host is answering
 * for it. No files are listed and no node metadata is borrowed: the description
 * is empty, and a selector over it is an empty page rather than an invention.
 */
const GLOBAL_IDENTITY: Record<string, Json> = { name: 'global', online: true }
const NO_GLOBAL_DESCRIPTION = ''

/** Node listings and info over the registry projection. */
export function nodeSource(registry: NodeRegistryPort): NodeSource {
  return {
    async names(filter) {
      const nodes = await registry.list()
      const visible = filter === undefined ? nodes : nodes.filter((info) => filter(info.name))
      return visible.map((info) => info.name)
    },

    async list(selector, filter) {
      const nodes = await registry.list()
      const visible = filter === undefined ? nodes : nodes.filter((info) => filter(info.name))
      const page = readItems(visible, selector, READ_CAPABILITIES['node.list'])
      const text = page.items.map(render).join('\n') || '(no nodes)'
      const notes =
        page.nextSelector === undefined
          ? text
          : `${text}\nnext: node_ls { selector: ${JSON.stringify(page.nextSelector)} }`
      return textProduced(
        {
          nodes: page.items.map(fullNodeValue),
          total: page.total,
          truncated: page.truncated,
          ...(page.nextSelector === undefined ? {} : { next_selector: [...page.nextSelector] }),
        },
        notes,
      )
    },
    async info(name, selector) {
      const info = await registry.info(name)
      if (info === undefined) throw new CoreError('node_unknown', `unknown node ${name}`)
      // An absent selector is the legacy whole document; a selector array — even
      // an empty one — is the paged form, so a flat call that omitted the
      // selector still gets the target's default first page and its next.
      if (selector === undefined) {
        const value = fullNodeValue(info)
        return textProduced(value, JSON.stringify(value, null, 2))
      }
      // The registry keeps the node's whole prose, so an offline node pages
      // exactly like an online one and no `node.describe` request comes back.
      const page = readLines(info.description ?? '', selector, READ_CAPABILITIES['node.info'])
      return textProduced(infoValue(identityOf(info), page), renderPage(page, name))
    },
    async global(selector) {
      if (selector === undefined) {
        return textProduced(GLOBAL_IDENTITY, JSON.stringify(GLOBAL_IDENTITY, null, 2))
      }
      const page = readLines(NO_GLOBAL_DESCRIPTION, selector, READ_CAPABILITIES['node.info'])
      return textProduced(infoValue(GLOBAL_IDENTITY, page), renderPage(page, 'global'))
    },
  }
}
