import { SigilError } from 'sigil'
import { describe, expect, it, vi } from 'vitest'

import { CoreError } from '#arcanist/domain/errors'
import { parseTarget } from '#arcanist/domain/target'
import { fsSource } from '#arcanist/sources/fs'
import { jobSource } from '#arcanist/sources/job'
import { lspSource } from '#arcanist/sources/lsp'
import { mcpSource } from '#arcanist/sources/mcp'
import { DEFAULT_SHELL_TIMEOUT_MS, shellSource } from '#arcanist/sources/shell'

import type { HostMcpPort, RpcPort } from '#arcanist/ports/types'

const scope = { node: 'dev', workspace: 'proj', root: '/roots/dev/proj' }

function makeRpc(handler: (node: string, method: string, params: unknown) => unknown) {
  const request = vi.fn(async (node: string, method: string, params: unknown) =>
    handler(node, method, params),
  )
  return { port: { request: request as unknown as RpcPort['request'] }, request }
}

const mcpFacts = {
  bytes_seen: 2,
  bytes_kept: 2,
  total_lines: 1,
  head_dropped: false,
  partial_first_line: false,
  source_complete: true,
}

describe('mcp source', () => {
  it('lists and calls with a workspace', async () => {
    const { port, request } = makeRpc((_node, method) => {
      if (method === 'mcp.list') {
        return { servers: [{ server: 'files', tools: [{ name: 'read_file' }] }] }
      }
      if (method === 'mcp.resources') {
        return {
          servers: [
            {
              server: 'files',
              resources: [{ uri: 'file:///tmp/a.txt', mimeType: 'text/plain' }],
              templates: [],
            },
          ],
        }
      }
      return {
        value: { content: [{ type: 'text', text: 'ok' }], isError: false },
        facts: mcpFacts,
      }
    })
    const source = mcpSource(port)

    const list = await source.list(scope, 'files')
    expect(list.text).toBe('files: tools [read_file]')

    const resources = await source.resources(scope, 'files')
    expect(resources.text).toBe('files: resources [file:///tmp/a.txt] templates [none]')

    const call = await source.call(scope, 'files', 'read_file', { path: '/tmp/a' })
    expect(call.text).toBe('ok')

    expect(request).toHaveBeenNthCalledWith(1, 'dev', 'mcp.list', {
      workspace: 'proj',
      servers: ['files'],
    })
    expect(request).toHaveBeenNthCalledWith(2, 'dev', 'mcp.resources', {
      workspace: 'proj',
      servers: ['files'],
    })
    expect(request).toHaveBeenNthCalledWith(3, 'dev', 'mcp.call', {
      workspace: 'proj',
      server: 'files',
      tool: 'read_file',
      arguments: { path: '/tmp/a' },
      max_bytes: 51200,
    })
  })

  it('routes every operation to a node target without a workspace', async () => {
    const { port, request } = makeRpc((_node, method) => {
      if (method === 'mcp.list') {
        return { servers: [{ server: 'files', tools: [{ name: 'read_file' }] }] }
      }
      if (method === 'mcp.describe') {
        return { tool: { name: 'read_file' }, sdk: '## read_file\n\ntype Args = {};\n' }
      }
      if (method === 'mcp.resources') {
        return {
          servers: [{ server: 'files', resources: [{ uri: 'memo://a' }], templates: [] }],
        }
      }
      if (method === 'mcp.resource') {
        return {
          value: {
            server: 'files',
            contents: [{ uri: 'memo://a', text: '1:a' }],
            first_line: 1,
            last_line: 1,
            total_lines: 1,
            truncated: false,
          },
          facts: mcpFacts,
        }
      }
      if (method === 'mcp.reload') {
        return { servers: [{ server: 'files', status: 'running' }] }
      }
      return {
        value: { content: [{ type: 'text', text: 'ok' }], isError: false },
        facts: mcpFacts,
      }
    })
    const source = mcpSource(port)
    const node = { node: 'dev' }

    await source.list(node, 'files')
    await source.describe(node, 'files', 'read_file', ['1-1'])
    await source.resources(node, 'files')
    await source.resource(node, 'files', 'memo://a')
    await source.call(node, 'files', 'read_file', {}, undefined, 'flat', { deadlineMs: 25 })
    await source.reload(node, 'files', 50)

    expect(request.mock.calls.map(([, method]) => method)).toEqual([
      'mcp.list',
      'mcp.describe',
      'mcp.resources',
      'mcp.resource',
      'mcp.call',
      'mcp.reload',
    ])
    for (const [, , params] of request.mock.calls) {
      expect(params).not.toHaveProperty('workspace')
    }
    expect(request).toHaveBeenNthCalledWith(
      5,
      'dev',
      'mcp.call',
      {
        server: 'files',
        tool: 'read_file',
        arguments: {},
        max_bytes: 51200,
      },
      { deadlineMs: 25 },
    )
    expect(request).toHaveBeenNthCalledWith(
      6,
      'dev',
      'mcp.reload',
      { servers: ['files'], timeout_ms: 50 },
      { deadlineMs: 5_050 },
    )
  })

  it('uses flat tools and explicit targets for node list continuations', async () => {
    const { port } = makeRpc((_node, method) =>
      method === 'mcp.list'
        ? {
            servers: [
              { server: 'files', tools: [{ name: 'read_file' }], next_selector: ['33-64'] },
            ],
          }
        : {
            servers: [
              {
                server: 'files',
                resources: [{ uri: 'memo://a' }],
                templates: [],
                next_selector: ['2-3'],
              },
            ],
          },
    )
    const source = mcpSource(port)

    const list = await source.list(scope, 'files', undefined, 'flat')
    expect(list.text).toContain(
      'next: mcp_ls { target: "ws:proj", server: "files", selector: ["33-64"] }',
    )
    const resources = await source.resources(scope, 'files', undefined, 'flat')
    expect(resources.text).toContain(
      'next: mcp_res_ls { target: "ws:proj", server: "files", selector: ["2-3"] }',
    )
  })

  it('uses node targets in flat continuations for node-resident servers', async () => {
    const { port } = makeRpc((_node, method) =>
      method === 'mcp.list'
        ? {
            servers: [
              { server: 'files', tools: [{ name: 'read_file' }], next_selector: ['33-64'] },
            ],
          }
        : {
            value: {
              server: 'files',
              contents: [{ uri: 'memo://a', text: '1:a' }],
              first_line: 1,
              last_line: 1,
              total_lines: 2,
              truncated: true,
              next_selector: ['2-2'],
            },
            facts: mcpFacts,
          },
    )
    const source = mcpSource(port)
    const node = { node: 'dev' }

    const list = await source.list(node, 'files', undefined, 'flat')
    expect(list.text).toContain(
      'next: mcp_ls { target: "node:dev", server: "files", selector: ["33-64"] }',
    )
    const resource = await source.resource(node, 'files', 'memo://a', undefined, undefined, 'flat')
    expect(resource.text).toContain(
      'next: mcp_res { target: "node:dev", server: "files", uri: "memo://a", selector: ["2-2"] }',
    )
  })

  it('uses request deadlines for flat calls and reload waits', async () => {
    const { port, request } = makeRpc((_node, method) =>
      method === 'mcp.call'
        ? { value: { content: [{ type: 'text', text: 'ok' }] }, facts: mcpFacts }
        : { workspace: 'proj', servers: [{ server: 'files', status: 'running' }] },
    )
    const source = mcpSource(port)
    const controller = new AbortController()

    await source.call(scope, 'files', 'ping', {}, undefined, 'flat', {
      deadlineMs: 5,
      signal: controller.signal,
    })
    expect(request).toHaveBeenCalledWith(
      'dev',
      'mcp.call',
      {
        workspace: 'proj',
        server: 'files',
        tool: 'ping',
        arguments: {},
        max_bytes: 51200,
      },
      { deadlineMs: 5, signal: controller.signal },
    )

    const reloaded = await source.reload(scope, 'files', 2500)
    expect(reloaded.text).toBe('files: running')
    // The wait budget is its own field; the transport deadline is larger so the
    // node's structured timeout can still answer within it.
    expect(request).toHaveBeenCalledWith(
      'dev',
      'mcp.reload',
      { workspace: 'proj', servers: ['files'], timeout_ms: 2500 },
      { deadlineMs: 7_500 },
    )
  })

  it('keeps a reload deadline inside the largest timer a link can hold', async () => {
    const { port, request } = makeRpc(() => ({ servers: [] }))
    const source = mcpSource(port)

    // A budget at the timer's own bound must not add headroom past it: an
    // overflowing delay fires at once instead of waiting.
    await source.reload({ node: 'dev' }, undefined, 2_147_483_647)
    expect(request).toHaveBeenCalledWith(
      'dev',
      'mcp.reload',
      { timeout_ms: 2_147_483_647 },
      { deadlineMs: 2_147_483_647 },
    )

    // An ordinary budget keeps its reserve.
    await source.reload({ node: 'dev' }, 'files', 25)
    expect(request).toHaveBeenLastCalledWith(
      'dev',
      'mcp.reload',
      { servers: ['files'], timeout_ms: 25 },
      { deadlineMs: 5_025 },
    )
  })

  it('gives the node-resident reload timeout a complete flat node target', async () => {
    const message =
      'dev: the MCP reload of the node-resident MCP servers is still running after 25 ms; it continues, so observe it with mcp.list'
    const wire = {
      reason: 'mcp_reload_in_progress',
      target: 'node',
      scope: 'node',
      timeout: 25,
      server: 'files',
    }
    // The transport raises the wire failure; a core-side caller may raise the
    // same body itself. Both reach the model with one parsed target.
    for (const thrown of [
      new SigilError('timeout', message, { data: wire }),
      new CoreError('timeout', message, wire),
    ]) {
      const source = mcpSource(
        makeRpc(() => {
          throw thrown
        }).port,
      )
      const failure: unknown = await source
        .reload({ node: 'dev' }, 'files', 25)
        .catch((error: unknown) => error)

      expect(failure).toBeInstanceOf(CoreError)
      expect(failure).toMatchObject({ code: 'timeout', message })
      expect(failure).toMatchObject({ data: { ...wire, target: 'node:dev' } })
      // The rewritten field is exactly what the shared target parser accepts.
      const data = (failure as CoreError).data as { readonly target: string }
      expect(parseTarget(data.target)).toEqual({ kind: 'node', node: 'dev' })
    }
  })

  it('leaves a workspace timeout and every other failure untouched', async () => {
    const workspaceTimeout = new SigilError(
      'timeout',
      'the MCP reload of workspace "proj" is still running after 25 ms',
      {
        data: {
          reason: 'mcp_reload_in_progress',
          target: 'ws:proj',
          workspace: 'proj',
          timeout: 25,
        },
      },
    )
    const unrelated = new SigilError('mcp_unavailable', 'no MCP runtime is mounted', {
      data: { reason: 'invalid_params' },
    })
    const otherReason = new CoreError('timeout', 'slow', {
      reason: 'lsp_reload_in_progress',
      target: 'node',
    })
    const defect = new RangeError('boom')
    const cases: readonly {
      readonly target: typeof scope | { readonly node: string }
      readonly thrown: unknown
    }[] = [
      { target: scope, thrown: workspaceTimeout },
      { target: { node: 'dev' }, thrown: unrelated },
      { target: { node: 'dev' }, thrown: otherReason },
      { target: { node: 'dev' }, thrown: defect },
    ]

    for (const { target, thrown } of cases) {
      const source = mcpSource(
        makeRpc(() => {
          throw thrown
        }).port,
      )
      // Identity, not just shape: an untouched failure is the very object thrown.
      await expect(source.reload(target, 'files', 25)).rejects.toBe(thrown)
    }
  })

  it('keeps a fitting answer as the upstream value and its own body', async () => {
    const upstream = {
      content: [
        { type: 'text', text: 'first' },
        { type: 'text', text: 'second' },
      ],
    }
    const { port } = makeRpc(() => ({ value: upstream, facts: mcpFacts }))
    const source = mcpSource(port)

    const call = await source.call(scope, 'files', 'read_file', {}, 4096)

    expect(call.value).toBe(upstream)
    expect(call.text).toBe('first\nsecond')
  })

  it('renders a stored answer as its tail, its skipped blocks and a result hint', async () => {
    const summary = {
      result: 'tail line\n',
      bytes: 70_000,
      complete: true,
      parts: [
        { index: 0, kind: 'text', bytes: 69_984, stored: true },
        { index: 1, kind: 'image', mime: 'image/png', bytes: 16, stored: false },
      ],
    }
    const facts = {
      ...mcpFacts,
      bytes_seen: 70_000,
      bytes_kept: 70_000,
      total_lines: 1_200,
    }
    const { port, request } = makeRpc(() => ({
      value: summary,
      id: '3-1k',
      facts,
    }))
    const source = mcpSource(port)

    const call = await source.call(scope, 'files', 'read_file', {})

    expect(call.value).toBe(summary)
    expect(call.text).toContain('tail line')
    expect(call.text).toContain('1 block(s) not stored: image image/png (16 B)')
    expect(call.text).toContain(
      '1200 lines stored; read with result { node: "dev", workspace: "proj", id: "3-1k", selector: ["-200"] }',
    )
    const flat = await source.call(scope, 'files', 'read_file', {}, undefined, 'flat')
    expect(flat.text).toContain(
      '1200 lines stored; read with result_read { target: "ws:proj", id: "3-1k", selector: ["-200"] }',
    )
    expect(request).toHaveBeenCalledWith('dev', 'mcp.call', {
      workspace: 'proj',
      server: 'files',
      tool: 'read_file',
      arguments: {},
      max_bytes: 51200,
    })
  })

  it('refuses a static resource answer that was stored as a result', async () => {
    const summary = {
      result: 'body\n',
      bytes: 4,
      complete: true,
      parts: [{ index: 0, kind: 'text', bytes: 4, stored: true }],
    }
    const { port } = makeRpc(() => ({ value: summary, id: '4-2k', facts: mcpFacts }))
    const source = mcpSource(port)

    await expect(
      source.resource(scope, 'files', 'file:///tmp/a.txt', undefined, 8192),
    ).rejects.toMatchObject({ code: 'bad_frame', data: { reason: 'static_result', id: '4-2k' } })
  })

  it('renders a text resource continuation from the node selector', async () => {
    const value = {
      server: 'files',
      contents: [
        { uri: 'file:///tmp/a.txt', text: '1:a' },
        { uri: 'file:///tmp/other.txt', text: '' },
      ],
      first_line: 1,
      last_line: 1,
      total_lines: 301,
      truncated: true,
      next_selector: ['2-301'],
    }
    const { port } = makeRpc(() => ({
      value,
      facts: mcpFacts,
    }))
    const source = mcpSource(port)
    const read = await source.resource(scope, 'files', 'memo://requested')

    // The node already paged the text; the host adds no second page and no id.
    expect(read.value).toBe(value)
    expect(read.text).toContain('1:a')
    expect(read.text).not.toContain('1:a\n\nnext:')
    expect(read.text).toContain(
      'next: mcp { action: "resource", node: "dev", workspace: "proj", server: "files", uri: "memo://requested", selector: ["2-301"] }',
    )
    const flat = await source.resource(
      scope,
      'files',
      'memo://requested',
      undefined,
      undefined,
      'flat',
    )
    expect(flat.text).toContain(
      'next: mcp_res { target: "ws:proj", server: "files", uri: "memo://requested", selector: ["2-301"] }',
    )
  })

  it('does not call an out-of-range page an empty resource', async () => {
    const value = {
      server: 'files',
      contents: [],
      first_line: 1,
      last_line: 0,
      total_lines: 301,
      truncated: false,
    }
    const { port } = makeRpc(() => ({ value, facts: mcpFacts }))
    const source = mcpSource(port)

    const read = await source.resource(scope, 'files', 'file:///tmp/a.txt', ['400-400'])

    expect(read.value).toBe(value)
    expect(read.text).toBe('(empty page)')
  })

  it('keeps the legacy whole describe document when no selector is passed', async () => {
    const tool = { name: 'read_file' }
    const sdk = '## read_file\n\ntype Files_ReadFileArgs = Record<string, unknown>;\n'
    const { port } = makeRpc(() => ({ tool, sdk }))
    const source = mcpSource(port)

    // The grouped `mcp { action: "describe" }` projection: unnumbered, whole.
    const described = await source.describe(scope, 'files', 'read_file')

    expect(described.value).toStrictEqual({ tool, sdk })
    expect(described.text).toBe(sdk)
  })

  it('pages the static describe sdk text instead of returning it whole', async () => {
    const sdk = '## read_file\n\ntype Files_ReadFileArgs = Record<string, unknown>;\n'
    const { port, request } = makeRpc(() => ({
      tool: { name: 'read_file' },
      sdk,
    }))
    const source = mcpSource(port)

    const described = await source.describe(scope, 'files', 'read_file', ['3-3'])

    expect(described.text).toBe('3:type Files_ReadFileArgs = Record<string, unknown>;')
    expect(described.value).toStrictEqual({
      server: 'files',
      tool: 'read_file',
      first_line: 3,
      last_line: 3,
      total_lines: 3,
      truncated: false,
    })
    expect(request).toHaveBeenCalledWith('dev', 'mcp.describe', {
      workspace: 'proj',
      server: 'files',
      tool: 'read_file',
    })

    const empty = await source.describe(scope, 'files', 'read_file', ['4-4'])
    expect(empty.value).toMatchObject({ total_lines: 3, last_line: 0 })
    expect(empty.text).toBe('(empty page)')
  })

  it('continues a long describe page under the same tool call', async () => {
    const sdk = Array.from({ length: 2001 }, (_, index) => `line ${index + 1}`).join('\n')
    const { port } = makeRpc(() => ({ tool: { name: 'read_file' }, sdk }))
    const source = mcpSource(port)

    const first = await source.describe(scope, 'files', 'read_file', [])

    expect(first.value).toMatchObject({
      total_lines: 2001,
      truncated: true,
      next_selector: ['folded:2001-2001'],
    })
    expect(first.text).toContain(
      'next: mcp { action: "describe", node: "dev", workspace: "proj", server: "files", tool: "read_file", selector: ["folded:2001-2001"] }',
    )
    const flat = await source.describe(scope, 'files', 'read_file', [], 'flat')
    expect(flat.text).toContain(
      'next: mcp_tool_describe { target: "ws:proj", server: "files", tool: "read_file", selector: ["folded:2001-2001"] }',
    )

    const continuation = await source.describe(scope, 'files', 'read_file', ['folded:2001-2001'])
    expect(continuation.text).toBe('2001:line 2001')
    expect(continuation.value).toMatchObject({ total_lines: 2001, truncated: false })
  })

  it('requires a resolved target', async () => {
    const source = mcpSource({ request: vi.fn() })
    await expect(source.list(undefined)).rejects.toMatchObject({ code: 'target_required' })
  })
})

