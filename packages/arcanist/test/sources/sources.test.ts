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
  it('lists nodes and describes their identity as Markdown', async () => {
    const registry = registryOf([{ name: 'dev', online: true, machine: 'desk' }])
    const source = nodeSource(registry)

    const list = await source.list()
    expect(list.text).toBe(
      '1:| Target | Node | Status | Machine |\n2:| --- | --- | --- | --- |\n3:| node:dev | dev | online | desk |',
    )
    expect(list.value).toMatchObject({
      nodes: [{ target: 'node:dev', name: 'dev', online: true, machine: 'desk' }],
    })

    const info = await source.info('dev')
    expect(info.value).toStrictEqual({
      name: 'dev',
      online: true,
      machine: 'desk',
      first_line: 1,
      last_line: 3,
      total_lines: 3,
      truncated: false,
    })
    expect(info.text).toBe('1:Node: dev\n2:Status: online\n3:Machine: desk')

    await expect(source.info('missing')).rejects.toMatchObject({ code: 'node_unknown' })
  })

  it('reads authored description lines under the node identity', async () => {
    const description = Array.from({ length: 301 }, (_, index) => `line ${index + 1}`).join('\n')
    const source = nodeSource(
      registryOf([{ name: 'dev', online: true, machine: 'desk', description }]),
    )

    const info = await source.info('dev')

    expect(info.value).toMatchObject({ name: 'dev', last_line: 306, truncated: false })
    expect(info.text).toContain('5:## Description\n6:line 1')
    expect(textOf(info).endsWith('306:line 301')).toBe(true)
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

    const first = await source.info('dev')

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
      total_lines: 2010,
      truncated: true,
      next_selector: ['folded:2001-2010'],
    })
    // The description is the paged body, not a second copy of metadata.
    expect(first.value).not.toHaveProperty('description')
    expect(first.text).not.toContain('line 2001')
    expect(first.text).toContain(
      'next: node_info { target: "node:dev", selector: ["folded:2001-2010"] }',
    )

    const continuation = await source.info('dev', ['folded:2001-2010'])
    expect(textOf(continuation).split('\n')[0]).toBe('2001:line 1992')
    expect(textOf(continuation).endsWith('2010:line 2001')).toBe(true)
    expect(continuation.value).toMatchObject({ total_lines: 2010, truncated: false })

    const empty = await source.info('dev', ['2011-2100'])
    expect(empty.value).toMatchObject({ total_lines: 2010, last_line: 0 })
    expect(empty.text).toBe('')
  })

  it('pages only the global host identity without borrowing registry facts', async () => {
    const source = nodeSource(registryOf([{ name: 'dev', online: true }]))

    const global = await source.global()
    expect(global.value).toStrictEqual({
      name: 'global',
      online: true,
      first_line: 1,
      last_line: 2,
      total_lines: 2,
      truncated: false,
    })
    expect(global.text).toBe('1:Node: global\n2:Status: online')

    const selected = await source.global(['2', 'raw'])
    expect(selected.text).toBe('Status: online')
    expect(selected.value).toMatchObject({ first_line: 2, last_line: 2, total_lines: 2 })
  })

  it('lists copyable targets for online and offline nodes and keeps global reserved', async () => {
    const source = nodeSource(
      registryOf([
        { name: 'dev', online: true, machine: 'desk' },
        { name: 'old', online: false },
      ]),
    )

    const listed = await source.list()
    expect(listed.text).toBe(
      '1:| Target | Node | Status | Machine |\n' +
        '2:| --- | --- | --- | --- |\n' +
        '3:| node:dev | dev | online | desk |\n' +
        '4:| node:old | old | offline |  |',
    )
    expect(listed.value).toMatchObject({
      nodes: [
        { target: 'node:dev', name: 'dev', online: true, machine: 'desk' },
        { target: 'node:old', name: 'old', online: false },
      ],
      total: 2,
    })

    const global = nodeSource(registryOf([{ name: 'global', online: true }]))
    const reserved = await global.list()
    expect(textOf(reserved)).toContain('| global | global | online |  |')
    expect(textOf(reserved)).not.toContain('node:global')
    expect(reserved.value).toMatchObject({
      nodes: [{ target: 'global', name: 'global' }],
    })

    const empty = await nodeSource(registryOf([])).list()
    expect(empty.text).toBe('1:No nodes.')
    expect(empty.value).toMatchObject({ nodes: [], total: 0, total_lines: 1 })
  })

  it('continues after the default node window', async () => {
    const rows = Array.from({ length: 2001 }, (_, index) => ({
      name: `n${String(2001 - index).padStart(4, '0')}`,
      online: true,
    }))
    const source = nodeSource(registryOf(rows))
    const outcome = await source.list()
    expect(outcome.value).toMatchObject({
      total: 2001,
      last_line: 2000,
      total_lines: 2003,
      truncated: true,
      next_selector: ['folded:2001-2003'],
    })
    expect(outcome.text).toContain('next: node_ls { selector: ["folded:2001-2003"] }')
    const next = await source.list(['folded:2001-2003'])
    expect(next.value).toMatchObject({
      nodes: [
        { target: 'node:n1999', name: 'n1999' },
        { target: 'node:n2000', name: 'n2000' },
        { target: 'node:n2001', name: 'n2001' },
      ],
      truncated: false,
    })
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
      page: {
        text: '1:| Workspace | Root | Status |\n3:| proj | /home/dev/proj | stopped |',
        first_line: 1,
        last_line: 3,
        total_lines: 3,
        truncated: false,
      },
    }
    const request = vi.fn(async (_node: string, method: string) =>
      method === 'workspace.reload' ? { ...wire, status: 'running' } : wire,
    )
    const rpc: RpcPort = { request: request as unknown as RpcPort['request'] }
    const source = workspaceSource(rpc, bindings)

    const listed = await source.list()
    expect(listed.value).toMatchObject({
      workspaces: [{ target: 'ws:proj', node: 'dev', name: 'proj' }],
    })
    expect(listed.text).toContain(
      '- ws:proj (node: dev; stopped, open; holders: 1; root: "/home/dev/proj")',
    )
    const opened = await source.open('dev', '/home/dev/proj')
    expect(opened.value).toMatchObject({ target: 'ws:proj', name: 'proj' })
    expect(opened.text).toBe(
      'target=ws:proj node=dev workspace=proj path=/home/dev/proj (stopped) lifecycle=open holders=1',
    )
    await expect(source.close('dev', 'proj', { timeoutMs: 1000 })).resolves.toMatchObject({
      value: { closed: true, lifecycle: 'closing', holder_count: 0 },
    })
    await expect(source.reload('dev', 'proj')).resolves.toMatchObject({
      value: { node: 'dev', status: 'running', mcp: ['full'], lsp: ['tsgo'] },
    })
    const status = await source.status('dev', 'proj')
    expect(request).toHaveBeenLastCalledWith('dev', 'workspace.status', {
      name: 'proj',
      selector: [],
    })
    expect(status.value).toStrictEqual({
      node: 'dev',
      name: 'proj',
      path: '/home/dev/proj',
      status: 'stopped',
      lifecycle: 'open',
      holder_count: 2,
      mcp: wire.mcp,
      lsp: wire.lsp,
      first_line: 1,
      last_line: 3,
      total_lines: 3,
      truncated: false,
    })
    expect(status.text).toBe(wire.page.text)
  })

  it('preserves the decorated facts and the native document slice', async () => {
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
      page: {
        text: '8:| lsp | alpha | degraded |\n9:| lsp | zeta | running |\n10:| mcp | alpha | running |',
        first_line: 8,
        last_line: 10,
        total_lines: 11,
        truncated: true,
        next_selector: ['11-11'],
      },
    }
    const request = vi.fn(async () => wire)
    const source = workspaceSource({ request: request as unknown as RpcPort['request'] }, bindings)

    const page = await source.status('dev', 'proj', ['8-10'])
    expect(request).toHaveBeenCalledExactlyOnceWith('dev', 'workspace.status', {
      name: 'proj',
      selector: ['8-10'],
    })
    expect(page.value).toMatchObject({
      node: 'dev',
      name: 'proj',
      path: '/home/dev/proj',
      status: 'degraded',
      lifecycle: 'closing',
      holder_count: 0,
      environment: { direnv: true, status: 'resolved' },
      lsp: wire.lsp,
      mcp: wire.mcp,
      total_lines: 11,
      truncated: true,
      next_selector: ['11-11'],
    })
    expect(page.text).toBe(
      `${wire.page.text}\n\nnext: ws_stat { target: "ws:proj", selector: ["11-11"] }`,
    )
  })

  it('reads the decorate projection with no view or selector', async () => {
    const wire = {
      name: 'proj',
      path: '/home/dev/proj',
      status: 'running',
      lifecycle: 'open',
      holder_count: 1,
      lsp: [{ server: 'tsgo', status: 'stopped' }],
      mcp: [{ server: 'full', status: 'running' }],
    }
    const request = vi.fn(async () => wire)
    const source = workspaceSource({ request: request as unknown as RpcPort['request'] }, bindings)

    const observed = await source.observe('dev', 'proj', true)

    expect(request).toHaveBeenCalledExactlyOnceWith('dev', 'workspace.status', { name: 'proj' })
    expect(observed.value).toStrictEqual({
      target: 'ws:proj',
      node: 'dev',
      name: 'proj',
      path: '/home/dev/proj',
      status: 'running',
      lifecycle: 'open',
      holder_count: 1,
      mcp: ['full'],
      lsp: ['tsgo'],
    })
    expect(observed.text).toBe(
      'target=ws:proj node=dev workspace=proj path=/home/dev/proj (running) lifecycle=open holders=1 mcp [full] lsp [tsgo]',
    )
  })

  it('copies a folded continuation and distinguishes the final slice from past EOF', async () => {
    const wire = {
      name: 'proj',
      path: '/home/dev/proj',
      status: 'running',
      lifecycle: 'open',
      holder_count: 1,
      lsp: [],
      mcp: [{ server: 's2001', status: 'running' }],
    }
    const total_lines = 2008
    const request = vi.fn(
      async (_node: string, _method: string, params: { selector: string[] }) => ({
        ...wire,
        page:
          params.selector.length === 0
            ? {
                text: '1:| Workspace | Root | Status |',
                first_line: 1,
                last_line: 2000,
                total_lines,
                truncated: true,
                next_selector: ['folded:2001-2008'],
              }
            : params.selector[0] === 'folded:2001-2008'
              ? {
                  text: '2008:| mcp | s2001 | running |',
                  first_line: 2001,
                  last_line: 2008,
                  total_lines,
                  truncated: false,
                }
              : { text: '', first_line: 1, last_line: 0, total_lines, truncated: false },
      }),
    )
    const source = workspaceSource({ request: request as unknown as RpcPort['request'] }, bindings)
    const page = await source.status('dev', 'proj')
    expect(page.value).toMatchObject({
      total_lines,
      truncated: true,
      next_selector: ['folded:2001-2008'],
    })
    expect(page.text).toContain(
      'next: ws_stat { target: "ws:proj", selector: ["folded:2001-2008"] }',
    )

    const continuation = await source.status('dev', 'proj', ['folded:2001-2008'])
    expect(continuation.text).toBe('2008:| mcp | s2001 | running |')
    expect(continuation.value).toMatchObject({ last_line: 2008, truncated: false })

    const empty = await source.status('dev', 'proj', ['4000-4000'])
    expect(empty.value).toMatchObject({ total_lines, last_line: 0 })
    expect(empty.text).toBe('(empty page)')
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
      page: {
        text: '3:| proj | /home/dev/proj | stopped | open | 1 |\n4:\n5:No services.',
        first_line: 3,
        last_line: 5,
        total_lines: 5,
        truncated: false,
      },
    }
    const source = workspaceSource({ request: vi.fn(async () => wire) } as unknown as RpcPort, {
      ...bindings,
      list: async () => [],
    })

    const status = await source.status('dev', 'proj', ['3-5'])

    expect(status.value).toStrictEqual({
      node: 'dev',
      name: 'proj',
      path: '/home/dev/proj',
      status: 'stopped',
      lifecycle: 'open',
      holder_count: 1,
      lsp: [],
      mcp: [],
      first_line: 3,
      last_line: 5,
      total_lines: 5,
      truncated: false,
    })
    expect(status.text).toBe(wire.page.text)
  })

  it('keeps the node filter in a folded workspace continuation', async () => {
    const rows = Array.from({ length: 2001 }, (_, index) => ({
      ...summary,
      name: `w${String(2001 - index).padStart(4, '0')}`,
    }))
    const source = workspaceSource({ request: vi.fn() }, { ...bindings, list: async () => rows })
    const outcome = await source.list('dev')
    expect(outcome.value).toMatchObject({
      total: 2001,
      total_lines: 2003,
      truncated: true,
      next_selector: ['folded:2001-2003'],
    })
    expect(outcome.text).toContain(
      'next: ws_ls { target: "node:dev", selector: ["folded:2001-2003"] }',
    )
    const next = await source.list('dev', ['folded:2001-2003'])
    expect(next.value).toMatchObject({
      workspaces: [
        { target: 'ws:w1999', name: 'w1999' },
        { target: 'ws:w2000', name: 'w2000' },
        { target: 'ws:w2001', name: 'w2001' },
      ],
      truncated: false,
    })
  })

  it('renders an empty workspace catalogue as one line', async () => {
    const source = workspaceSource({ request: vi.fn() }, { ...bindings, list: async () => [] })

    const empty = await source.list()

    expect(empty.text).toBe('1:No workspaces.')
    expect(empty.value).toMatchObject({ workspaces: [], total: 0, total_lines: 1 })
  })

  it('lists ws targets from two nodes while the node filter only narrows rows', async () => {
    const rows: readonly WorkspaceSummary[] = [
      { ...summary, node: 'alpha', name: 'web', path: '/alpha/web' },
      { ...summary, node: 'beta', name: 'api', path: '/beta/api' },
    ]
    const list = vi.fn(async (node?: string) =>
      node === undefined ? rows : rows.filter((row) => row.node === node),
    )
    const source = workspaceSource({ request: vi.fn() }, { ...bindings, list })

    const all = await source.list()
    expect(all.value).toMatchObject({
      workspaces: [
        { target: 'ws:web', node: 'alpha', name: 'web', path: '/alpha/web' },
        { target: 'ws:api', node: 'beta', name: 'api', path: '/beta/api' },
      ],
      total: 2,
    })
    expect(textOf(all)).toContain(
      '- ws:web (node: alpha; stopped, open; holders: 1; root: "/alpha/web")',
    )
    expect(textOf(all)).toContain(
      '- ws:api (node: beta; stopped, open; holders: 1; root: "/beta/api")',
    )

    const filtered = await source.list('beta')
    expect(list).toHaveBeenLastCalledWith('beta', undefined)
    expect(filtered.value).toMatchObject({
      workspaces: [{ target: 'ws:api', node: 'beta', name: 'api' }],
    })
    expect(textOf(filtered)).toContain('- ws:api (node: beta; ')
    expect(textOf(filtered)).not.toContain('ws:web')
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

  it('continues after the default directory window and keeps authored text', async () => {
    const files = Array.from({ length: 2001 }, (_, index) => ({
      file: `f${String(index + 1).padStart(4, '0')}.md`,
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
      total: 2001,
      total_lines: 2003,
      truncated: true,
      next_selector: ['folded:2001-2003'],
    })

    const page = await source.read('f0001.md', ['2-3', 'raw'])
    expect(page.text).toBe('b\nc')
    expect(page.value).toMatchObject({
      total_lines: 3,
      last_line: 3,
      truncated: false,
    })
  })

  it('keeps full virtual paths when paging a subdirectory', async () => {
    const read = vi.fn(async (_file: string) => ({ body: '# Body\n', updatedAt: 1 }))
    const source = globalSource({
      ...store(),
      read,
      list: async () => [
        { file: 'skills/z.md', bytes: 7, updatedAt: 1 },
        { file: 'AGENTS.md', bytes: 5, updatedAt: 1 },
        { file: 'skills/a.md', bytes: 7, updatedAt: 1 },
      ],
    })
    const first = await source.list('skills/', ['3'])
    expect(first.value).toMatchObject({
      files: [{ file: 'skills/a.md' }],
      total: 2,
      next_selector: ['4-4'],
    })
    expect(first.text).toBe(
      '3:| skills/a.md | file | 7 B |\nnext: read { target: "global", path: "skills/", selector: ["4-4"] }',
    )
    const next = await source.list('skills/', ['4-4'])
    expect(next.value).toMatchObject({ files: [{ file: 'skills/z.md' }], truncated: false })
    const copied = await source.read(textOf(next).split('|')[1].trim(), ['raw'])
    expect(read).toHaveBeenCalledWith('skills/z.md')
    expect(copied.text).toBe('# Body')
  })

  it('serves an oversized first global line whole', async () => {
    const body = 'x'.repeat(70_000)
    const source = globalSource({
      list: async () => [],
      read: async () => ({ body, updatedAt: 1 }),
      write: async () => ({ updatedAt: 1 }),
      delete: async () => {},
    })
    const page = await source.read('README.md')
    expect(page.value).toMatchObject({ total_lines: 1, truncated: false })
    const text = textOf(page)
    expect(text.startsWith('1:')).toBe(true)
    expect(text).toContain('\n↳')
    expect(text.endsWith('x')).toBe(true)
    expect(Buffer.byteLength(text, 'utf8')).toBeGreaterThan(64 * 1024)
  })
})

describe('lsp source', () => {
  it('continues the whole native diagnostics or navigation document', async () => {
    const page = {
      first_line: 1,
      last_line: 1,
      total_lines: 2,
      truncated: true,
      next_selector: ['2-2'],
    }
    const rpc: RpcPort = {
      request: vi.fn(async (_node, method) =>
        method === 'lsp.diagnostics'
          ? {
              workspace: 'proj',
              path: '/srv/a.ts',
              version: 1,
              page: { ...page, text: '1:| ra | error | bad |' },
            }
          : {
              workspace: 'proj',
              path: '/srv/a.ts',
              page: { ...page, text: '1:| ra | b.ts | 3 | 1 |' },
            },
      ) as unknown as RpcPort['request'],
    }
    const source = lspSource(rpc)
    const scope = { node: 'dev', workspace: 'proj', root: '/srv' }

    const diagnostics = await source.query(scope, 'diagnostics', { path: 'a.ts' })
    expect(diagnostics.text).toBe(
      '1:| ra | error | bad |\nnext: lsp_diagnostics { target: "ws:proj", path: "a.ts", selector: ["2-2"] }',
    )

    const definition = await source.query(scope, 'definition', {
      path: 'a.ts',
      line: 1,
      column: 1,
    })
    expect(definition.text).toBe(
      '1:| ra | b.ts | 3 | 1 |\nnext: lsp_definition { target: "ws:proj", path: "a.ts", line: 1, column: 1, selector: ["2-2"] }',
    )
  })
})

describe('result source', () => {
  const listText =
    '1:| Result | Status | Lines | Bytes |\n' +
    '2:| --- | --- | --- | --- |\n' +
    '3:| 3-1k | closed | 2 | 10 |'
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
    page: {
      text: listText,
      first_line: 1,
      last_line: 3,
      total_lines: 3,
      truncated: true,
      next_selector: ['4-4'],
    },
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

  it('lists and reads through the node with target continuations', async () => {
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
    expect(listed.value).toMatchObject({
      results: [{ id: '3-1k' }],
      total: 1,
      page: { last_line: 3, total_lines: 3, truncated: true },
    })
    // The body is the shared renderer's page, byte for byte; only the envelope
    // line is the source's.
    expect(listed.text).toBe(
      `${listText}\nnext: result_ls { target: "node:dev", selector: ["4-4"] }`,
    )

    const page = await source.read({ node: 'dev' }, '3-1k', { selector: ['1-1'] })
    expect(page.text).toContain('1:ok')
    expect(page.text).toContain(
      'next: result_read { target: "node:dev", id: "3-1k", selector: ["2-2"] }',
    )

    expect(requests).toEqual([
      { node: 'dev', method: 'result.list', params: {} },
      { node: 'dev', method: 'result.read', params: { id: '3-1k', selector: ['1-1'] } },
    ])
    expect(hostList).not.toHaveBeenCalled()
    expect(hostRead).not.toHaveBeenCalled()
  })

  it('hands a workspace continuation back as ws:<name>', async () => {
    const rpc: RpcPort = {
      async request<T>(): Promise<T> {
        return readResult as T
      },
    }
    const source = resultSource(rpc, 'agent')

    const page = await source.read({ node: 'dev', workspace: 'proj' }, '3-1k', {})

    expect(page.text).toContain(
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
    expect(listed.value).toMatchObject({
      results: [{ id: '3-1k' }],
      page: { next_selector: ['4-4'] },
    })
    expect(listed.text).toBe(`${listText}\nnext: result_ls { target: "global", selector: ["4-4"] }`)
    expect(hostList.mock.calls).toEqual([['agent-7', ['-100']]])

    const page = await source.read({ kind: 'global' }, '3-1k', { selector: ['1-1'] })
    expect(page.text).toContain(
      'next: result_read { target: "global", id: "3-1k", selector: ["2-2"] }',
    )
    expect(hostRead.mock.calls).toEqual([['agent-7', '3-1k', { selector: ['1-1'] }]])
  })

  it('answers only the page body when the listing has nothing left', async () => {
    const terminal: ResultListResult = {
      ...listResult,
      page: {
        text: listText,
        first_line: 1,
        last_line: 3,
        total_lines: 3,
        truncated: false,
      },
    }
    const rpc: RpcPort = {
      async request<T>(): Promise<T> {
        return terminal as T
      },
    }
    const source = resultSource(rpc, 'agent')

    const listed = await source.list({ node: 'dev' }, ['3-3'])

    expect(listed.value).toBe(terminal)
    expect(listed.text).toBe(listText)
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
