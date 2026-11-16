import { describe, expect, it, vi } from 'vitest'

import { globalSource } from '#arcanist/sources/global'
import { lspSource } from '#arcanist/sources/lsp'
import { nodeSource } from '#arcanist/sources/node'
import { resultSource } from '#arcanist/sources/result'
import { workspaceSource } from '#arcanist/sources/workspace'

import type {
  BindingPort,
  GlobalStorePort,
  NodeRegistryPort,
  RpcPort,
  WorkspaceSummary,
} from '#arcanist/ports/types'

describe('node source', () => {
  it('lists and describes nodes', async () => {
    const registry: NodeRegistryPort = {
      list: async () => [{ name: 'dev', online: true, machine: 'desk' }],
      info: async (name) => (name === 'dev' ? { name, online: true, machine: 'desk' } : undefined),
      nodeId: (name) => (name === 'dev' ? 'node-dev' : undefined),
    }
    const source = nodeSource(registry)

    const list = await source.list()
    expect(list.text).toBe('dev (online) — desk')

    const info = await source.info('dev')
    expect(JSON.parse(info.text as string)).toMatchObject({
      name: 'dev',
      online: true,
    })

    await expect(source.info('missing')).rejects.toMatchObject({ code: 'node_unknown' })
  })

  it('continues after the default node window', async () => {
    const rows = Array.from({ length: 301 }, (_, index) => ({
      name: `n${String(index + 1).padStart(3, '0')}`,
      online: true,
    }))
    const source = nodeSource({
      list: async () => rows,
      info: async () => undefined,
      nodeId: () => undefined,
    })
    const outcome = await source.list()
    expect(outcome.value).toMatchObject({
      total: 301,
      truncated: true,
      next_selector: ['301-301'],
    })
    expect(outcome.text).toContain('next: node { selector: ["301-301"] }')
  })
})

describe('workspace source', () => {
  const summary: WorkspaceSummary = {
    node: 'dev',
    name: 'proj',
    path: '/home/dev/proj',
    status: 'stopped',
  }

  const bindings: BindingPort = {
    nodesFor: () => ['dev'],
    root: () => '/home/dev/proj',
    list: async () => [summary],
    bind: async () => summary,
    unbind: vi.fn(async () => {}),
  }

  it('lists, opens, closes, reloads, and reports status', async () => {
    const wire = {
      name: 'proj',
      path: '/home/dev/proj',
      status: 'stopped',
      mcp: [{ server: 'full', status: 'stopped' }],
      lsp: [{ server: 'tsgo', status: 'running' }],
    }
    const request = vi.fn(async (_node: string, method: string) =>
      method === 'workspace.reload' ? { ...wire, status: 'running' } : wire,
    )
    const rpc: RpcPort = { request: request as unknown as RpcPort['request'] }
    const source = workspaceSource(rpc, bindings)

    await expect(source.list()).resolves.toMatchObject({
      value: { workspaces: [{ name: 'proj' }] },
    })
    await expect(source.open('dev', '/home/dev/proj')).resolves.toMatchObject({
      value: { name: 'proj' },
    })
    await expect(source.close('dev', 'proj')).resolves.toMatchObject({ value: { closed: true } })
    await expect(source.reload('dev', 'proj')).resolves.toMatchObject({
      value: { node: 'dev', status: 'running', mcp: ['full'], lsp: ['tsgo'] },
    })
    const status = await source.status('dev', 'proj')
    expect(status.value).toStrictEqual({
      node: 'dev',
      name: 'proj',
      path: '/home/dev/proj',
      status: 'stopped',
      mcp: ['full'],
      lsp: ['tsgo'],
    })
    expect(status.text).toBe(
      'node=dev workspace=proj path=/home/dev/proj (stopped) mcp [full] lsp [tsgo]',
    )
  })

  it('continues after the default workspace window', async () => {
    const rows = Array.from({ length: 301 }, (_, index) => ({
      ...summary,
      name: `w${String(index + 1).padStart(3, '0')}`,
    }))
    const source = workspaceSource({ request: vi.fn() }, { ...bindings, list: async () => rows })
    const outcome = await source.list()
    expect(outcome.value).toMatchObject({
      total: 301,
      truncated: true,
      next_selector: ['301-301'],
    })
  })
})

