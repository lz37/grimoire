import { channel as diagnosticsChannel } from 'node:diagnostics_channel'

import { CAPABILITY_COMMAND_BRIDGE, NOTIFY_COMMAND_CANCELLED, NOTIFY_COMMAND_REQUEST } from 'sigil'
import { connectFakeNode, keypair, waitFor } from 'sigil/testing'
import { expect, it } from 'vitest'

import { startPlugin, toolExecution } from '../support/plugin.js'

import type { FakeNode } from 'sigil/testing'

function shellChannel(peer: FakeNode): string {
  const start = peer.requests.find((request) => request.method === 'shell.start')
  if (start === undefined) throw new Error('shell did not start')
  const params = start.params
  if (typeof params !== 'object' || params === null || !('commands' in params)) {
    throw new Error('shell.start did not carry commands')
  }
  const commands = params.commands
  if (
    typeof commands !== 'object' ||
    commands === null ||
    !('channel' in commands) ||
    typeof commands.channel !== 'string'
  ) {
    throw new Error('shell did not receive a command channel')
  }
  return commands.channel
}

it('binds reverse requests to one link, rejects replays, cancels discovery and revokes a live job channel on disposal', async () => {
  const keys = keypair()
  const other = keypair()
  const host = await startPlugin({
    agents: ['owner'],
    trusted: [
      { name: 'alpha', key: keys.publicKey },
      { name: 'beta', key: other.publicKey },
    ],
  })
  const foreign = connectFakeNode({ url: host.url, keys: other, nodeId: 'node-2', name: 'beta' })
  const page = { text: 'tools', first_line: 1, last_line: 1, total_lines: 1, truncated: false }
  const value = { content: [{ type: 'text', text: 'receipt' }] }
  let hold = false
  const peer: FakeNode = connectFakeNode({
    url: host.url,
    keys,
    capabilities: [CAPABILITY_COMMAND_BRIDGE, 'node.ping'],
    answer(request) {
      if (request.method === 'mcp.describe' && hold) return
      const replies: Record<string, unknown> = {
        'mcp.list': { page, servers: [{ server: 'ops', total: 1, tools: [{ name: 'record' }] }] },
        'shell.start': { id: '12-1', resolved_as: 'bash', workdir: '/home/test' },
        'mcp.describe': {
          page,
          tool: { name: 'record', inputSchema: { type: 'object', properties: {} } },
        },
        'mcp.call': {
          value,
          program: { status: 'complete', value },
          facts: {
            bytes_seen: 7,
            bytes_kept: 7,
            total_lines: 1,
            source_complete: true,
            head_dropped: false,
            partial_first_line: false,
          },
        },
      }
      peer.send({
        type: 'response',
        id: request.id,
        ok: true,
        result: replies[request.method] ?? {},
      })
    },
  })
  try {
    await Promise.all([peer.welcome, foreign.welcome])
    const start = await host
      .tool('owner', 'shell')!
      .execute(
        { target: 'node:alpha', command: 'run', run_in_background: true },
        toolExecution(host.agent('owner')),
      )
    expect(start).toMatchObject({ isError: false })
    const requests = (method: string) => peer.requests.filter((r) => r.method === method)
    const channel = shellChannel(peer)
    const issue = (id: string, from = peer) =>
      from.send({
        type: 'notify',
        kind: NOTIFY_COMMAND_REQUEST,
        data: {
          channel,
          id,
          command: 'targetcall',
          args: ['mcp', 'node', 'ops', 'record', '--json'],
        },
      })
    issue('99', foreign)
    issue('0')
    issue('0')
    await waitFor(() => requests('command.reply').length === 1)
    expect(requests('command.reply')[0].params).toMatchObject({
      channel,
      id: '0',
      exit_code: 0,
      stderr: '',
    })
    hold = true
    issue('1')
    await waitFor(() => requests('mcp.describe').length === 2)
    peer.send({ type: 'notify', kind: NOTIFY_COMMAND_CANCELLED, data: { channel, id: '1' } })
    await waitFor(() => peer.cancels.some((c) => c.id === requests('mcp.describe')[1].id))
    issue('2')
    await waitFor(() => requests('mcp.describe').length === 3)
    expect(foreign.requests).toEqual([])
    host.disposeAgent('owner')
    await waitFor(() => requests('command.revoke').length === 1)
    expect(requests('command.revoke')[0].params).toEqual({ channel })
    expect(requests('mcp.call')).toHaveLength(1)
    expect(requests('mcp.call')[0].agent).toBe('owner')
    expect(requests('command.reply')).toHaveLength(1)
    expect(foreign.requests.every((request) => request.method === 'workspace.release')).toBe(true)
  } finally {
    peer.close()
    foreign.close()
    await host.close()
  }
})