/** A node link that fails if a global MCP call ever reaches a node. */
const unusedRpc = (): RpcPort =>
  makeRpc(() => {
    throw new Error('a node must never answer a global MCP call')
  }).port

function hostPort(list: HostMcpPort['list'], call: HostMcpPort['call']): HostMcpPort {
  return {
    list,
    call,
    resources: vi.fn(),
    resource: vi.fn(),
    describe: vi.fn(),
    reload: vi.fn(),
  }
}

describe('host MCP plane', () => {
  it('lists the host catalog through the same renderer a node page uses', async () => {
    const rows = [
      {
        server: 'files',
        tools: [{ name: 'read_file' }],
        total: 40,
        truncated: true,
        next_selector: ['33-64'],
      },
    ]
    const list = vi.fn(async () => rows)
    const call = vi.fn()
    const source = mcpSource(unusedRpc(), hostPort(list, call))

    const outcome = await source.hostList('files', ['1-32'])

    expect(outcome.text).toBe(
      'files: tools [read_file]\nnext: mcp_ls { target: "global", server: "files", selector: ["33-64"] }',
    )
    expect(outcome.value).toStrictEqual({ servers: rows })
    expect(list.mock.calls).toEqual([['files', ['1-32']]])
    expect(call).not.toHaveBeenCalled()
  })

  it('forwards the budget and signal and renders a fitting host answer', async () => {
    const upstream = { content: [{ type: 'text', text: 'ok' }], isError: false }
    const call = vi.fn(async () => ({ value: upstream, facts: mcpFacts }))
    const source = mcpSource(unusedRpc(), hostPort(vi.fn(), call))
    const controller = new AbortController()

    const outcome = await source.hostCall(
      'files',
      'read_file',
      { path: '/tmp/a' },
      { timeout: 1500, signal: controller.signal, agent: 'agent' },
    )

    expect(outcome.value).toBe(upstream)
    expect(outcome.text).toBe('ok')
    expect(call.mock.calls).toEqual([
      [
        'files',
        'read_file',
        { path: '/tmp/a' },
        { timeout: 1500, signal: controller.signal, agent: 'agent' },
      ],
    ])
  })

  it('keeps a tool-level isError answer a successful host call', async () => {
    const upstream = { content: [{ type: 'text', text: 'bad arguments' }], isError: true }
    const call = vi.fn(async () => ({ value: upstream, facts: mcpFacts }))
    const source = mcpSource(unusedRpc(), hostPort(vi.fn(), call))

    const outcome = await source.hostCall(
      'files',
      'read_file',
      {},
      { timeout: 100, agent: 'agent' },
    )

    expect(outcome.value).toBe(upstream)
    expect(outcome.text).toBe('bad arguments')
  })

  it('renders a host overflow as the node summary and a global continuation', async () => {
    const summary = {
      result: 'tail line\n',
      bytes: 70_000,
      complete: true,
      parts: [
        { index: 0, kind: 'text', bytes: 69_984, stored: true },
        { index: 1, kind: 'image', mime: 'image/png', bytes: 16, stored: false },
      ],
    }
    const facts = { ...mcpFacts, bytes_seen: 70_000, bytes_kept: 70_000, total_lines: 1_200 }
    const call = vi.fn(async () => ({ value: summary, id: '9-1k', facts }))
    const source = mcpSource(unusedRpc(), hostPort(vi.fn(), call))

    const outcome = await source.hostCall(
      'files',
      'read_file',
      {},
      { timeout: 500, agent: 'agent' },
    )

    expect(outcome.value).toBe(summary)
    expect(outcome.text).toContain('tail line')
    expect(outcome.text).toContain('1 block(s) not stored: image image/png (16 B)')
    expect(outcome.text).toContain(
      '1200 lines stored; read with result_read { target: "global", id: "9-1k", selector: ["-200"] }',
    )
  })

  it('refuses a global list and call when no host runtime is mounted', async () => {
    const source = mcpSource(unusedRpc())

    await expect(source.hostList('files')).rejects.toMatchObject({
      code: 'mcp_unavailable',
      data: { reason: 'mcp_unavailable' },
    })
    await expect(
      source.hostCall('files', 'ping', {}, { timeout: 100, agent: 'agent' }),
    ).rejects.toMatchObject({
      code: 'mcp_unavailable',
      data: { reason: 'mcp_unavailable' },
    })
  })

  it('pages global static resources with flat global continuations and no result id', async () => {
    const port: HostMcpPort = {
      ...hostPort(vi.fn(), vi.fn()),
      resources: async () => [
        {
          server: 'files',
          resources: [{ uri: 'memo://a' }],
          templates: [],
          total: 2,
          truncated: true,
          next_selector: ['2-2'],
        },
      ],
      resource: async () => ({
        value: {
          server: 'files',
          contents: [{ uri: 'memo://a', text: '1:a' }],
          first_line: 1,
          last_line: 1,
          total_lines: 2,
          truncated: true,
          next_selector: ['2-2'],
        },
        facts: mcpFacts,
      }),
    }
    const source = mcpSource(unusedRpc(), port)

    const listed = await source.hostResources('files', undefined, 'flat')
    expect(listed.text).toContain(
      'next: mcp_res_ls { target: "global", server: "files", selector: ["2-2"] }',
    )
    const read = await source.hostResource('files', 'memo://a', undefined, undefined, 'flat')
    expect(read.text).not.toContain('result_read')
    expect(read.text).toContain(
      'next: mcp_res { target: "global", server: "files", uri: "memo://a", selector: ["2-2"] }',
    )
  })
})

