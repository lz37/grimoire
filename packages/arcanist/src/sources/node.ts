import { CoreError } from '#arcanist/domain/errors'
import { formatTarget } from '#arcanist/domain/target'
import { continuation, pageFields, pageText, textProduced } from '#arcanist/render/text'
import { readNodeCatalog, readNodeDetail } from '#arcanist/selection/core'

import type { Json } from '#arcanist/domain/errors'
import type { NodeInfo, NodeRegistryPort } from '#arcanist/ports/types'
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

/** The copyable target for one registry alias; `global` stays reserved. */
function nodeTarget(name: string): string {
  return name === 'global'
    ? formatTarget({ kind: 'global' })
    : formatTarget({ kind: 'node', node: name })
}

/** One node row as the listing reports it: copyable target, identity and the whole description. */
function fullNodeValue(info: NodeInfo): Json {
  return {
    target: nodeTarget(info.name),
    ...identityOf(info),
    ...(info.description === undefined ? {} : { description: info.description }),
  }
}

/**
 * The global virtual node as this host can honestly describe it.
 *
 * The global layer is a text store with no operator prose, so the only real
 * runtime facts are its reserved name and the fact that this host is answering
 * for it. No files are listed and no node metadata is borrowed: the shared
 * renderer lays out that identity and nothing else.
 */
const GLOBAL_NODE: NodeInfo = { name: 'global', online: true }

/**
 * Node listings and info over the registry projection.
 *
 * Both listings are laid out and paged by the shared core — the same renderer a
 * node uses — so this side only gathers the complete facts, applies the caller's
 * permission predicate before rendering, and projects the rows the page served.
 */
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
      const { page, indices } = readNodeCatalog(visible, selector)
      return textProduced(
        {
          nodes: indices.map((index) => fullNodeValue(visible[index])),
          total: visible.length,
          ...pageFields(page),
        },
        pageText(page, continuation(page, 'node_ls', {})),
      )
    },

    async info(name, selector) {
      const info = await registry.info(name)
      if (info === undefined) throw new CoreError('node_unknown', `unknown node ${name}`)
      // Identity and description are one document, paged once: an absent
      // selector is the default first window, never a separate whole-record
      // answer, and the registry keeps the whole prose for an offline node too.
      const page = readNodeDetail(info, selector)
      const target = formatTarget({ kind: 'node', node: name })
      return textProduced(
        {
          ...identityOf(info),
          ...(info.defaultWorkdir === undefined ? {} : { default_workdir: info.defaultWorkdir }),
          ...(info.shells === undefined ? {} : { shells: [...info.shells] }),
          ...(info.shellLimits ? { shell_limits: info.shellLimits } : {}),
          ...pageFields(page),
        },
        pageText(page, continuation(page, 'node_info', { target })),
      )
    },

    async global(selector) {
      // The synthetic global node has no registry row, so it is described with
      // the same renderer and the same whole-document page as a real node: its
      // identity is the document, and its exact target stays `global`.
      const page = readNodeDetail(GLOBAL_NODE, selector)
      return textProduced(
        { ...identityOf(GLOBAL_NODE), ...pageFields(page) },
        pageText(
          page,
          continuation(page, 'node_info', { target: formatTarget({ kind: 'global' }) }),
        ),
      )
    },
  }
}
