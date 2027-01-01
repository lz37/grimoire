import { SigilError } from 'sigil'
import { describe, expect, it, vi } from 'vitest'

import { CoreError } from '#arcanist/domain/errors'
import { isRecord } from '#arcanist/domain/json'
import { parseTarget } from '#arcanist/domain/target'
import { mcpSource } from '#arcanist/sources/mcp'

import {
  listPage,
  makeRpc,
  mcpFacts,
  registerStored,
  resourcesPage,
  scope,
  storedPath,
  storedReadHint,
} from './protocol-fixtures.js'

interface ParsedRejection {
  readonly isError: unknown
  readonly content: string
}

function parseRejection(text: string | undefined): ParsedRejection {
  if (text === undefined) throw new Error('expected rejection text')
  const parsed: unknown = JSON.parse(text)
  if (!isRecord(parsed)) throw new Error('expected rejection object')
  const content = parsed['content']
  if (typeof content !== 'string') throw new Error('expected rejection content')
  return { isError: parsed['isError'], content }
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
    expect(list.text).toContain(
      'reload {"target":"ws:proj","component":"mcp","server":"new","timeout_ms":60000}',
    )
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
    const failure: unknown = await mcpSource(port)
      .list({ node: 'dev' }, 'docs')
      .catch((error: unknown) => error)
    expect(failure).toMatchObject({ code: 'mcp_unavailable', data })
    if (!(failure instanceof Error)) throw new Error('expected a failure')
    expect(failure.message).toContain(
      'reload {"target":"node:dev","component":"mcp","server":"docs","timeout_ms":60000}',
    )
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
      'dev: the MCP reload of the node-resident MCP servers is still running after 25 ms; it continues, so observe it with mcp_ls'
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
      // oxlint-disable-next-line no-await-in-loop -- each thrown failure is observed before the next
      const failure: unknown = await source
        .reload({ node: 'dev' }, 'files', 25)
        .catch((error: unknown) => error)

      if (!(failure instanceof CoreError)) throw new Error('expected a CoreError')
      expect(failure).toMatchObject({ code: 'timeout', message })
      expect(failure).toMatchObject({ data: { ...wire, target: 'node:dev' } })
      // The rewritten field is exactly what the shared target parser accepts.
      if (!isRecord(failure.data)) throw new Error('expected timeout data')
      const { target } = failure.data
      if (typeof target !== 'string') throw new Error('expected timeout target')
      expect(parseTarget(target)).toEqual({ kind: 'node', node: 'dev' })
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
      // oxlint-disable-next-line no-await-in-loop -- each untouched failure is observed before the next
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
    const call = await mcpSource(port, undefined, registerStored).call(
      scope,
      'files',
      'read_file',
      {},
    )
    expect(call.isError).toBe(true)
    expect(call.execution).toEqual({
      target: 'ws:proj',
      server: 'files',
      tool: 'read_file',
      facts: mcpFacts,
      stored: { target: 'result', path: storedPath, selector: ['1-1'] },
    })
    const parsed = parseRejection(call.text)
    expect(parsed.isError).toBe(true)
    expect(parsed.content).toContain('invalid input')
    expect(parsed.content).toContain(`read with ${storedReadHint(['1-1'])}`)
  })

  it('keeps a heavily escaped rejection valid, with the real tail and read address', async () => {
    const result = '\u0000"\\\n\u{20000}'.repeat(4500) + 'retained-end'
    const summary = { result, isError: true, bytes: 80_000, complete: true, parts: [] }
    const { port, request } = makeRpc(() => ({ value: summary, id: '3-1k', facts: mcpFacts }))
    const call = await mcpSource(port, undefined, registerStored).call(
      scope,
      'files',
      'read_file',
      {},
    )
    expect(call.value).toBe(summary)
    expect(request).toHaveBeenCalledTimes(1)
    expect(Buffer.byteLength(call.text!)).toBeLessThan(50_000)
    const rejection = parseRejection(call.text)
    expect(rejection.isError).toBe(true)
    expect(rejection.content).toContain('retained-end')
    expect(rejection.content).toContain(storedReadHint(['1-1']))
    expect(rejection.content.isWellFormed()).toBe(true)
  })

  it('bounds skipped-block notes for thousands of parts and keeps the read receipt', async () => {
    const skipped = Array.from({ length: 2_000 }, (_value, index) => ({
      index: index + 1,
      kind: 'image' as const,
      mime: 'image/png',
      bytes: 16,
      stored: false,
    }))
    const summary = {
      result: 'tail line\n',
      bytes: 70_000,
      complete: true,
      parts: [{ index: 0, kind: 'text' as const, bytes: 69_984, stored: true }, ...skipped],
    }
    const facts = { ...mcpFacts, bytes_seen: 70_000, bytes_kept: 70_000, total_lines: 1_200 }
    const { port } = makeRpc(() => ({ value: summary, id: '3-1k', facts }))

    const call = await mcpSource(port, undefined, registerStored).call(
      scope,
      'files',
      'read_file',
      {},
    )

    expect(Buffer.byteLength(call.text!)).toBeLessThan(50_000)
    expect(call.text).toContain('tail line')
    expect(call.text).toContain('2000 block(s) not stored: image image/png (16 B)')
    expect(call.text).toMatch(/; \+\d+ more/u)
    expect(call.text).toContain('1200 lines stored; read with')
    expect(call.text).toContain(storedReadHint(['-200']))
  })

  it('bounds an escaped rejection with skipped notes under 50 kB and keeps facts', async () => {
    const result = '\u0000"\\\n\u{20000}'.repeat(4500) + 'retained-end'
    const skipped = Array.from({ length: 1_200 }, (_value, index) => ({
      index: index + 1,
      kind: 'image' as const,
      mime: 'image/png',
      bytes: 16,
      stored: false,
    }))
    const summary = {
      result,
      isError: true,
      bytes: 80_000,
      complete: true,
      parts: [{ index: 0, kind: 'text' as const, bytes: 79_984, stored: true }, ...skipped],
    }
    const facts = { ...mcpFacts, bytes_seen: 80_000, bytes_kept: 80_000, total_lines: 1_200 }
    const { port } = makeRpc(() => ({ value: summary, id: '3-1k', facts }))

    const call = await mcpSource(port, undefined, registerStored).call(
      scope,
      'files',
      'read_file',
      {},
    )

    expect(Buffer.byteLength(call.text!)).toBeLessThan(50_000)
    const rejection = parseRejection(call.text)
    expect(rejection.isError).toBe(true)
    expect(rejection.content).toContain('retained-end')
    expect(rejection.content).toContain('1200 block(s) not stored')
    expect(rejection.content).toContain('1200 lines stored; read with')
    expect(rejection.content).toContain(storedReadHint(['-200']))
    expect(rejection.content.isWellFormed()).toBe(true)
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
    const source = mcpSource(port, undefined, registerStored)

    const call = await source.call(scope, 'files', 'read_file', {})

    expect(call.value).toBe(summary)
    expect(call.execution).toMatchObject({
      stored: { target: 'result', path: storedPath, selector: ['-200'] },
    })
    expect(call.text).toContain('tail line')
    expect(call.text).toContain('1 block(s) not stored: image image/png (16 B)')
    expect(call.text).toContain(`1200 lines stored; read with ${storedReadHint(['-200'])}`)
    expect(request).toHaveBeenCalledWith('dev', 'mcp.call', {
      workspace: 'proj',
      server: 'files',
      tool: 'read_file',
      arguments: {},
      max_bytes: 51200,
    })
  })

  it('keeps the tail and facts without an address when registration is unavailable', async () => {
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
    const { port } = makeRpc(() => ({ value: summary, id: '3-1k', facts }))

    const call = await mcpSource(port).call(scope, 'files', 'read_file', {})

    expect(call.value).toBe(summary)
    expect(call.execution).toMatchObject({
      target: 'ws:proj',
      server: 'files',
      tool: 'read_file',
      facts,
      storageError: 'result_unavailable',
    })
    expect(call.execution?.stored).toBeUndefined()
    expect(call.text).toContain('tail line')
    expect(call.text).toContain(
      '1200 lines stored; execution accepted; result registration unavailable. Do not repeat the operation.',
    )
    expect(call.text).not.toContain('read {')
    expect(call.text).not.toContain('3-1k')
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

  it('separates raw resource program data from the paged display envelope', async () => {
    const page = {
      text: '1:partial',
      first_line: 1,
      last_line: 1,
      total_lines: 2101,
      truncated: true,
      next_selector: ['folded:2-2101'],
    }
    const raw = {
      contents: [
        { uri: 'memo://text', mimeType: 'text/plain', text: 'all\nlines' },
        { uri: 'memo://blob', mimeType: 'image/png', blob: 'AAAABBBB' },
      ],
    }
    const result = {
      value: {
        server: 'files',
        contents: [
          { uri: 'memo://text', mimeType: 'text/plain' },
          { uri: 'memo://blob', mimeType: 'image/png' },
        ],
        page,
      },
      facts: mcpFacts,
      program: { status: 'complete', value: raw },
    }
    const { port } = makeRpc(() => result)
    const source = mcpSource(port)

    const read = await source.resource(scope, 'files', 'memo://text')

    expect(read.program).toEqual({ status: 'complete', value: raw })
    expect(read.value).not.toHaveProperty('program')
    expect(read.value).toMatchObject({
      value: {
        server: 'files',
        contents: [
          { uri: 'memo://text', mimeType: 'text/plain' },
          { uri: 'memo://blob', mimeType: 'image/png' },
        ],
        page,
      },
    })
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
