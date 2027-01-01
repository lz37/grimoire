import { describe, expect, it, vi } from 'vitest'

import { lspPort, mcpPort } from '#arcanist/runtime/fanout'

import { rpcFixture } from '../support/rpc.js'

import type { BindingPort, RpcPort, WorkspaceSummary } from '#arcanist/ports/types'

const WORKSPACES: WorkspaceSummary[] = [
  { node: 'alpha', name: 'one', path: '/one', status: 'open', lifecycle: 'open', holderCount: 1 },
  { node: 'beta', name: 'two', path: '/two', status: 'open', lifecycle: 'open', holderCount: 1 },
]

function bindings(): BindingPort {
  return {
    nodesFor: () => [],
    locate: () => ({ kind: 'unknown' }),
    root: () => '',
    list: async () => WORKSPACES,
    bind: async () => {
      throw new Error('unused')
    },
    unbind: async () => {
      throw new Error('unused')
    },
  }
}

function rpc(onCall: (node: string, method: string, params: unknown) => unknown): RpcPort {
  return rpcFixture((node, method, params) => onCall(node, method, params))
}

/** The one catalog page a node or host answer always carries. */
const catalogPage = (total: number) => ({
  text: '1:| Server | Tool | Description |',
  first_line: 1,
  last_line: 1,
  total_lines: total,
  truncated: false,
})

describe('MCP fan-out', () => {
  it('lists each workspace and truncates at the configured budget', async () => {
    const calls: string[] = []
    const source = mcpPort(
      rpc((node, method, params) => {
        calls.push(`${node}:${method}:${JSON.stringify(params)}`)
        return {
          servers: [{ server: `s-${node}`, tools: [{ name: 'echo' }], total: 1 }],
          page: catalogPage(3),
        }
      }),
      bindings(),
      { maxWorkspaces: 1, concurrency: 1 },
    )
    const outcome = await source.list(undefined)
    expect(outcome.value).toMatchObject({
      total: 2,
      truncated: true,
      workspaces: [{ node: 'alpha', workspace: 'one' }],
      servers: [{ node: 'alpha', workspace: 'one', server: 's-alpha', tools: ['echo'] }],
      errors: [],
    })
    expect(calls).toEqual(['alpha:mcp.list:{"workspace":"one"}'])
  })

  it('rejects a scope-less MCP list selector', async () => {
    const source = mcpPort(
      rpc(() => ({})),
      bindings(),
    )
    await expect(source.list(undefined, 'e2e', ['1-32'])).rejects.toMatchObject({
      code: 'target_required',
    })
  })

  it('forwards a scoped selector to the MCP source', async () => {
    const calls: unknown[] = []
    const page = {
      text: '1:| Server | Tool | Description |\n2:| --- | --- | --- |\n3:| e2e | tool-33 | Synthetic tool |',
      first_line: 1,
      last_line: 3,
      total_lines: 42,
      truncated: true,
      next_selector: ['folded:4-43'],
    }
    const source = mcpPort(
      rpc((_node, _method, params) => {
        calls.push(params)
        return {
          servers: [{ server: 'e2e', tools: [{ name: 'tool-33' }], total: 40 }],
          page,
        }
      }),
      bindings(),
    )
    const outcome = await source.list(
      { node: 'alpha', workspace: 'one', root: '/one' },
      undefined,
      ['folded:1-3'],
    )
    // A selector pages the one catalog document, so it names no single server.
    expect(calls).toEqual([{ workspace: 'one', selector: ['folded:1-3'] }])
    expect(outcome.value).toMatchObject({ servers: [{ server: 'e2e', total: 40 }], page })
  })

  it('keeps target continuation spelling for a paginated scoped catalog', async () => {
    const page = {
      text: '1:| Server | Tool | Description |',
      first_line: 1,
      last_line: 1,
      total_lines: 42,
      truncated: true,
      next_selector: ['folded:2-3'],
    }
    const source = mcpPort(
      rpc(() => ({
        servers: [{ server: 'e2e', tools: [{ name: 'tool-1' }], total: 40 }],
        page,
      })),
      bindings(),
    )
    const workspace = await source.list({ node: 'alpha', workspace: 'one', root: '/one' }, 'e2e')
    expect(workspace.text).toContain(
      'next: mcp_ls { target: "ws:one", server: "e2e", selector: ["folded:2-3"] }',
    )
    expect(workspace.text).not.toContain('action: "list"')

    const node = await source.list({ node: 'beta', root: '/two' }, 'e2e')
    expect(node.text).toContain(
      'next: mcp_ls { target: "node:beta", server: "e2e", selector: ["folded:2-3"] }',
    )
  })

  it('keeps the host plane out of the scope-less fan-out', async () => {
    const hostList = vi.fn(async () => ({ servers: [], page: catalogPage(1) }))
    const calls: string[] = []
    const source = mcpPort(
      rpc((node, method) => {
        calls.push(`${node}:${method}`)
        return { servers: [], page: catalogPage(1) }
      }),
      bindings(),
      { maxWorkspaces: 1, concurrency: 1 },
      {
        list: hostList,
        call: vi.fn(),
        resources: vi.fn(),
        resource: vi.fn(),
        describe: vi.fn(),
        reload: vi.fn(),
      },
    )

    await source.hostList('files', ['1-32'])
    expect(hostList.mock.calls).toEqual([['files', ['1-32']]])
    expect(calls).toEqual([])

    await source.list(undefined)
    expect(calls).toEqual(['alpha:mcp.list'])
    expect(hostList.mock.calls).toHaveLength(1)
  })

  it('keeps a failed workspace as one error row', async () => {
    const source = mcpPort(
      rpc((node) => {
        if (node === 'alpha') throw new Error('offline')
        return {
          servers: [{ server: 's-beta', tools: [{ name: 'read' }], total: 1 }],
          page: catalogPage(3),
        }
      }),
      bindings(),
      { maxWorkspaces: 2, concurrency: 2 },
    )
    const outcome = await source.list(undefined)
    expect(outcome.value).toMatchObject({
      total: 2,
      truncated: false,
      errors: [{ node: 'alpha', workspace: 'one', error: 'offline' }],
      servers: [{ node: 'beta', workspace: 'two', server: 's-beta', tools: ['read'] }],
    })
  })
})

