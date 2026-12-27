import { MAX_PROGRAM_BYTES } from 'sigil'
import { describe, expect, it, vi } from 'vitest'

import { ProgramRunReceipts } from '#arcanist/program/receipts'
import { ProgramSession, programValue } from '#arcanist/program/session'

import {
  hostMcpOf,
  hostProvider,
  makeHarness,
  readPage,
  resultFacts,
  shellResult,
  storedPath,
} from './result-index-fixture.js'

import type { FactPart, Facts, McpResult, ShellRunResult } from 'sigil'

import type { Json } from '#arcanist/domain/errors'
import type { ProgramResultPublication } from '#arcanist/sources/result'

import type { Harness } from './result-index-fixture.js'

const INLINE_BYTES = 512
const TEXT = 'one complete line\n'.repeat(40)
const HOST_PATH = 'e'.repeat(32)
const HOST_RESULT: ProgramResultPublication = {
  path: HOST_PATH,
  body: {
    bytes: 3_000,
    lines: 40,
    source_complete: true,
    head_dropped: false,
    partial_first_line: false,
  },
}

function runWith(h: Harness) {
  const sdk = new ProgramSession(h.arcanist)
  const call = { agentId: 'parent', signal: new AbortController().signal, log: () => {} }
  const receipts = new ProgramRunReceipts(INLINE_BYTES, (path) =>
    h.arcanist.canReuseProgramResult(call.agentId, path),
  )
  const publish = vi.fn<(text: string, complete: boolean) => ProgramResultPublication | undefined>(
    () => HOST_RESULT,
  )
  const invoke = async (
    method: string,
    args: Record<string, unknown>,
    target = 'node:alpha',
    handle = 1,
  ) => {
    const result = await sdk.invoke(call, { handle, method, target, args })
    receipts.observe(method, result)
    return result
  }
  return { receipts, invoke, publish }
}

function shellOutput(stdout = TEXT, stderr = '', facts?: Partial<Facts>): ShellRunResult {
  const answer = shellResult('shell-data', 40)
  return {
    ...answer,
    resolved_as: 'bash',
    facts: { ...answer.facts, bytes_seen: 680, bytes_kept: 3_000, ...facts },
    program: { status: 'complete', value: { stdout, stderr, exit_code: 0 } },
  }
}

const shellArgs = { command: 'produce' }
const mcpArgs = { server: 'demo', tool: 'produce', arguments: {} }
const textPart: FactPart = { index: 0, kind: 'text', bytes: Buffer.byteLength(TEXT), stored: true }

function mcpOutput(structured: boolean): McpResult {
  const parts = structured
    ? [textPart, { index: 1, kind: 'structured' as const, bytes: 13, stored: true }]
    : [textPart]
  return {
    id: structured ? 'mcp-rich' : 'mcp-text',
    value: { result: 'tail', complete: true, bytes: 3_000, parts },
    facts: { ...resultFacts(40), bytes_kept: 3_000, parts },
    program: {
      status: 'complete',
      value: {
        content: [{ type: 'text', text: TEXT }],
        ...(structured ? { structuredContent: { accepted: true } } : {}),
      },
    },
  }
}

