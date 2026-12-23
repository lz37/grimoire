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

const listPage = {
  text: '1:| Server | Tool | Description |\n2:| --- | --- | --- |\n3:| files | read_file | Read one file |',
  first_line: 1,
  last_line: 3,
  total_lines: 3,
  truncated: false,
}

const resourcesPage = {
  text: '1:| Server | Kind | Address | Name | Media type | Description |\n2:| --- | --- | --- | --- | --- | --- |\n3:| files | resource | file:///tmp/a.txt |  | text/plain |  |',
  first_line: 1,
  last_line: 3,
  total_lines: 3,
  truncated: false,
}

describe('mcp source', () => {
  it('keeps pending configuration out of the catalog and its pagination', async () => {
    const page = { ...listPage, truncated: true, total_lines: 4, next_selector: ['4-4'] }
    const { port } = makeRpc(() => ({
      servers: [],
      page,
      pending_config: [
        { family: 'mcp', kind: 'added', server: 'new', command: 'private-command' },
        { family: 'mcp', kind: 'invalid', error: 'private-error' },
        { family: 'mcp', kind: 'added', server: 'inject\nmore' },
      ],
    }))
    const list = await mcpSource(port).list(scope)
    expect(list.value).toMatchObject({ page, servers: [] })
    expect(list.text).toContain('next: mcp_ls')
    expect(list.text).toContain('[config changed] target=ws:proj')
    expect(list.text).toContain('mcp_reload {"target":"ws:proj","server":"new","timeout":30000}')
    expect(list.text).toContain('invalid configuration')
    expect(list.text).not.toMatch(/private-|inject/)
  })

  it('preserves an idle refusal and names the pending definition on the requested node', async () => {
    const data = {
      reason: 'idle_stopped',
      pending_config: [{ family: 'mcp', kind: 'modified', server: 'docs' }],
    }
    const { port } = makeRpc(() => {
      throw new SigilError('mcp_unavailable', 'stopped', { data })
    })
    await expect(mcpSource(port).list({ node: 'dev' }, 'docs')).rejects.toMatchObject({
      code: 'mcp_unavailable',
      data,
      message: expect.stringContaining(
        'mcp_reload {"target":"node:dev","server":"docs","timeout":30000}',
      ),
    })
  })

  it('uses a seconds budget for workspace LSP hints, never suggesting reload for watch failures', async () => {
    const { port } = makeRpc(() => ({
      workspace: 'proj',
      servers: [],
      page: listPage,
      pending_config: [
        { family: 'lsp', kind: 'modified', server: 'ts' },
        { family: 'lsp', kind: 'watch_failed' },
      ],
    }))
    const status = await lspSource(port).query(scope, 'status', {})
    expect(status.text).toContain('lsp_reload {"target":"ws:proj","server":"ts","timeout":30}')
    expect(status.text).toContain('watcher unavailable')
    expect(status.text?.match(/lsp_reload/g)).toHaveLength(1)
  })
  it('forwards the native catalog, resource listing and call with a workspace', async () => {
    const { port, request } = makeRpc((_node, method) => {
      if (method === 'mcp.list') {
        return {
          servers: [{ server: 'files', tools: [{ name: 'read_file' }], total: 1 }],
          page: listPage,
        }
      }
      if (method === 'mcp.resources') {
        return {
          servers: [
            {
              server: 'files',
              resources: [{ uri: 'file:///tmp/a.txt', mimeType: 'text/plain' }],
              templates: [],
              total: 1,
            },
          ],
          page: resourcesPage,
        }
      }
      return {
        value: { content: [{ type: 'text', text: 'ok' }], isError: false },
        facts: mcpFacts,
      }
    })
    const source = mcpSource(port)

    const list = await source.list(scope, 'files')
    expect(list.text).toBe(listPage.text)
    expect(list.value).toMatchObject({ servers: [{ server: 'files', total: 1 }], page: listPage })

    const resources = await source.resources(scope, 'files')
    expect(resources.text).toBe(resourcesPage.text)
    expect(resources.value).toMatchObject({ page: resourcesPage })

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
    const describePage = {
      text: '1:## read_file',
      first_line: 1,
      last_line: 1,
      total_lines: 1,
      truncated: false,
    }
    const resourcePage = {
      text: '1:a',
      first_line: 1,
      last_line: 1,
      total_lines: 1,
      truncated: false,
    }
    const { port, request } = makeRpc((_node, method) => {
      if (method === 'mcp.list') {
        return {
          servers: [{ server: 'files', tools: [{ name: 'read_file' }], total: 1 }],
          page: listPage,
        }
      }
      if (method === 'mcp.describe') {
        return { tool: { name: 'read_file' }, page: describePage }
      }
      if (method === 'mcp.resources') {
        return {
          servers: [{ server: 'files', resources: [{ uri: 'memo://a' }], templates: [], total: 1 }],
          page: resourcesPage,
        }
      }
      if (method === 'mcp.resource') {
        return {
          value: { server: 'files', contents: [{ uri: 'memo://a' }], page: resourcePage },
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
    await source.describe(node, 'files', 'read_file', ['folded:1-1'])
    await source.resources(node, 'files')
    await source.resource(node, 'files', 'memo://a')
    await source.call(node, 'files', 'read_file', {}, undefined, { deadlineMs: 25 })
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
    expect(request).toHaveBeenNthCalledWith(2, 'dev', 'mcp.describe', {
      server: 'files',
      tool: 'read_file',
      selector: ['folded:1-1'],
    })
    expect(request).toHaveBeenNthCalledWith(4, 'dev', 'mcp.resource', {
      server: 'files',
      uri: 'memo://a',
    })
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

  it('adds one continuation for the whole multi-server catalog page', async () => {
    const page = {
      text: '1:| Server | Tool | Description |\n2:| --- | --- | --- |\n3:| files | read_file | Read one file |',
      first_line: 1,
      last_line: 3,
      total_lines: 42,
      truncated: true,
      next_selector: ['folded:4-43'],
    }
    const { port, request } = makeRpc(() => ({
      servers: [
        { server: 'files', tools: [{ name: 'read_file' }], total: 40 },
        { server: 'other', tools: [{ name: 'ping' }], total: 2 },
      ],
      page,
    }))
    const source = mcpSource(port)

    // The selector pages the one catalog document, so it needs no single server.
    const list = await source.list(scope, undefined, ['folded:1-3'])
    expect(request).toHaveBeenCalledWith('dev', 'mcp.list', {
      workspace: 'proj',
      selector: ['folded:1-3'],
    })
    expect(list.text).toBe(
      `${page.text}\nnext: mcp_ls { target: "ws:proj", selector: ["folded:4-43"] }`,
    )
    expect(list.text?.match(/next: mcp_ls/gu)).toHaveLength(1)
  })

  it('forwards a raw selector to the node unchanged', async () => {
    const page = {
      text: '',
      first_line: 1,
      last_line: 0,
      total_lines: 0,
      truncated: false,
    }
    const { port, request } = makeRpc(() => ({ servers: [], page }))
    const source = mcpSource(port)

    const list = await source.list(scope, undefined, ['raw'])

    // Raw is the wire's own modifier: the node drops the numbering, this side
    // does not rewrite the token list.
    expect(request).toHaveBeenCalledWith('dev', 'mcp.list', {
      workspace: 'proj',
      selector: ['raw'],
    })
    expect(list.text).toBe('')
  })

  it('keeps the named server in a catalog and resource continuation', async () => {
    const listWithNext = {
      text: '1:| Server | Tool | Description |',
      first_line: 1,
      last_line: 1,
      total_lines: 42,
      truncated: true,
      next_selector: ['folded:33-64'],
    }
    const resourcesWithNext = {
      text: '1:| Server | Kind | Address | Name | Media type | Description |',
      first_line: 1,
      last_line: 1,
      total_lines: 6,
      truncated: true,
      next_selector: ['folded:2-3'],
    }
    const { port } = makeRpc((_node, method) =>
      method === 'mcp.list'
        ? {
            servers: [{ server: 'files', tools: [{ name: 'read_file' }], total: 40 }],
            page: listWithNext,
          }
        : {
            servers: [
              { server: 'files', resources: [{ uri: 'memo://a' }], templates: [], total: 2 },
            ],
            page: resourcesWithNext,
          },
    )
    const source = mcpSource(port)

    const list = await source.list(scope, 'files')
    expect(list.text).toContain(
      'next: mcp_ls { target: "ws:proj", server: "files", selector: ["folded:33-64"] }',
    )
    const resources = await source.resources(scope, 'files')
    expect(resources.text).toContain(
      'next: mcp_res_ls { target: "ws:proj", server: "files", selector: ["folded:2-3"] }',
    )
  })

  it('uses node targets in continuations for node-resident servers', async () => {
    const nodeListPage = {
      text: '1:| Server | Tool | Description |',
      first_line: 1,
      last_line: 1,
      total_lines: 42,
      truncated: true,
      next_selector: ['folded:33-64'],
    }
    const nodeResourcePage = {
      text: '1:a',
      first_line: 1,
      last_line: 1,
      total_lines: 2,
      truncated: true,
      next_selector: ['2-2'],
    }
    const { port } = makeRpc((_node, method) =>
      method === 'mcp.list'
        ? {
            servers: [{ server: 'files', tools: [{ name: 'read_file' }], total: 40 }],
            page: nodeListPage,
          }
        : {
            value: { server: 'files', contents: [{ uri: 'memo://a' }], page: nodeResourcePage },
            facts: mcpFacts,
          },
    )
    const source = mcpSource(port)
    const node = { node: 'dev' }

    const list = await source.list(node, 'files')
    expect(list.text).toContain(
      'next: mcp_ls { target: "node:dev", server: "files", selector: ["folded:33-64"] }',
    )
    const resource = await source.resource(node, 'files', 'memo://a')
    expect(resource.text).toContain(
      'next: mcp_res { target: "node:dev", server: "files", uri: "memo://a", selector: ["2-2"] }',
    )
  })

  it('uses request deadlines for calls and reload waits', async () => {
    const { port, request } = makeRpc((_node, method) =>
      method === 'mcp.call'
        ? { value: { content: [{ type: 'text', text: 'ok' }] }, facts: mcpFacts }
        : { workspace: 'proj', servers: [{ server: 'files', status: 'running' }] },
    )
    const source = mcpSource(port)
    const controller = new AbortController()

    await source.call(scope, 'files', 'ping', {}, undefined, {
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

  it('distinguishes a stored rejection from a transport error and still supplies its read hint', async () => {
    const { port } = makeRpc(() => ({
      value: { isError: true, result: 'invalid input', bytes: 70000, complete: true, parts: [] },
      id: '3-1k',
      facts: mcpFacts,
    }))
    const call = await mcpSource(port).call(scope, 'files', 'read_file', {})
    expect(call.isError).toBe(true)
    expect(call.execution).toEqual({
      target: 'ws:proj',
      server: 'files',
      tool: 'read_file',
      facts: mcpFacts,
      stored: { id: '3-1k', selector: ['1-1'] },
    })
    expect(JSON.parse(call.text!)).toEqual({
      isError: true,
      content: expect.stringMatching(/invalid input[\s\S]+result_read .*ws:proj.*3-1k/u),
    })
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

    await expect(source.resource(scope, 'files', 'file:///tmp/a.txt')).rejects.toMatchObject({
      code: 'bad_frame',
      data: { reason: 'static_result', id: '4-2k' },
    })
  })

  it('forwards a text resource page and its node selector', async () => {
    const page = {
      text: '1:a',
      first_line: 1,
      last_line: 1,
      total_lines: 301,
      truncated: true,
      next_selector: ['folded:2-301'],
    }
    const result = {
      value: {
        server: 'files',
        contents: [
          { uri: 'file:///tmp/a.txt', mimeType: 'text/plain' },
          { uri: 'file:///tmp/other.txt' },
        ],
        page,
      },
      facts: mcpFacts,
    }
    const { port } = makeRpc(() => result)
    const source = mcpSource(port)
    const read = await source.resource(scope, 'files', 'memo://requested')

    // The node already paged the text; the host adds no second page and no id.
    expect(read.value).toBe(result)
    expect(read.text).toBe(
      `${page.text}\nnext: mcp_res { target: "ws:proj", server: "files", uri: "memo://requested", selector: ["folded:2-301"] }`,
    )
  })

  it('forwards an empty resource page verbatim', async () => {
    const page = {
      text: '',
      first_line: 1,
      last_line: 0,
      total_lines: 301,
      truncated: false,
    }
    const result = { value: { server: 'files', contents: [], page }, facts: mcpFacts }
    const { port } = makeRpc(() => result)
    const source = mcpSource(port)

    const read = await source.resource(scope, 'files', 'file:///tmp/a.txt', ['folded:400-400'])

    expect(read.value).toBe(result)
    expect(read.text).toBe('')
  })

  it('forwards the node describe page verbatim', async () => {
    const page = {
      text: '1:## read_file\n2:\n3:type Files_ReadFileArgs = Record<string, unknown>;',
      first_line: 1,
      last_line: 3,
      total_lines: 3,
      truncated: false,
    }
    const result = { tool: { name: 'read_file' }, page }
    const { port, request } = makeRpc(() => result)
    const source = mcpSource(port)

    const described = await source.describe(scope, 'files', 'read_file')

    expect(described.value).toBe(result)
    expect(described.text).toBe(page.text)
    // No selector names the default window; the node owns the fold and the cut.
    expect(request).toHaveBeenCalledWith('dev', 'mcp.describe', {
      workspace: 'proj',
      server: 'files',
      tool: 'read_file',
    })
  })

  it('continues a long describe page under the same tool call', async () => {
    const { port, request } = makeRpc((_node, _method, params) => {
      const selector =
        typeof params === 'object' && params !== null && 'selector' in params
          ? params.selector
          : undefined
      if (!Array.isArray(selector) || selector.length === 0) {
        return {
          tool: { name: 'read_file' },
          page: {
            text: '1:## read_file',
            first_line: 1,
            last_line: 1,
            total_lines: 2001,
            truncated: true,
            next_selector: ['folded:2001-2001'],
          },
        }
      }
      return {
        tool: { name: 'read_file' },
        page: {
          text: '2001:line 2001',
          first_line: 2001,
          last_line: 2001,
          total_lines: 2001,
          truncated: false,
        },
      }
    })
    const source = mcpSource(port)

    const first = await source.describe(scope, 'files', 'read_file', [])

    expect(request).toHaveBeenNthCalledWith(1, 'dev', 'mcp.describe', {
      workspace: 'proj',
      server: 'files',
      tool: 'read_file',
      selector: [],
    })
    expect(first.value).toMatchObject({
      page: { total_lines: 2001, truncated: true, next_selector: ['folded:2001-2001'] },
    })
    expect(first.text).toContain(
      'next: mcp_tool_describe { target: "ws:proj", server: "files", tool: "read_file", selector: ["folded:2001-2001"] }',
    )

    const continuation = await source.describe(scope, 'files', 'read_file', ['folded:2001-2001'])
    expect(continuation.text).toBe('2001:line 2001')
    expect(continuation.value).toMatchObject({ page: { total_lines: 2001, truncated: false } })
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
  it('forwards the host catalog page and its one continuation', async () => {
    const page = {
      text: '1:| Server | Tool | Description |\n2:| --- | --- | --- |\n3:| files | read_file | Read one file |',
      first_line: 1,
      last_line: 3,
      total_lines: 42,
      truncated: true,
      next_selector: ['folded:4-43'],
    }
    const result = {
      servers: [{ server: 'files', tools: [{ name: 'read_file' }], total: 40 }],
      page,
    }
    const list = vi.fn(async () => result)
    const call = vi.fn()
    const source = mcpSource(unusedRpc(), hostPort(list, call))

    const outcome = await source.hostList('files', ['folded:1-3'])

    expect(outcome.text).toBe(
      `${page.text}\nnext: mcp_ls { target: "global", server: "files", selector: ["folded:4-43"] }`,
    )
    expect(outcome.value).toBe(result)
    expect(list.mock.calls).toEqual([['files', ['folded:1-3']]])
    expect(call).not.toHaveBeenCalled()

    // One catalog page over every host server continues without a server field.
    const whole = await source.hostList()
    expect(whole.text).toContain('next: mcp_ls { target: "global", selector: ["folded:4-43"] }')
  })

  it('forwards the host describe page and continues with server and tool', async () => {
    const page = {
      text: '1:## read_file\n2:type Files_ReadFileArgs = Record<string, unknown>;',
      first_line: 1,
      last_line: 2,
      total_lines: 4,
      truncated: true,
      next_selector: ['folded:3-4'],
    }
    const described = { tool: { name: 'read_file' }, page }
    const describeTool = vi.fn(async () => described)
    const source = mcpSource(unusedRpc(), { ...hostPort(vi.fn(), vi.fn()), describe: describeTool })

    const outcome = await source.hostDescribe('files', 'read_file', ['folded:1-2'])

    expect(describeTool).toHaveBeenCalledWith('files', 'read_file', ['folded:1-2'])
    expect(outcome.value).toBe(described)
    expect(outcome.text).toBe(
      `${page.text}\nnext: mcp_tool_describe { target: "global", server: "files", tool: "read_file", selector: ["folded:3-4"] }`,
    )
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

  it('keeps the host answer intact but flags tool rejection without rendering private metadata', async () => {
    const upstream = {
      content: [
        { type: 'text', text: 'bad arguments' },
        {
          type: 'resource',
          resource: { uri: 'file:///test', text: 'detail', _meta: { trace: 'private' } },
          _meta: { internal: 'private' },
        },
      ],
      isError: true,
      _meta: { internal: 'private' },
    }
    const call = vi.fn(async () => ({ value: upstream, facts: mcpFacts }))
    const source = mcpSource(unusedRpc(), hostPort(vi.fn(), call))

    const outcome = await source.hostCall(
      'files',
      'read_file',
      {},
      { timeout: 100, agent: 'agent' },
    )

    expect(outcome.value).toBe(upstream)
    expect(outcome.isError).toBe(true)
    expect(JSON.parse(outcome.text!)).toEqual({
      isError: true,
      content:
        'bad arguments\n{"type":"resource","resource":{"uri":"file:///test","text":"detail"}}',
    })
    expect(upstream.content[1]?.resource?._meta.trace).toBe('private')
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
    expect(outcome.execution).toEqual({
      target: 'global',
      server: 'files',
      tool: 'read_file',
      facts,
      stored: { id: '9-1k', selector: ['-200'] },
    })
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

  it('forwards global static resource pages with global continuations and no result id', async () => {
    const hostListingPage = {
      text: '1:| Server | Kind | Address | Name | Media type | Description |\n2:| --- | --- | --- | --- | --- | --- |\n3:| files | resource | memo://a |  |  |  |',
      first_line: 1,
      last_line: 3,
      total_lines: 6,
      truncated: true,
      next_selector: ['folded:4-6'],
    }
    const hostResourcePage = {
      text: '1:a',
      first_line: 1,
      last_line: 1,
      total_lines: 2,
      truncated: true,
      next_selector: ['2-2'],
    }
    const port: HostMcpPort = {
      ...hostPort(vi.fn(), vi.fn()),
      resources: async () => ({
        servers: [{ server: 'files', resources: [{ uri: 'memo://a' }], templates: [], total: 2 }],
        page: hostListingPage,
      }),
      resource: async () => ({
        value: { server: 'files', contents: [{ uri: 'memo://a' }], page: hostResourcePage },
        facts: mcpFacts,
      }),
    }
    const source = mcpSource(unusedRpc(), port)

    const listed = await source.hostResources('files')
    expect(listed.text).toContain(
      'next: mcp_res_ls { target: "global", server: "files", selector: ["folded:4-6"] }',
    )
    const read = await source.hostResource('files', 'memo://a')
    expect(read.text).not.toContain('result_read')
    expect(read.text).toBe(
      `${hostResourcePage.text}\nnext: mcp_res { target: "global", server: "files", uri: "memo://a", selector: ["2-2"] }`,
    )
  })
})

describe('lsp source', () => {
  it('preserves native diagnostics and navigation pages', async () => {
    const { port, request } = makeRpc((_node, method) => {
      const page = { first_line: 1, last_line: 1, total_lines: 1, truncated: false }
      const identity = { workspace: 'proj', path: 'src/a.ts' }
      if (method === 'workspace.status') {
        return {
          lsp: [{ server: 'pyright', status: 'running' }],
          page: {
            ...page,
            text: '3:| pyright | running |',
            first_line: 3,
            last_line: 3,
            total_lines: 4,
            truncated: true,
            next_selector: ['4-4'],
          },
        }
      }
      if (method === 'lsp.diagnostics') {
        return { ...identity, version: 1, page: { ...page, text: '1:| pyright | 3 | x |' } }
      }
      return { ...identity, page: { ...page, text: '1:| pyright | src/a.ts | 3 | 1 |' } }
    })
    const source = lspSource(port)

    const list = await source.list(scope)
    expect(list.text).toBe(
      '3:| pyright | running |\nnext: lsp_ls { target: "ws:proj", selector: ["4-4"] }',
    )
    expect(request).toHaveBeenLastCalledWith('dev', 'workspace.status', {
      name: 'proj',
      view: 'lsp',
      selector: [],
    })

    const diag = await source.query(scope, 'diagnostics', { path: 'src/a.ts' })
    expect(diag.text).toBe('1:| pyright | 3 | x |')

    const def = await source.query(scope, 'definition', { path: 'src/a.ts', line: 4, column: 2 })
    expect(def.text).toBe('1:| pyright | src/a.ts | 3 | 1 |')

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
    expect(bg.execution).toEqual({ target: 'ws:proj', stored: { id: '3-1k', selector: ['-200'] } })
    expect(run.execution).toEqual({ target: 'ws:proj' })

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
  it('asks for neutral facts once, forwards one node view, and kills by id', async () => {
    const listed = {
      id: '3-1k',
      kind: 'bash',
      label: 'x',
      status: 'running',
      started_at: 1,
      bytes: 64,
      lines: 2,
    }
    const page = {
      text: '| Target | Job | Status |\n| --- | --- | --- |\n| ws:proj | 3-1k | running |',
      first_line: 1,
      last_line: 3,
      total_lines: 3,
      truncated: true,
      next_selector: ['folded:3-'],
    }
    const { port, request } = makeRpc((_node, method, params) => {
      if (method === 'job.list') {
        // A view request names the target and the selector; the neutral request
        // carries neither and answers the complete retained facts.
        return params !== null && typeof params === 'object' && 'view' in params
          ? { jobs: [listed], total: 9, page }
          : { jobs: [listed], total: 9 }
      }
      return { outcome: 'cancellation-requested', job: listed }
    })
    const source = jobSource(port)

    const jobs = await source.list(scope)
    expect(jobs.map((row) => row.id)).toEqual(['3-1k'])
    expect(request).toHaveBeenNthCalledWith(1, 'dev', 'job.list', {})

    // The node's page is the answer: the source forwards its rows and fields
    // without re-rendering or re-selecting anything.
    const viewed = await source.view({ node: 'dev', target: 'ws:proj', selector: ['folded:1-3'] })
    expect(viewed).toEqual({ jobs: [listed], total: 9, page })
    expect(request).toHaveBeenNthCalledWith(2, 'dev', 'job.list', {
      view: { target: 'ws:proj', selector: ['folded:1-3'] },
    })

    // The id is the job's result, so killing is addressed by it and the node
    // travels in the scope rather than inside the id.
    const killed = await source.kill({ node: 'dev', id: '3-1k' })
    expect(killed.text).toBe('cancellation requested for 3-1k')
    expect(killed.value).toMatchObject({ outcome: 'cancellation-requested', job: { id: '3-1k' } })
    expect(request).toHaveBeenLastCalledWith('dev', 'job.kill', { id: '3-1k' })
  })

  it('reports an already finished job without claiming it was signalled', async () => {
    const finished = {
      id: '3-2k',
      kind: 'bash',
      label: 'x',
      status: 'completed',
      started_at: 1,
      finished_at: 2,
      bytes: 64,
      lines: 2,
      detail: 'exit 0',
    }
    const { port, request } = makeRpc(() => ({ outcome: 'already-finished', job: finished }))
    const source = jobSource(port)

    const result = await source.kill({ node: 'dev', id: '3-2k' })

    expect(result.text).toBe('3-2k had already finished; nothing was signalled — exit 0')
    expect(result.value).toEqual({ outcome: 'already-finished', job: finished })
    expect(request).toHaveBeenCalledExactlyOnceWith('dev', 'job.kill', { id: '3-2k' })
  })
})

describe('fs source wire shape', () => {
  it('crosses the selector, never a window or a page budget', async () => {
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
      mode: 'text',
    })

    expect(outcome.text).toBe('100:a\n101:b')
    expect(request).toHaveBeenLastCalledWith('dev', 'fs.read', {
      path: 'src/a.ts',
      workspace: 'proj',
      selector: ['100-200'],
    })
    // The old window fields and the hidden page budget are gone from the
    // request, not merely unused.
    const params = request.mock.calls.at(-1)?.[2] as Record<string, unknown>
    expect(Object.keys(params).sort()).toEqual(['path', 'selector', 'workspace'])
  })
})
