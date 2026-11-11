import { describe, expect, it, vi } from 'vitest'

import { Bindings, NodeChains, WorkspaceCatalog } from '#arcanist/runtime/bindings'

import type { NodeRegistryPort, RpcPort } from '#arcanist/ports/types'

describe('Bindings.list', () => {
  it('consumes every workspace page before replacing the mirror', async () => {
    const registry: NodeRegistryPort = {
      list: async () => [{ name: 'dev', online: true, nodeId: 'node-d' }],
      info: async () => ({ name: 'dev', online: true, nodeId: 'node-d' }),
      nodeId: () => 'node-d',
    }
    const requests: unknown[] = []
    const rpc: RpcPort = {
      request: vi.fn(async (_node, _method, params, options) => {
        requests.push([params, options])
        const page = requests.length === 1 ? 'a' : 'b'
        return {
          workspaces: [
            {
              name: page,
              path: `/srv/${page}`,
              status: 'running',
              lsp: [],
              mcp: [],
              environment: { direnv: false, status: 'skipped' },
            },
          ],
          ...(page === 'a' ? { next_selector: ['2-2'] } : {}),
        }
      }) as unknown as RpcPort['request'],
    }
    const catalog = new WorkspaceCatalog()
    const bindings = new Bindings(registry, catalog, rpc, new NodeChains())

    const rows = await bindings.list()

    expect(rows.map((row) => row.name)).toEqual(['a', 'b'])
    expect(requests).toEqual([
      [{}, { mirror: false }],
      [{ selector: ['2-2'] }, { mirror: false }],
    ])
    expect(catalog.list('dev')).toEqual([
      { node: 'dev', nodeId: 'node-d', name: 'a', path: '/srv/a' },
      { node: 'dev', nodeId: 'node-d', name: 'b', path: '/srv/b' },
    ])
  })
})