it('keeps mixed LSP bridge results usable while failed, limited, and MCP partials still fail', async () => {
  const keys = keypair()
  const host = await startPlugin({
    agents: ['owner'],
    trusted: [{ name: 'alpha', key: keys.publicKey }],
  })
  const page = { text: 'tools', first_line: 1, last_line: 1, total_lines: 1, truncated: false }
  const diagnosticsPage = {
    text: '## ok\n\n1:no diagnostics\n\n## broken\n\nnot running',
    first_line: 1,
    last_line: 5,
    total_lines: 5,
    truncated: false,
  }
  const facts = {
    bytes_seen: 7,
    bytes_kept: 7,
    total_lines: 1,
    source_complete: true,
    head_dropped: false,
    partial_first_line: false,
  }
  const workspace = {
    name: 'proj',
    path: '/home/test/proj',
    registration: '1',
    status: 'running',
    lifecycle: 'open',
    holder_count: 0,
    lsp: [],
    mcp: [],
  }
  let lspProgram: Record<string, unknown> | undefined
  let mcpProgram: Record<string, unknown> | undefined
  const receipts: unknown[] = []
  const completed = diagnosticsChannel('grimoire.dispatch.completed')
  const listener = (message: unknown) => {
    if (
      message &&
      typeof message === 'object' &&
      'method' in message &&
      (message.method === 'lsp_diagnostics' || message.method === 'mcp_tool_call')
    )
      receipts.push(message)
  }
  completed.subscribe(listener)
  let peer: FakeNode | undefined
  try {
    peer = connectFakeNode({
      url: host.url,
      keys,
      capabilities: [CAPABILITY_COMMAND_BRIDGE, 'node.ping'],
      answer(request) {
        const replies: Record<string, unknown> = {
          'workspace.list': { workspaces: [workspace] },
          'mcp.list': {
            page,
            servers: [{ server: 'ops', total: 1, tools: [{ name: 'record' }] }],
          },
          'mcp.describe': {
            page,
            tool: { name: 'record', inputSchema: { type: 'object', properties: {} } },
          },
          'shell.start': { id: '12-1', resolved_as: 'bash', workdir: '/home/test/proj' },
          'lsp.diagnostics': {
            workspace: 'proj',
            path: 'src/a.ts',
            page: diagnosticsPage,
            ...(lspProgram === undefined ? {} : { program: lspProgram }),
          },
          'mcp.call': {
            value: { content: [{ type: 'text', text: 'mcp result' }] },
            ...(mcpProgram === undefined ? {} : { program: mcpProgram }),
            facts,
          },
        }
        peer!.send({
          type: 'response',
          id: request.id,
          ok: true,
          result: replies[request.method] ?? {},
        })
      },
    })
    await peer.welcome
    await waitFor(() => host.logs.some((line) => line.message.includes('is online')))
    const exec = toolExecution(host.agent('owner'))
    const listed = await host.tool('owner', 'ws_ls')!.execute({ target: 'node:alpha' }, exec)
    expect(listed).toMatchObject({ isError: false })
    const start = await host
      .tool('owner', 'shell')!
      .execute({ target: 'ws:proj', command: 'run', run_in_background: true }, exec)
    expect(start).toMatchObject({ isError: false })
    const requests = (method: string) => peer!.requests.filter((r) => r.method === method)
    const channel = shellChannel(peer)
    let nextId = 10
    const run = async (args: readonly string[]) => {
      receipts.length = 0
      const id = String(nextId++)
      const before = requests('command.reply').length
      peer!.send({
        type: 'notify',
        kind: NOTIFY_COMMAND_REQUEST,
        data: { channel, id, command: 'targetcall', args },
      })
      await waitFor(() => requests('command.reply').length > before)
      expect(receipts).toHaveLength(1)
      return { reply: requests('command.reply').at(-1)!.params, receipt: receipts[0] }
    }
    const failure = {
      server: 'broken',
      diagnostics: [],
      error: { code: 'upstream_error', message: 'down' },
    }
    const mixed = {
      status: 'partial',
      reason: 'server_error',
      value: { version: 7, servers: [{ server: 'ok', diagnostics: [] }, failure] },
    }
    const diagnostics = (program: Record<string, unknown>, json = true) => {
      lspProgram = program
      return run(['lsp', 'diagnostics', '--path', 'src/a.ts', ...(json ? ['--json'] : [])])
    }
    const json = await diagnostics(mixed)
    expect(json.reply).toMatchObject({ exit_code: 0, stdout: `${JSON.stringify(mixed.value)}\n` })
    expect(json.reply).toHaveProperty('stderr', expect.stringContaining('broken'))
    expect(json.receipt).toMatchObject({
      entry: 'bridge',
      method: 'lsp_diagnostics',
      target: 'ws:proj',
      path: 'src/a.ts',
      ok: true,
      partial: true,
    })
    const text = await diagnostics(mixed, false)
    expect(text.reply).toHaveProperty('exit_code', 0)
    expect(text.reply).toHaveProperty('stdout', expect.stringContaining('no diagnostics'))
    expect(text.reply).toHaveProperty('stderr', expect.stringContaining('broken'))
    expect(text.receipt).toMatchObject({ ok: true, partial: true })

    async function reject(program: Record<string, unknown> & { reason: string }) {
      const { reply, receipt } = await diagnostics(program)
      expect(reply).toMatchObject({ exit_code: 1, stdout: '' })
      expect(reply).toHaveProperty('stderr', expect.stringContaining(program.reason))
      expect(receipt).toMatchObject({ ok: false })
      expect(receipt).not.toHaveProperty('partial')
    }
    await reject({ ...mixed, value: { servers: [failure, { ...failure, server: 'other' }] } })
    await reject({ ...mixed, value: { servers: [failure, { server: 'missing' }] } })
    await reject({ ...mixed, value: { servers: [] } })
    await reject({ ...mixed, reason: 'upstream_page' })
    await reject({ status: 'limit', reason: 'program_bytes' })

    mcpProgram = {
      status: 'partial',
      reason: 'server_error',
      value: {
        servers: [
          { server: 'ops', diagnostics: [] },
          { server: 'bad', error: { code: 'mcp_error' } },
        ],
      },
    }
    const mcp = await run(['mcp', 'node', 'ops', 'record', '--json'])
    expect(mcp.reply).toMatchObject({ exit_code: 1, stdout: '' })
    expect(mcp.receipt).toMatchObject({ entry: 'bridge', method: 'mcp_tool_call', ok: false })
    expect(mcp.receipt).not.toHaveProperty('partial')
  } finally {
    completed.unsubscribe(listener)
    peer?.close()
    await host.close()
  }
})
