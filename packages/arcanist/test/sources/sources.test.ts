import { describe, expect, it, vi } from 'vitest'

import { globalSource } from '#arcanist/sources/global'
import { lspSource } from '#arcanist/sources/lsp'
import { nodeSource } from '#arcanist/sources/node'
import { resultSource } from '#arcanist/sources/result'
import { workspaceSource } from '#arcanist/sources/workspace'

import type { ResultListResult, ResultReadResult } from 'sigil'

import type {
  BindingPort,
  GlobalStorePort,
  HostResultPort,
  NodeInfo,
  NodeRegistryPort,
  RpcPort,
  WorkspaceSummary,
} from '#arcanist/ports/types'
import type { Produced } from '#arcanist/tools/produced'

/** The body every source answer here carries; a missing one is a test failure. */
function textOf(produced: Produced): string {
  if (produced.text === undefined) throw new Error('the source answered without text')
  return produced.text
}

/** A registry projection over one fixed node list. */
function registryOf(nodes: readonly NodeInfo[]): NodeRegistryPort {
  return {
    list: async () => nodes,
    info: async (name) => nodes.find((node) => node.name === name),
    nodeId: (name) => (name === 'dev' ? 'node-dev' : undefined),
  }
}

describe('node source', () => {
  it('lists nodes and answers the legacy whole document when no selector is given', async () => {
    const registry = registryOf([{ name: 'dev', online: true, machine: 'desk' }])
    const source = nodeSource(registry)

    const list = await source.list()
    expect(list.text).toBe('dev (online) — desk')

    // No selector is the grouped `node { name }` projection: the whole record,
    // pretty-printed, with no page coordinates and no continuation.
    const info = await source.info('dev')
    expect(info.value).toStrictEqual({ name: 'dev', online: true, machine: 'desk' })
    expect(JSON.parse(textOf(info))).toStrictEqual({
      name: 'dev',
      online: true,
      machine: 'desk',
    })

    await expect(source.info('missing')).rejects.toMatchObject({ code: 'node_unknown' })
  })

  it('keeps a legacy document complete even when the description is long', async () => {
    const description = Array.from({ length: 301 }, (_, index) => `line ${index + 1}`).join('\n')
    const source = nodeSource(
      registryOf([{ name: 'dev', online: true, machine: 'desk', description }]),
    )

    const info = await source.info('dev')

    expect(info.value).toStrictEqual({
      name: 'dev',
      online: true,
      machine: 'desk',
      description,
    })
    // The model-facing body carries the whole prose, not a first window.
    expect(info.text).toContain('line 301')
  })

  it('pages one description and keeps every identity field complete', async () => {
    const description = Array.from({ length: 2001 }, (_, index) => `line ${index + 1}`).join('\n')
    const node: NodeInfo = {
      name: 'dev',
      online: false,
      machine: 'desk',
      nodeId: 'node-dev',
      version: '0.4.0',
      agentsRoot: '/var/lib/weaved/agents',
      capabilities: ['fs', 'shell'],
      description,
    }
    const source = nodeSource(registryOf([node]))

    // `[]` is the flat call's omitted selector: the default folded page.
    const first = await source.info('dev', [])

    expect(first.value).toMatchObject({
      name: 'dev',
      online: false,
      machine: 'desk',
      nodeId: 'node-dev',
      version: '0.4.0',
      agentsRoot: '/var/lib/weaved/agents',
      capabilities: ['fs', 'shell'],
      first_line: 1,
      last_line: 2000,
      total_lines: 2001,
      truncated: true,
      next_selector: ['folded:2001-2001'],
    })
    // The description is the paged body, not a second copy of metadata.
    expect(first.value).not.toHaveProperty('description')
    expect(first.text).not.toContain('line 2001')
    expect(first.text).toContain('next: node { name: "dev", selector: ["folded:2001-2001"] }')

    const continuation = await source.info('dev', ['folded:2001-2001'])
    expect(continuation.text).toBe('2001:line 2001')
    expect(continuation.value).toMatchObject({ total_lines: 2001, truncated: false })

    const empty = await source.info('dev', ['2002-2100'])
    expect(empty.value).toMatchObject({ total_lines: 2001, last_line: 0 })
    expect(empty.text).toBe('(empty page)')
  })

  it('answers the global target with real identity and an empty description page', async () => {
    const source = nodeSource(registryOf([{ name: 'dev', online: true }]))

    const global = await source.global([])
    expect(global.value).toStrictEqual({
      name: 'global',
      online: true,
      first_line: 1,
      last_line: 0,
      total_lines: 0,
      truncated: false,
    })
    expect(global.text).toBe('(no description)')

    // No description port exists, so a selector names nothing rather than
    // borrowing a node row or listing global files.
    const selected = await source.global(['1-5'])
    expect(selected.value).toStrictEqual(global.value)
    expect(selected.text).toBe('(no description)')

    // A caller with no selector at all keeps the whole (identity-only) record.
    const whole = await source.global()
    expect(whole.value).toStrictEqual({ name: 'global', online: true })
    expect(JSON.parse(textOf(whole))).toStrictEqual({ name: 'global', online: true })
  })

  it('continues after the default node window', async () => {
    const rows = Array.from({ length: 301 }, (_, index) => ({
      name: `n${String(index + 1).padStart(3, '0')}`,
      online: true,
    }))
    const source = nodeSource(registryOf(rows))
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
    lifecycle: 'open',
    holderCount: 1,
  }

  const bindings: BindingPort = {
    nodesFor: () => ['dev'],
    locate: () => ({ kind: 'unique', node: 'dev', path: '/home/dev/proj' }),
    root: () => '/home/dev/proj',
    list: async () => [summary],
    bind: async () => summary,
    unbind: vi.fn(async (_node, name) => ({
      ...summary,
      name,
      lifecycle: 'closing',
      holderCount: 0,
    })),
  }

  it('lists, opens, closes, reloads, and reports status', async () => {
    const wire = {
      name: 'proj',
      path: '/home/dev/proj',
      status: 'stopped',
      lifecycle: 'open',
      holder_count: 2,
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
    await expect(source.close('dev', 'proj', { timeoutMs: 1000 })).resolves.toMatchObject({
      value: { closed: true, lifecycle: 'closing', holder_count: 0 },
    })
    await expect(source.reload('dev', 'proj')).resolves.toMatchObject({
      value: { node: 'dev', status: 'running', mcp: ['full'], lsp: ['tsgo'] },
    })
    const status = await source.status('dev', 'proj')
    // No selector is the legacy grouped projection: the split name lists.
    expect(status.value).toStrictEqual({
      node: 'dev',
      name: 'proj',
      path: '/home/dev/proj',
      status: 'stopped',
      lifecycle: 'open',
      holder_count: 2,
      mcp: ['full'],
      lsp: ['tsgo'],
    })
    expect(status.text).toBe(
      'node=dev workspace=proj path=/home/dev/proj (stopped) lifecycle=open holders=2 mcp [full] lsp [tsgo]',
    )
  })

  it('pages the combined service list with a stable order', async () => {
    const wire = {
      name: 'proj',
      path: '/home/dev/proj',
      status: 'degraded',
      lifecycle: 'closing',
      holder_count: 0,
      environment: { direnv: true, status: 'resolved' },
      lsp: [
        { server: 'zeta', status: 'running' },
        { server: 'alpha', status: 'degraded' },
      ],
      mcp: [
        { server: 'beta', status: 'stopped' },
        { server: 'alpha', status: 'running' },
      ],
    }
    const source = workspaceSource({ request: vi.fn(async () => wire) } as unknown as RpcPort, {
      ...bindings,
      list: async () => [],
    })

    const page = await source.status('dev', 'proj', ['1-3'])

    // Kind first, then server: the same workspace always pages the same order,
    // and the shared `alpha` stays two rows because `kind` differs.
    expect(page.value).toMatchObject({
      node: 'dev',
      name: 'proj',
      path: '/home/dev/proj',
      status: 'degraded',
      lifecycle: 'closing',
      holder_count: 0,
      environment: { direnv: true, status: 'resolved' },
      services: [
        { kind: 'lsp', server: 'alpha', status: 'degraded' },
        { kind: 'lsp', server: 'zeta', status: 'running' },
        { kind: 'mcp', server: 'alpha', status: 'running' },
      ],
      total: 4,
      truncated: false,
    })
    expect(page.text).not.toContain('next: ws_stat')

    const rest = await source.status('dev', 'proj', ['4-4'])
    expect(rest.value).toMatchObject({
      services: [{ kind: 'mcp', server: 'beta', status: 'stopped' }],
      truncated: false,
    })
    expect(rest.text).toContain('mcp beta stopped')
  })

  it('starts the flat paged form at the default service window', async () => {
    const services = Array.from({ length: 301 }, (_, index) => ({
      server: `s${String(index + 1).padStart(3, '0')}`,
      status: 'running',
    }))
    const wire = {
      name: 'proj',
      path: '/home/dev/proj',
      status: 'running',
      lifecycle: 'open',
      holder_count: 1,
      lsp: [],
      mcp: services,
    }
    const source = workspaceSource({ request: vi.fn(async () => wire) } as unknown as RpcPort, {
      ...bindings,
      list: async () => [],
    })

    // `[]` is the flat call's omitted selector: the default first page plus a
    // continuation, never the legacy whole answer.
    const page = await source.status('dev', 'proj', [])
    expect(page.value).toMatchObject({
      total: 301,
      truncated: true,
      next_selector: ['301-301'],
    })
    expect(page.text).toContain(
      'next: workspace { action: "status", node: "dev", name: "proj", selector: ["301-301"] }',
    )

    const continuation = await source.status('dev', 'proj', ['301-301'])
    expect(continuation.value).toMatchObject({
      services: [{ kind: 'mcp', server: 's301', status: 'running' }],
      truncated: false,
    })

    const empty = await source.status('dev', 'proj', ['400-400'])
    expect(empty.value).toMatchObject({ total: 301 })
    expect(empty.text).toContain('(empty page)')
    expect(empty.text).not.toContain('(no services)')
  })

  it('keeps identity complete when a workspace has no services', async () => {
    const wire = {
      name: 'proj',
      path: '/home/dev/proj',
      status: 'stopped',
      lifecycle: 'open',
      holder_count: 1,
      lsp: [],
      mcp: [],
    }
    const source = workspaceSource({ request: vi.fn(async () => wire) } as unknown as RpcPort, {
      ...bindings,
      list: async () => [],
    })

    const status = await source.status('dev', 'proj', ['1-3'])

    expect(status.value).toStrictEqual({
      node: 'dev',
      name: 'proj',
      path: '/home/dev/proj',
      status: 'stopped',
      lifecycle: 'open',
      holder_count: 1,
      services: [],
      total: 0,
      truncated: false,
    })
    expect(status.text).toBe(
      'node=dev workspace=proj path=/home/dev/proj (stopped) lifecycle=open holders=1\n(no services)',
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
    const text = textOf(page)
    expect(text.startsWith('1:')).toBe(true)
    expect(Buffer.byteLength(text, 'utf8')).toBeLessThanOrEqual(64 * 1024)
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
  const listResult: ResultListResult = {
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
    total: 1,
    truncated: true,
    next_selector: ['2-1'],
  }
  const readResult: ResultReadResult = {
    text: '1:ok',
    first_line: 1,
    last_line: 1,
    total_lines: 2,
    truncated: false,
    closed: true,
    next_selector: ['2-2'],
    facts: {
      bytes_seen: 10,
      bytes_kept: 10,
      total_lines: 2,
      head_dropped: false,
      partial_first_line: false,
      source_complete: true,
    },
  }

  it('lists and reads through the node with continuations for each tool surface', async () => {
    const requests: { node: string; method: string; params: unknown }[] = []
    const rpc: RpcPort = {
      async request<T>(node: string, method: string, params: unknown): Promise<T> {
        requests.push({ node, method, params })
        return (method === 'result.list' ? listResult : readResult) as T
      },
    }
    const hostList = vi.fn<HostResultPort['list']>(async () => listResult)
    const hostRead = vi.fn<HostResultPort['read']>(async () => readResult)
    const source = resultSource(rpc, 'agent', { list: hostList, read: hostRead })

    const listed = await source.list({ node: 'dev' })
    expect(listed.value).toMatchObject({ results: [{ id: '3-1k' }] })
    expect(listed.text).toContain('next: result { node: "dev", selector: ["2-1"] }')

    const page = await source.read({ node: 'dev' }, '3-1k', { selector: ['1-1'] })
    expect(page.text).toContain('1:ok')
    expect(page.text).toContain('next: result { node: "dev", id: "3-1k", selector: ["2-2"] }')

    const flatListed = await source.list({ node: 'dev' }, undefined, 'flat')
    expect(flatListed.text).toContain('next: result_ls { target: "node:dev", selector: ["2-1"] }')
    const flatPage = await source.read({ node: 'dev' }, '3-1k', {}, 'flat')
    expect(flatPage.text).toContain(
      'next: result_read { target: "node:dev", id: "3-1k", selector: ["2-2"] }',
    )

    expect(requests).toEqual([
      { node: 'dev', method: 'result.list', params: {} },
      { node: 'dev', method: 'result.read', params: { id: '3-1k', selector: ['1-1'] } },
      { node: 'dev', method: 'result.list', params: {} },
      { node: 'dev', method: 'result.read', params: { id: '3-1k' } },
    ])
    expect(hostList).not.toHaveBeenCalled()
    expect(hostRead).not.toHaveBeenCalled()
  })

  it('hands a workspace continuation back as separate fields or ws:<name>', async () => {
    const rpc: RpcPort = {
      async request<T>(): Promise<T> {
        return readResult as T
      },
    }
    const source = resultSource(rpc, 'agent')

    const page = await source.read({ node: 'dev', workspace: 'proj' }, '3-1k', {})

    expect(page.text).toContain(
      'next: result { node: "dev", workspace: "proj", id: "3-1k", selector: ["2-2"] }',
    )
    const flatPage = await source.read({ node: 'dev', workspace: 'proj' }, '3-1k', {}, 'flat')
    expect(flatPage.text).toContain(
      'next: result_read { target: "ws:proj", id: "3-1k", selector: ["2-2"] }',
    )
  })

  it('reads the host store for the global place with the calling agent id', async () => {
    const rpc: RpcPort = {
      async request<T>(): Promise<T> {
        throw new Error('the node provider must not answer a global result call')
      },
    }
    const hostList = vi.fn<HostResultPort['list']>(async () => listResult)
    const hostRead = vi.fn<HostResultPort['read']>(async () => readResult)
    const source = resultSource(rpc, 'agent-7', { list: hostList, read: hostRead })

    const listed = await source.list({ kind: 'global' }, ['-100'])
    expect(listed.value).toMatchObject({ results: [{ id: '3-1k' }] })
    expect(listed.text).toContain('next: result_ls { target: "global", selector: ["2-1"] }')
    expect(hostList.mock.calls).toEqual([['agent-7', ['-100']]])

    const page = await source.read({ kind: 'global' }, '3-1k', { selector: ['1-1'] })
    expect(page.text).toContain(
      'next: result_read { target: "global", id: "3-1k", selector: ["2-2"] }',
    )
    expect(hostRead.mock.calls).toEqual([['agent-7', '3-1k', { selector: ['1-1'] }]])
  })

  it('refuses the global place when no host provider is mounted', async () => {
    const rpc: RpcPort = {
      async request<T>(): Promise<T> {
        throw new Error('the node provider must not answer a global result call')
      },
    }
    const source = resultSource(rpc, 'agent')

    await expect(source.list({ kind: 'global' })).rejects.toMatchObject({
      code: 'gone',
      data: { reason: 'result_unavailable' },
    })
    await expect(source.read({ kind: 'global' }, '3-1k', {})).rejects.toMatchObject({
      code: 'gone',
      data: { reason: 'result_unavailable' },
    })
  })
})
