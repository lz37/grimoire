import { CoreError } from '#arcanist/domain/errors'
import { textProduced } from '#arcanist/render/text'
import { READ_CAPABILITIES } from '#arcanist/selection/capabilities'
import { readItems } from '#arcanist/selection/items'

import type { Json } from '#arcanist/domain/errors'
import type { NodeRegistryPort } from '#arcanist/ports/types'
import type { NodeInfo } from '#arcanist/ports/types'
import type { NodeSource } from '#arcanist/sources/types'

function nodeValue(info: NodeInfo): Json {
  return {
    name: info.name,
    online: info.online,
    ...(info.machine === undefined ? {} : { machine: info.machine }),
    ...(info.nodeId === undefined ? {} : { nodeId: info.nodeId }),
    ...(info.version === undefined ? {} : { version: info.version }),
    ...(info.description === undefined ? {} : { description: info.description }),
    ...(info.agentsRoot === undefined ? {} : { agentsRoot: info.agentsRoot }),
    ...(info.capabilities === undefined ? {} : { capabilities: [...info.capabilities] }),
  }
}

function render(info: NodeInfo): string {
  const state = info.online ? 'online' : 'offline'
  return `${info.name} (${state})${info.machine === undefined ? '' : ` — ${info.machine}`}`
}

/** Node listings and info over the registry projection. */
export function nodeSource(registry: NodeRegistryPort): NodeSource {
  return {
    async list(selector, filter) {
      const nodes = await registry.list()
      const visible = filter === undefined ? nodes : nodes.filter((info) => filter(info.name))
      const page = readItems(visible, selector, READ_CAPABILITIES['node.list'])
      const text = page.items.map(render).join('\n') || '(no nodes)'
      const notes =
        page.nextSelector === undefined
          ? text
          : `${text}\nnext: node { selector: ${JSON.stringify(page.nextSelector)} }`
      return textProduced(
        {
          nodes: page.items.map(nodeValue),
          total: page.total,
          truncated: page.truncated,
          ...(page.nextSelector === undefined ? {} : { next_selector: [...page.nextSelector] }),
        },
        notes,
      )
    },
    async info(name) {
      const info = await registry.info(name)
      if (info === undefined) throw new CoreError('node_unknown', `unknown node ${name}`)
      return textProduced(nodeValue(info), JSON.stringify(nodeValue(info), null, 2))
    },
  }
}