describe('lsp source', () => {
  it('renders diagnostics and navigation', async () => {
    const { port, request } = makeRpc((_node, method) => {
      if (method === 'workspace.status') return { lsp: [{ server: 'pyright', status: 'running' }] }
      if (method === 'lsp.diagnostics') {
        return {
          servers: [
            { server: 'pyright', diagnostics: [{ message: 'x', range: { start: { line: 2 } } }] },
          ],
        }
      }
      return {
        servers: [{ server: 'pyright', locations: [{ path: '/x/a.ts', line: 3, column: 1 }] }],
      }
    })
    const source = lspSource(port)

    const list = await source.list(scope)
    expect(list.text).toBe('pyright (running)')

    const diag = await source.query(scope, 'diagnostics', { path: 'src/a.ts' })
    expect(diag.text).toBe('pyright: 3: x')

    const def = await source.query(scope, 'definition', { path: 'src/a.ts', line: 4, column: 2 })
    expect(def.text).toBe('pyright: /x/a.ts:3:1')

    // The position crosses as the 1-based character pair the schema documents;
    // the node owns the UTF-16 conversion and needs the real line to do it.
    expect(request).toHaveBeenLastCalledWith('dev', 'lsp.definition', {
      workspace: 'proj',
      path: 'src/a.ts',
      line: 4,
      column: 2,
    })
  })
})