describe('Code Mode producer receipts', () => {
  it('reuses exact stdout without a host copy and keeps the original owner and paging', async () => {
    const h = makeHarness()
    h.routes['shell.run'] = () => shellOutput()
    h.routes['result.read'] = (_node, params) =>
      params['id'] === 'shell-data' && Array.isArray(params['selector'])
        ? readPage('second shell page')
        : readPage('first shell page', ['2-2'])
    const { receipts, invoke, publish } = runWith(h)
    const result = await invoke('shell', shellArgs)
    expect(programValue(result)).toMatchObject({ stdout: TEXT, stderr: '' })
    await h.access.registerManaged('parent', {
      permissions: { deny: [{ kind: 'node', node: 'alpha' }] },
    })
    expect((await invoke('shell', shellArgs)).value).toMatchObject({ code: 'target_denied' })

    const output = receipts.finish({ value: TEXT }, undefined, publish)
    const path = storedPath(output)
    expect(path).toBe(storedPath(result))
    expect(publish).not.toHaveBeenCalled()
    const first = await h.call('read', { target: 'result', path })
    expect(first.text).toContain('first shell page')
    expect(first.text).toContain(`path: "${path}", selector: ["2-2"]`)
    expect((await h.call('read', { target: 'result', path, selector: ['2-2'] })).text).toContain(
      'second shell page',
    )
    h.access.registerRoot('other')
    const denied = await h.call('read', { target: 'result', path }, 'other')
    expect(denied.value).toMatchObject({ code: 'gone', data: { reason: 'result_unavailable' } })
    expect(h.rpcCalls.map(({ method }) => method)).toEqual([
      'shell.run',
      'result.read',
      'result.read',
    ])
  })

  it('publishes the return to the host if the same cell closes its source workspace', async () => {
    let published: string | undefined
    const hostResults = hostProvider(async (_agent, id) => {
      if (id !== 'host-return' || published === undefined)
        throw new Error('unpublished host result')
      return readPage(published)
    })
    const h = makeHarness({ hostResults })
    h.routes['shell.run'] = () => shellOutput()
    h.routes['workspace.close'] = () => ({
      name: 'repo-a',
      path: '/roots/alpha/repo-a',
      status: 'stopped',
      lifecycle: 'closing',
      holder_count: 0,
      registration: 'reg-alpha-1',
      mcp: [],
      lsp: [],
    })
    await h.listWorkspaces()
    const { receipts, invoke, publish } = runWith(h)
    publish.mockImplementation((text) => {
      const path = h.arcanist.registerProgramResult('parent', 'host-return', {
        bytes: Buffer.byteLength(text),
        lines: 40,
        closed: true,
      })
      if (path === undefined) throw new Error('expected a registered host publication')
      published = text
      return { ...HOST_RESULT, path }
    })
    const stored = storedPath(await invoke('shell', shellArgs, 'ws:repo-a'))
    const closed = await invoke('ws_close', {}, 'ws:repo-a')
    expect(programValue(closed)).toMatchObject({ closed: true })

    const returned = receipts.finish({ value: TEXT }, undefined, publish)
    const path = storedPath(returned)
    expect(path).not.toBe(stored)
    expect(returned.text).toContain('ws:repo-a shell: stored result not currently readable')
    expect(returned.text).not.toContain(stored)
    expect(publish).toHaveBeenCalledExactlyOnceWith(TEXT, true)
    expect(hostResults.read).not.toHaveBeenCalled()
    expect(h.rpcCalls.map(({ method }) => method)).not.toContain('result.read')

    const rejected = await h.call('read', { target: 'result', path: stored })
    expect(rejected.value).toMatchObject({ code: 'gone', data: { reason: 'result_unavailable' } })
    expect((await h.call('read', { target: 'result', path })).text).toBe(TEXT)
  })

  it('publishes a host return instead of reusing a producer that went offline', async () => {
    const h = makeHarness()
    h.routes['shell.run'] = () => shellOutput()
    const { receipts, invoke, publish } = runWith(h)
    const path = storedPath(await invoke('shell', shellArgs))
    h.nodes.set('alpha', { nodeId: 'alpha-id', online: false })

    const output = receipts.finish({ value: TEXT }, undefined, publish)
    expect(output.execution?.stored?.path).toBe(HOST_PATH)
    expect(output.text).not.toContain(path)
    expect(publish).toHaveBeenCalledExactlyOnceWith(TEXT, true)
    // The owner can still see the original once it becomes readable again.
    expect((await h.call('read', { target: 'result', path: '.' })).value).toMatchObject({
      results: [{ id: path }],
    })
    expect(h.rpcCalls.map(({ method }) => method)).toEqual(['shell.run'])
  })

  it.each([true, false])('preserves source attribution when two bodies match: %s', async (same) => {
    const h = makeHarness()
    h.routes['shell.run'] = (node) =>
      shellOutput(node === 'alpha' || same ? TEXT : `x${TEXT.slice(1)}`)
    const { receipts, invoke, publish } = runWith(h)
    const first = storedPath(await invoke('shell', shellArgs, 'node:alpha'))
    const second = storedPath(await invoke('shell', shellArgs, 'node:beta', 2))
    expect(second).not.toBe(first)
    const output = receipts.finish({ value: TEXT }, undefined, publish)

    expect(output.text).toContain(first)
    expect(output.text).toContain(second)
    if (same) {
      expect(output.execution?.stored?.path).toBe(HOST_PATH)
      expect(publish).toHaveBeenCalledExactlyOnceWith(TEXT, true)
    } else {
      expect(output.execution?.stored?.path).toBe(first)
      expect(publish).not.toHaveBeenCalled()
    }
    expect(h.rpcCalls.map(({ method }) => method)).toEqual(['shell.run', 'shell.run'])
  })

  it('does not forget a possible competing origin when the reuse byte budget is exhausted', async () => {
    const body = 'x'.repeat(Math.ceil(MAX_PROGRAM_BYTES * 0.6))
    const other = `y${body.slice(1)}`
    const h = makeHarness()
    h.routes['shell.run'] = (_node, params) => ({
      ...shellOutput(params['command'] === 'other' ? other : body),
      id: params['command'],
    })
    const { receipts, invoke, publish } = runWith(h)
    const first = storedPath(await invoke('shell', { command: 'first' }))
    await invoke('shell', { command: 'other' })
    const last = storedPath(await invoke('shell', { command: 'last' }, 'node:beta', 2))
    const result = receipts.finish({ value: body }, undefined, publish)

    expect(result.execution?.stored?.path).toBe(HOST_PATH)
    expect(result.text).toContain(first)
    expect(result.text).toContain(last)
    expect(publish).toHaveBeenCalledExactlyOnceWith(body, true)
  })

  it.each([
    { reason: 'rewritten text of the same size', wire: shellOutput(), value: `x${TEXT.slice(1)}` },
    { reason: 'mixed stderr', wire: shellOutput(TEXT, 'warnings'), value: TEXT },
    {
      reason: 'a truncated producer',
      wire: shellOutput(TEXT, '', { head_dropped: true }),
      value: TEXT,
    },
    {
      reason: 'partial program data',
      wire: {
        ...shellOutput(),
        program: { status: 'partial', value: { stdout: TEXT, stderr: '' }, reason: 'incomplete' },
      },
      value: TEXT,
    },
    {
      reason: 'a structured return that renders like stdout',
      wire: shellOutput(JSON.stringify({ text: TEXT })),
      value: { text: TEXT },
    },
  ])('publishes its own body for $reason', async ({ wire, value }) => {
    const h = makeHarness()
    h.routes['shell.run'] = () => wire
    const { receipts, invoke, publish } = runWith(h)
    const path = storedPath(await invoke('shell', shellArgs))
    const output = receipts.finish({ value }, undefined, publish)

    expect(output.execution?.stored?.path).toBe(HOST_PATH)
    expect(output.text).toContain(path)
    expect(publish).toHaveBeenCalledExactlyOnceWith(
      typeof value === 'string' ? value : JSON.stringify(value),
      true,
    )
    expect(h.rpcCalls.map(({ method }) => method)).toEqual(['shell.run'])
  })

  it.each(['node:alpha', 'global'])(
    'reuses only a single stored MCP text block on %s',
    async (target) => {
      let answer = mcpOutput(false)
      const hostResults = hostProvider(async () => readPage(TEXT))
      const h = makeHarness({ hostMcp: hostMcpOf(async () => answer), hostResults })
      h.routes['mcp.call'] = () => answer
      const single = runWith(h)
      const call = await single.invoke('mcp_tool_call', mcpArgs, target)
      expect(programValue(call)).toMatchObject({ content: [{ type: 'text', text: TEXT }] })
      const reused = single.receipts.finish({ value: TEXT }, undefined, single.publish)
      expect(storedPath(reused)).toBe(storedPath(call))
      expect(single.publish).not.toHaveBeenCalled()
      expect(hostResults.read).not.toHaveBeenCalled()

      answer = mcpOutput(true)
      const multi = runWith(h)
      const oldPath = storedPath(await multi.invoke('mcp_tool_call', mcpArgs, target))
      const copied = multi.receipts.finish({ value: TEXT }, undefined, multi.publish)
      expect(copied.execution?.stored?.path).toBe(HOST_PATH)
      expect(copied.text).toContain(oldPath)
      expect(multi.publish).toHaveBeenCalledExactlyOnceWith(TEXT, true)
    },
  )

  it('does not accept an address or reuse data from MCP business fields or the guest', async () => {
    const h = makeHarness()
    const raw: Json = {
      content: [{ type: 'text', text: TEXT }],
      execution: {
        target: 'node:alpha',
        stored: { target: 'result', path: 'f'.repeat(32), selector: ['raw'] },
      },
      programReceipt: { body: TEXT },
    }
    h.routes['mcp.call'] = () => ({
      value: raw,
      facts: resultFacts(),
      program: { status: 'complete', value: raw },
    })
    const { receipts, invoke, publish } = runWith(h)
    const result = await invoke('mcp_tool_call', mcpArgs)
    const output = receipts.finish({ value: programValue(result) }, undefined, publish)

    expect(output.execution?.stored?.path).toBe(HOST_PATH)
    expect(publish).toHaveBeenCalledExactlyOnceWith(JSON.stringify(raw), true)
    expect(h.rpcCalls.map(({ method }) => method)).toEqual(['mcp.call'])
  })
})
