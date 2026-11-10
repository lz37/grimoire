import { CoreError } from '#arcanist/domain/errors'
import type { NodeRegistryPort } from '#arcanist/ports/types'
import type { NodeInfo } from '#arcanist/ports/types'
import { textProduced } from '#arcanist/render/text'
import type { NodeSource } from '#arcanist/sources/types'
import type { Json } from '#arcanist/domain/errors'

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
    async list() {
      const nodes = await registry.list()
      return textProduced(
        { nodes: nodes.map(nodeValue) },
        nodes.map(render).join('\n') || '(no nodes)',
      )
    },
    async info(name) {
      const info = await registry.info(name)
      if (info === undefined) throw new CoreError('node_unknown', `unknown node ${name}`)
      return textProduced(nodeValue(info), JSON.stringify(nodeValue(info), null, 2))
    },
  }
}