describe('shell source', () => {
  it('runs and starts jobs', async () => {
    const { port, request } = makeRpc((_node, method) => {
      if (method === 'shell.start') {
        return { resolved_as: 'bash', id: '3-1k', workdir: '/roots/dev/proj/src' }
      }
      return {
        resolved_as: 'bash',
        tail: { stdout: 'ok', stderr: '' },
        facts: {
          bytes_seen: 2,
          bytes_kept: 2,
          total_lines: 1,
          head_dropped: false,
          partial_first_line: false,
          source_complete: true,
          exit_code: 0,
        },
      }
    })
    const source = shellSource(port)

    const run = await source.run(scope, { workdir: 'src', command: 'true' })
    expect(run.text).toBe('[exit 0]\nok')

    const bg = await source.run(scope, {
      workdir: 'src',
      command: 'sleep 1',
      runInBackground: true,
    })
    expect(bg.text).toContain('started 3-1k')
    // The id is the job's stored result: one name for `job`, `result` and the
    // `job_finished` notice.
    expect(bg.value).toMatchObject({ id: '3-1k', resolved_as: 'bash' })

    // A description is job metadata: the background start carries it, while a
    // foreground run has no job to attach it to and its wire params stay as
    // they were.
    await source.run(scope, {
      workdir: 'src',
      command: 'sleep 2',
      runInBackground: true,
      description: 'wait a moment',
    })
    expect(request).toHaveBeenCalledWith('dev', 'shell.start', {
      command: 'sleep 2',
      workdir: 'src',
      max_bytes: 50 * 1024,
      workspace: 'proj',
      description: 'wait a moment',
    })

    // `shell.run` has no "no budget" state on the wire: the node kills the
    // command at its own timeout, so an omitted tool budget still crosses as one.
    expect(request).toHaveBeenNthCalledWith(1, 'dev', 'shell.run', {
      command: 'true',
      workdir: 'src',
      timeout_ms: DEFAULT_SHELL_TIMEOUT_MS,
      max_bytes: 50 * 1024,
      workspace: 'proj',
    })

    await source.run(scope, {
      workdir: 'src',
      command: 'true',
      timeoutMs: 5,
      description: 'ignored by a foreground run',
    })
    expect(request).toHaveBeenLastCalledWith('dev', 'shell.run', {
      command: 'true',
      workdir: 'src',
      timeout_ms: 5,
      max_bytes: 50 * 1024,
      workspace: 'proj',
    })
  })
})

