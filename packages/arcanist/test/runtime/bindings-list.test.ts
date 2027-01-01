import { describe, expect, it } from 'vitest'

import { Bindings, NodeChains, WorkspaceCatalog } from '#arcanist/runtime/bindings'

import { rpcFixture } from '../support/rpc.js'

import type { NodeRegistryPort } from '#arcanist/ports/types'

describe('Bindings.list', () => {
  it('replaces the mirror from one complete listing', async () => {
    const registry: NodeRegistryPort = {
      list: async () => [{ name: 'dev', online: true, nodeId: 'node-d' }],
      info: async () => ({ name: 'dev', online: true, nodeId: 'node-d' }),
      nodeId: () => 'node-d',
    }
    const requests: unknown[] = []
    const rpc = rpcFixture((_node, _method, params, options) => {
      requests.push([params, options])
      return {
        workspaces: ['a', 'b', 'c'].map((name) => ({
          name,
          path: `/srv/${name}`,
          status: 'running',
          lsp: [],
          mcp: [],
          environment: { source: 'native', direnv: false, status: 'skipped' },
        })),
      }
    })
    const catalog = new WorkspaceCatalog()
    const bindings = new Bindings(registry, catalog, rpc, new NodeChains())

    const rows = await bindings.list()

    expect(rows.map((row) => row.name)).toEqual(['a', 'b', 'c'])
    // One empty-params call: the node answers facts, the host pages the document.
    expect(requests).toEqual([[{}, { mirror: false }]])
    expect(catalog.list('dev')).toEqual([
      { node: 'dev', nodeId: 'node-d', name: 'a', path: '/srv/a' },
      { node: 'dev', nodeId: 'node-d', name: 'b', path: '/srv/b' },
      { node: 'dev', nodeId: 'node-d', name: 'c', path: '/srv/c' },
    ])
  })
})