describe('LSP fan-out', () => {
  it('rejects a selector without one workspace', async () => {
    const source = lspPort(
      rpc(() => ({})),
      bindings(),
    )
    await expect(source.list(undefined, ['1-2'])).rejects.toMatchObject({
      code: 'target_required',
    })
  })

  it('forwards a scoped selector to the scoped source', async () => {
    // The scoped listing is the node's own rendered server table, so the node
    // answers `workspace.status` with the `lsp` view and the page it laid out.
    const page = {
      text: '| Server | Status |\n| --- | --- |\n| alpha | ready |',
      first_line: 1,
      last_line: 3,
      total_lines: 3,
      truncated: false,
    }
    const calls: unknown[] = []
    const source = lspPort(
      rpc((node, method, params) => {
        calls.push([node, method, params])
        return {
          name: 'one',
          path: '/one',
          status: 'open',
          mcp: [],
          lsp: [{ server: 'alpha', status: 'ready' }],
          page,
        }
      }),
      bindings(),
    )
    const outcome = await source.list({ node: 'alpha', workspace: 'one', root: '/one' }, [
      'folded:1-3',
    ])
    expect(calls).toEqual([
      ['alpha', 'workspace.status', { name: 'one', view: 'lsp', selector: ['folded:1-3'] }],
    ])
    expect(outcome.value).toMatchObject({
      lsp: [{ server: 'alpha', status: 'ready' }],
      page,
    })
    expect(outcome.text).toBe(page.text)
  })

  it('reads workspace.status for each workspace and names the server', async () => {
    const source = lspPort(
      rpc((node, method) => {
        expect(method).toBe('workspace.status')
        return {
          name: node,
          path: `/${node}`,
          status: 'open',
          mcp: [],
          lsp: [{ server: `lsp-${node}`, status: 'ready' }],
        }
      }),
      bindings(),
      { maxWorkspaces: 2, concurrency: 1 },
    )
    const outcome = await source.list(undefined)
    expect(outcome.value).toMatchObject({
      total: 2,
      truncated: false,
      servers: [
        { node: 'alpha', workspace: 'one', server: 'lsp-alpha', status: 'ready' },
        { node: 'beta', workspace: 'two', server: 'lsp-beta', status: 'ready' },
      ],
      errors: [],
    })
  })
})