describe('global source', () => {
  function store(): GlobalStorePort & { body: string } {
    let body = 'hello world'
    return {
      get body() {
        return body
      },
      list: async () => [{ file: 'AGENTS.md', bytes: body.length, updatedAt: 1 }],
      read: async () => ({ body, updatedAt: 1 }),
      write: async (_file, next) => {
        body = next
        return { updatedAt: 2 }
      },
      delete: vi.fn(async () => {}),
    }
  }

  it('reads and writes', async () => {
    const source = globalSource(store())
    await expect(source.read('AGENTS.md')).resolves.toMatchObject({ value: { file: 'AGENTS.md' } })
    await expect(source.write('AGENTS.md', 'next')).resolves.toMatchObject({
      value: { updatedAt: 2 },
    })
    await expect(source.list()).resolves.toMatchObject({
      value: { files: [{ file: 'AGENTS.md' }] },
    })
  })

  it('edits with literal semantics and reports ambiguity', async () => {
    const source = globalSource(store())
    await expect(
      source.edit('AGENTS.md', { oldString: 'hello', newString: 'hi', replaceAll: false }),
    ).resolves.toMatchObject({ value: { replacements: 1 } })

    await expect(
      source.edit('AGENTS.md', { oldString: 'x', newString: 'y', replaceAll: false }),
    ).rejects.toMatchObject({ code: 'edit_no_match' })
  })

  it('continues after the default file window and applies line selectors', async () => {
    const files = Array.from({ length: 301 }, (_, index) => ({
      file: `f${String(index + 1).padStart(3, '0')}.md`,
      bytes: 1,
      updatedAt: 1,
    }))
    const source = globalSource({
      list: async () => files,
      read: async () => ({ body: 'a\nb\nc\n', updatedAt: 1 }),
      write: async () => ({ updatedAt: 1 }),
      delete: async () => {},
    })

    const list = await source.list()
    expect(list.value).toMatchObject({
      total: 301,
      truncated: true,
      next_selector: ['301-301'],
    })

    const page = await source.read('f001.md', ['2-3', 'raw'])
    expect(page.text).toBe('b\nc')
    expect(page.value).toMatchObject({
      total_lines: 3,
      last_line: 3,
      truncated: false,
    })
  })

  it('keeps an oversized first global line to a prefix', async () => {
    const body = 'x'.repeat(70_000)
    const source = globalSource({
      list: async () => [],
      read: async () => ({ body, updatedAt: 1 }),
      write: async () => ({ updatedAt: 1 }),
      delete: async () => {},
    })
    const page = await source.read('README.md')
    expect(page.value).toMatchObject({ truncated: true })
    expect(page.text).toHaveLength(64 * 1024)
  })
})

describe('lsp source', () => {
  it('renders the node continuation for each server action', async () => {
    const rpc: RpcPort = {
      request: vi.fn(async (_node, method) =>
        method === 'lsp.diagnostics'
          ? {
              workspace: 'proj',
              path: '/srv/a.ts',
              version: 1,
              servers: [
                {
                  server: 'ra',
                  diagnostics: [{ message: 'bad' }],
                  total: 2,
                  truncated: true,
                  next_selector: ['2-2'],
                },
              ],
            }
          : {
              workspace: 'proj',
              path: '/srv/a.ts',
              servers: [
                {
                  server: 'ra',
                  locations: [{ path: '/srv/b.ts', line: 3, column: 1 }],
                  total: 2,
                  truncated: true,
                  next_selector: ['2-2'],
                },
              ],
            },
      ) as unknown as RpcPort['request'],
    }
    const source = lspSource(rpc)
    const scope = { node: 'dev', workspace: 'proj', root: '/srv' }

    const diagnostics = await source.query(scope, 'diagnostics', { path: 'a.ts' })
    expect(diagnostics.text).toContain(
      'next: lsp { action: "diagnostics", server: "ra", selector: ["2-2"] }',
    )

    const definition = await source.query(scope, 'definition', {
      path: 'a.ts',
      line: 1,
      column: 1,
    })
    expect(definition.text).toContain(
      'next: lsp { action: "definition", server: "ra", selector: ["2-2"] }',
    )
  })
})

describe('result source', () => {
  it('lists and reads stored results through the node', async () => {
    const requests: { node: string; method: string; params: unknown }[] = []
    const rpc: RpcPort = {
      async request<T>(node: string, method: string, params: unknown): Promise<T> {
        requests.push({ node, method, params })
        if (method === 'result.list') {
          return {
            results: [
              {
                id: '3-1k',
                bytes: 10,
                lines: 2,
                created_s: 1,
                last_read_s: 2,
                closed: true,
              },
            ],
          } as T
        }
        return {
          text: '1:ok',
          first_line: 1,
          last_line: 1,
          total_lines: 2,
          truncated: false,
          next_selector: ['2-2'],
          facts: {
            bytes_seen: 10,
            bytes_kept: 10,
            total_lines: 2,
            head_dropped: false,
            partial_first_line: false,
            source_complete: true,
          },
        } as T
      },
    }
    const source = resultSource(rpc)

    await expect(source.list({ node: 'dev' })).resolves.toMatchObject({
      value: { results: [{ id: '3-1k' }] },
    })

    const page = await source.read({ node: 'dev' }, '3-1k', { selector: ['1-1'] })
    expect(page.text).toContain('1:ok')
    expect(page.text).toContain('next: result { node: "dev", id: "3-1k", selector: ["2-2"] }')
    expect(requests[1]).toEqual({
      node: 'dev',
      method: 'result.read',
      params: { id: '3-1k', selector: ['1-1'] },
    })
  })
})
