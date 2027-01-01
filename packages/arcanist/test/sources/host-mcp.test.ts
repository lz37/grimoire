import { describe, expect, it, vi } from 'vitest'

import { CoreError } from '#arcanist/domain/errors'
import { mcpSource } from '#arcanist/sources/mcp'

import {
  hostPort,
  mcpFacts,
  registerStored,
  storedPath,
  storedReadHint,
  unusedRpc,
} from './protocol-fixtures.js'

import type { HostMcpPort } from '#arcanist/ports/types'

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
    expect(upstream.content[1]?.resource?.['_meta']?.trace).toBe('private')
  })

  it('renders a host overflow as the node summary and a result continuation', async () => {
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
    const source = mcpSource(unusedRpc(), hostPort(vi.fn(), call), registerStored)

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
      stored: { target: 'result', path: storedPath, selector: ['-200'] },
    })
    expect(outcome.text).toContain('tail line')
    expect(outcome.text).toContain('1 block(s) not stored: image image/png (16 B)')
    expect(outcome.text).toContain(`1200 lines stored; read with ${storedReadHint(['-200'])}`)
  })

  it('propagates a completed-execution storage failure without wrapping it', async () => {
    const failure = new CoreError(
      'gone',
      'the MCP tool call completed, but its result could not be stored; do not repeat the tool call',
      { reason: 'result_unavailable', execution_completed: true },
    )
    const call = vi.fn(async () => {
      throw failure
    })
    const source = mcpSource(unusedRpc(), hostPort(vi.fn(), call))

    await expect(
      source.hostCall('files', 'read_file', {}, { timeout: 100, agent: 'agent' }),
    ).rejects.toBe(failure)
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

  it('forwards the host resource program budget and keeps raw data separate', async () => {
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
    const resource = vi.fn(async () => ({
      value: {
        server: 'files',
        contents: [
          { uri: 'memo://text', mimeType: 'text/plain' },
          { uri: 'memo://blob', mimeType: 'image/png' },
        ],
        page,
      },
      facts: mcpFacts,
      program: { status: 'complete' as const, value: raw },
    }))
    const source = mcpSource(unusedRpc(), {
      ...hostPort(vi.fn(), vi.fn()),
      resource,
    })

    const outcome = await source.hostResource('files', 'memo://text', ['1-1'], {
      programBytes: 4096,
    })

    expect(resource).toHaveBeenCalledWith('files', 'memo://text', ['1-1'], { programBytes: 4096 })
    expect(outcome.program).toEqual({ status: 'complete', value: raw })
    expect(outcome.value).not.toHaveProperty('program')
    expect(outcome.value).toMatchObject({
      value: { server: 'files', page },
    })
    expect(outcome.text).toContain('next: mcp_res')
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
    expect(read.text).not.toContain('read { target: "result"')
    expect(read.text).toBe(
      `${hostResourcePage.text}\nnext: mcp_res { target: "global", server: "files", uri: "memo://a", selector: ["2-2"] }`,
    )
  })
})