describe('job source', () => {
  it('lists and kills a job, leaving its output to result', async () => {
    const { port, request } = makeRpc((_node, method) => {
      if (method === 'job.list') {
        return {
          jobs: [
            {
              id: '3-1k',
              kind: 'bash',
              label: 'x',
              status: 'running',
              started_at: 1,
              bytes: 64,
              lines: 2,
            },
          ],
        }
      }
      return {
        outcome: 'cancellation-requested',
        job: {
          id: '3-1k',
          kind: 'bash',
          label: 'x',
          status: 'stopping',
          started_at: 1,
          bytes: 64,
          lines: 2,
        },
      }
    })
    const source = jobSource(port)

    const list = await source.list(scope)
    expect(list.text).toBe('3-1k (running) bash: x — 64 B, 2 lines')
    expect(request).toHaveBeenCalledWith('dev', 'job.list', {})

    // The id is the job's result, so killing is addressed by it and the node
    // travels in the scope rather than inside the id.
    const killed = await source.kill({ node: 'dev', id: '3-1k' })
    expect(killed.text).toBe('killed 3-1k (cancellation-requested)')
    expect(request).toHaveBeenLastCalledWith('dev', 'job.kill', { id: '3-1k' })
  })
})

describe('fs source wire shape', () => {
  it('crosses the selector and the budget, never a window', async () => {
    const { port, request } = makeRpc((_node, method) => {
      if (method === 'fs.stat') return { kind: 'file' }
      return {
        path: '/roots/dev/proj/src/a.ts',
        text: '100:a\n101:b',
        first_line: 1,
        last_line: 101,
        total_lines: 120,
        truncated: false,
        version: 'v1',
        resolved_as: 'literal',
      }
    })
    const source = fsSource(port)

    const outcome = await source.read(scope, 'src/a.ts', {
      selector: ['100-200'],
      maxBytes: 8192,
      mode: 'text',
    })

    expect(outcome.text).toBe('100:a\n101:b')
    expect(request).toHaveBeenLastCalledWith('dev', 'fs.read', {
      path: 'src/a.ts',
      workspace: 'proj',
      selector: ['100-200'],
      max_bytes: 8192,
    })
    // The old window fields are gone from the request, not merely unused.
    const params = request.mock.calls.at(-1)?.[2] as Record<string, unknown>
    expect(Object.keys(params).sort()).toEqual(['max_bytes', 'path', 'selector', 'workspace'])
  })
})
