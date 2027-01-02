import {
  CAPABILITY_COMMAND_BRIDGE,
  CAPABILITY_SCOPED_RELOAD,
  METHOD_COMMAND_REPLY,
  METHOD_COMMAND_REVOKE,
  METHOD_RELOAD_COMMIT,
  METHOD_RELOAD_PREVIEW,
  NOTIFY_COMMAND_CANCELLED,
  NOTIFY_COMMAND_REQUEST,
} from 'sigil'
import { connectFakeNode, keypair, waitFor } from 'sigil/testing'
import { expect, it } from 'vitest'

import { getGrimoireHost } from '#dsh-grimoire/contract'
import { GLOBAL_FILES_DOMAIN, GLOBAL_FILES_TABLE } from '#dsh-grimoire/storage/global'

import { managedStorage } from '../support/agent-storage.js'
import { asHostAgent, executeTool, startPlugin, toolExecution } from '../support/plugin.js'

import type { CommandReplyParams, JobInfo, Request } from 'sigil'
import type { FakeNode } from 'sigil/testing'

import type { FakeAgent } from '../support/plugin.js'

function isCommandReply(value: unknown): value is CommandReplyParams {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    'channel' in value &&
    typeof value.channel === 'string' &&
    'id' in value &&
    typeof value.id === 'string' &&
    'stdout' in value &&
    typeof value.stdout === 'string' &&
    'stderr' in value &&
    typeof value.stderr === 'string' &&
    'exit_code' in value &&
    typeof value.exit_code === 'number'
  )
}

const page = { text: 'page', first_line: 1, last_line: 1, total_lines: 1, truncated: false }
const job = {
  id: '12-2',
  kind: 'bash',
  label: 'build',
  status: 'running',
  started_at: 1,
  bytes: 0,
  lines: 0,
} satisfies JobInfo

function reply(peer: FakeNode, request: Request, result: unknown): void {
  peer.send({ type: 'response', id: request.id, ok: true, result })
}

function channelFrom(request: Request): string {
  const params = request.params
  if (typeof params !== 'object' || params === null || !('commands' in params)) {
    throw new Error('shell did not receive a command channel')
  }
  const { commands } = params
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

function reverse(
  peer: FakeNode,
  channel: string,
  args: readonly string[],
  id: string,
  command = 'targetcall',
): void {
  peer.send({ type: 'notify', kind: NOTIFY_COMMAND_REQUEST, data: { channel, id, command, args } })
}

function answered(peer: FakeNode, channel: string, id: string): CommandReplyParams | undefined {
  for (const request of peer.requests) {
    if (request.method !== METHOD_COMMAND_REPLY) continue
    const answer = request.params
    if (!isCommandReply(answer)) throw new Error('command.reply did not carry CommandReplyParams')
    if (answer.channel === channel && answer.id === id) return answer
  }
  return undefined
}

async function answerFor(peer: FakeNode, channel: string, id: string): Promise<CommandReplyParams> {
  await waitFor(() => answered(peer, channel, id) !== undefined)
  return answered(peer, channel, id)!
}

function client(peer: FakeNode, channel: string, next = 1) {
  return (args: readonly string[], command = 'targetcall') => {
    const id = String(next++)
    reverse(peer, channel, args, id, command)
    return answerFor(peer, channel, id)
  }
}

it('lists only captured routes and refuses an early self-wait without sending a job wait', async () => {
  const keys = keypair()
  const other = keypair()
  const host = await startPlugin({
    agents: ['owner'],
    trusted: [
      { name: 'alpha', key: keys.publicKey },
      { name: 'beta', key: other.publicKey },
    ],
  })
  const foreign = connectFakeNode({ url: host.url, keys: other, nodeId: 'id-beta', name: 'beta' })
  const workspace = {
    name: 'left',
    path: '/home/test/left',
    registration: '1',
    status: 'running',
    lifecycle: 'open',
    holder_count: 1,
    lsp: [],
    mcp: [],
  }
  let channel: string | undefined
  const peer: FakeNode = connectFakeNode({
    url: host.url,
    keys,
    capabilities: [CAPABILITY_COMMAND_BRIDGE],
    answer(request) {
      switch (request.method) {
        case 'workspace.list':
          return reply(peer, request, {
            workspaces: [
              workspace,
              {
                ...workspace,
                name: 'sibling',
                path: '/home/test/sibling',
                registration: '2',
              },
            ],
          })
        case 'workspace.status':
          return reply(peer, request, { ...workspace, page })
        case 'mcp.list':
          return reply(peer, request, { servers: [], page })
        case 'shell.start':
          channel = channelFrom(request)
          reverse(
            peer,
            channel,
            ['job', 'wait', '--layer', 'node:alpha', '--id', '12-1'],
            '0',
            'tgtcl',
          )
          return reply(peer, request, { id: '12-1', resolved_as: 'bash', workdir: workspace.path })
        case 'job.list':
          return reply(peer, request, { jobs: [job], total: 1, page })
        case 'job.get':
          return reply(peer, request, job)
        // Hold the wait until the applet disconnects. Cancellation must not kill the job.
        case 'job.wait':
          return
        default:
          return reply(peer, request, {})
      }
    },
  })
  try {
    await Promise.all([peer.welcome, foreign.welcome])
    const exec = toolExecution(host.agent('owner'))
    expect(
      await host.tool('owner', 'ws_ls')!.execute({ target: 'node:alpha' }, exec),
    ).toMatchObject({ isError: false })
    expect(
      await host.tool('owner', 'shell')!.execute(
        {
          target: 'ws:left',
          command: 'run',
          run_in_background: true,
        },
        exec,
      ),
    ).toMatchObject({ isError: false })
    const id = channel!
    const selfWait = await answerFor(peer, id, '0')
    expect(selfWait.exit_code).toBe(1)
    expect(selfWait.stdout).toBe('')
    expect(selfWait.stderr).toContain('cannot wait for itself')
    const seen = peer.requests.length
    const foreignBefore = foreign.requests.length
    const run = client(peer, id)
    const listed = await run(['--json', 'ws', 'ls'], '__targetcall')
    expect(listed.exit_code).toBe(0)
    expect(JSON.parse(listed.stdout)).toMatchObject({ workspaces: [{ name: 'left' }], total: 1 })
    const nodes = await run(['--json', 'node', 'ls'])
    expect(JSON.parse(nodes.stdout)).toMatchObject({ nodes: [{ name: 'alpha' }], total: 1 })
    expect(await run(['ws', 'info', '--layer', 'ws:sibling'])).toMatchObject({
      exit_code: 2,
      stdout: '',
    })
    expect(await run(['job', 'ls', '-j', '{"targets":["node:beta"]}'])).toMatchObject({
      exit_code: 2,
      stdout: '',
    })
    const jobs = await run(['--json', 'job', 'ls'])
    expect(JSON.parse(jobs.stdout)).toMatchObject({ jobs: [{ id: '12-2', target: 'ws:left' }] })
    const info = await run(['--json', 'job', 'info', '--id', '12-2'])
    expect(JSON.parse(info.stdout)).toMatchObject({ id: '12-2', status: 'running' })
    const downstream = peer.requests
      .slice(seen)
      .filter(({ method }) => method !== METHOD_COMMAND_REPLY)
    expect(downstream.map(({ method, params }) => ({ method, params }))).toEqual([
      { method: 'workspace.status', params: { name: 'left', selector: [] } },
      { method: 'job.list', params: { view: { target: 'ws:left', selector: [] } } },
      { method: 'job.get', params: { id: '12-2' } },
    ])
    expect(foreign.requests.slice(foreignBefore)).toEqual([])
    expect(peer.requests.filter(({ method }) => method === 'job.wait')).toEqual([])

    const waitHelp = await run(['job', 'wait', '--help'])
    expect(waitHelp.exit_code).toBe(0)
    expect(waitHelp.stdout).toContain('--timeout_ms')
    expect(waitHelp.stderr).toBe('')
    const legacyTimeout = await run(['job', 'wait', '--timeout', '5', '--id', '12-2'])
    expect(legacyTimeout).toMatchObject({ exit_code: 2, stdout: '' })
    expect(legacyTimeout.stderr).toContain("unknown argument '--timeout'")

    const hostList = await run(['--json', 'host'])
    expect(hostList.exit_code).toBe(0)
    expect(JSON.parse(hostList.stdout)).toEqual({ tools: [], total: 0 })

    reverse(peer, id, ['job', 'wait', '--id', '12-2'], '20')
    await waitFor(() => peer.requests.some(({ method }) => method === 'job.wait'))
    const waiting = peer.requests.find(({ method }) => method === 'job.wait')!
    peer.send({ type: 'notify', kind: NOTIFY_COMMAND_CANCELLED, data: { channel: id, id: '20' } })
    await waitFor(() => peer.cancels.some((cancel) => cancel.id === waiting.id))
    expect(peer.requests.filter(({ method }) => method === 'job.kill')).toEqual([])
  } finally {
    peer.close()
    foreign.close()
    await host.close()
  }
})

function lastCommit(peer: FakeNode, budget: number) {
  const params = peer.requests.findLast(({ method }) => method === METHOD_RELOAD_COMMIT)?.params
  if (!params || typeof params !== 'object' || !('timeout_ms' in params))
    throw new Error('missing reload commit budget')
  // The preview and recheck share the caller's deadline with the commit.
  expect(params.timeout_ms).toBeGreaterThan(0)
  expect(params.timeout_ms).toBeLessThanOrEqual(budget)
  return params
}

it('dispatches reload by an explicit layer through target.reload and refuses self reload before preview', async () => {
  const keys = keypair()
  const host = await startPlugin({
    agents: ['owner', 'other'],
    trusted: [{ name: 'alpha', key: keys.publicKey }],
  })
  const workspace = {
    name: 'left',
    path: '/home/test/left',
    registration: '1',
    status: 'running',
    lifecycle: 'open',
    holder_count: 1,
    lsp: [],
    mcp: [],
  }
  let shells = 0
  const channels: string[] = []
  let preview: Record<string, unknown> = {
    revision: 'rev-1',
    configuration: 'cfg-1',
    affected: [],
    notify_agents: [],
  }
  let commit: Record<string, unknown> = {
    affected: [],
    notify_agents: [],
    outcomes: [],
  }
  const peer: FakeNode = connectFakeNode({
    url: host.url,
    keys,
    capabilities: [CAPABILITY_COMMAND_BRIDGE, CAPABILITY_SCOPED_RELOAD],
    answer(request) {
      switch (request.method) {
        case 'workspace.list':
          return reply(peer, request, { workspaces: [workspace] })
        case 'workspace.status':
          return reply(peer, request, { ...workspace, page })
        case 'mcp.list':
          return reply(peer, request, { servers: [], page })
        case 'shell.start': {
          const id = `12-${++shells}`
          channels.push(channelFrom(request))
          return reply(peer, request, {
            id,
            resolved_as: 'bash',
            workdir: shells === 1 ? workspace.path : '/home/test',
          })
        }
        case METHOD_RELOAD_PREVIEW:
          return reply(peer, request, preview)
        case METHOD_RELOAD_COMMIT:
          return reply(peer, request, commit)
        default:
          return reply(peer, request, {})
      }
    },
  })
  try {
    await peer.welcome
    const exec = toolExecution(host.agent('owner'))
    expect(
      await host.tool('owner', 'ws_ls')!.execute({ target: 'node:alpha' }, exec),
    ).toMatchObject({ isError: false })
    for (const target of ['ws:left', 'node:alpha']) {
      // oxlint-disable-next-line no-await-in-loop -- each shell start must record its channel before the next
      const started = await host
        .tool('owner', 'shell')!
        .execute({ target, command: 'run', run_in_background: true }, exec)
      expect(started).toMatchObject({ isError: false })
    }
    const wsRun = client(peer, channels[0])
    const nodeRun = client(peer, channels[1])
    const reloadRequests = () =>
      peer.requests.filter(
        ({ method }) => method === METHOD_RELOAD_PREVIEW || method === METHOD_RELOAD_COMMIT,
      )

    const beforeRefusals = reloadRequests().length
    for (const args of [
      ['reload', 'ws', '--component', 'shell'],
      ['reload', 'ws'],
      ['reload', 'ws', '--component', 'all', '--reason', 'refresh project'],
    ]) {
      // oxlint-disable-next-line no-await-in-loop -- each refusal must settle before the next command id
      const refused = await wsRun(args)
      expect(refused.exit_code).toBe(1)
      expect(refused.stdout).toBe('')
      expect(refused.stderr).toContain('cannot reload itself')
    }
    for (const args of [
      ['reload', 'node', '--component', 'shell'],
      ['reload', 'node', '--component', 'all'],
    ]) {
      // oxlint-disable-next-line no-await-in-loop -- each refusal must settle before the next command id
      const refused = await nodeRun(args)
      expect(refused.exit_code).toBe(1)
      expect(refused.stdout).toBe('')
      expect(refused.stderr).toContain('cannot reload itself')
    }
    expect(reloadRequests()).toHaveLength(beforeRefusals)

    for (const [args, message] of [
      [['reload', 'ws', '--component', 'lsp', '--server', '*'], 'Specify an exact server'],
      [['reload', 'ws', '--component', 'all', '--server', 'ts'], 'Specify an exact server'],
      [['reload', 'node', '--component', 'lsp'], 'has no lsp component'],
      [['reload', 'global', '--component', 'shell'], 'has no shell component'],
    ] as const) {
      // oxlint-disable-next-line no-await-in-loop -- each refusal must settle before the next command id
      const invalid = await wsRun(args)
      expect(invalid.exit_code).toBe(1)
      expect(invalid.stdout).toBe('')
      expect(invalid.stderr).toContain(message)
    }
    expect(reloadRequests()).toHaveLength(beforeRefusals)

    const help = await wsRun(['reload', 'ws', '--help', '--json'])
    expect(help.exit_code).toBe(0)
    const document: unknown = JSON.parse(help.stdout)
    if (
      typeof document !== 'object' ||
      document === null ||
      !('arguments' in document) ||
      !('schema' in document)
    ) {
      throw new Error('reload help lacked arguments or schema')
    }
    const { arguments: helpArgs, schema } = document
    if (
      typeof helpArgs !== 'object' ||
      helpArgs === null ||
      typeof schema !== 'object' ||
      schema === null ||
      !('properties' in schema)
    ) {
      throw new Error('reload help lacked schema properties')
    }
    const { properties } = schema
    if (typeof properties !== 'object' || properties === null) {
      throw new Error('reload help lacked schema properties')
    }
    expect(document).toMatchObject({
      name: 'reload',
      kind: 'reload',
      layer: 'ws',
      target: 'ws:left',
      tool: 'reload',
    })
    expect(Object.keys(helpArgs)).toEqual(['component', 'server', 'reason', 'timeout_ms'])
    expect(properties).not.toHaveProperty('target')
    expect(properties).not.toHaveProperty('layer')
    const textHelp = await wsRun(['reload', 'ws', '--help'])
    expect(textHelp.stdout).toContain('targetcall reload ws [options]')
    expect(textHelp.stdout).toContain('--timeout_ms <integer>  (optional; default: 60000')

    preview = { revision: 'rev-1', configuration: 'cfg-1', affected: [], notify_agents: [] }
    commit = {
      affected: [],
      notify_agents: [],
      outcomes: [{ component: 'lsp', server: 'ts', status: 'restarted' }],
    }
    const lsp = await wsRun([
      'reload',
      'ws',
      '--component',
      'lsp',
      '--server',
      'ts',
      '--timeout_ms',
      '5000',
    ])
    expect(lsp).toMatchObject({ exit_code: 0, stderr: '' })
    expect(lsp.stdout).toContain('ts: running')
    expect(
      peer.requests.findLast(({ method }) => method === METHOD_RELOAD_PREVIEW)?.params,
    ).toMatchObject({ workspace: 'left', component: 'lsp', server: 'ts' })
    expect(lastCommit(peer, 5000)).toMatchObject({
      workspace: 'left',
      component: 'lsp',
      server: 'ts',
      revision: 'rev-1',
    })
    expect(
      peer.requests.some(({ method }) => method === 'mcp.reload' || method === 'lsp.reload'),
    ).toBe(false)

    const json = await wsRun(['reload', 'ws', '--component', 'lsp', '--server', 'ts', '--json'])
    expect(json.exit_code).toBe(0)
    expect(JSON.parse(json.stdout)).toEqual({
      target: 'ws:left',
      status: 'completed',
      outcomes: [{ component: 'lsp', status: 'restarted', server: 'ts' }],
    })

    commit = {
      affected: [],
      notify_agents: [],
      outcomes: [
        {
          component: 'lsp',
          server: 'ts',
          status: 'failed',
          error: { code: 'upstream_error', message: 'down' },
        },
      ],
    }
    const partial = await wsRun(['reload', 'ws', '--component', 'lsp', '--server', 'ts'])
    expect(partial.exit_code).toBe(0)
    expect(partial.stdout).toContain('ts: failed (upstream_error: down)')
    const partialJson = await wsRun([
      'reload',
      'ws',
      '--component',
      'lsp',
      '--server',
      'ts',
      '--json',
    ])
    expect(JSON.parse(partialJson.stdout)).toMatchObject({
      target: 'ws:left',
      status: 'partial',
      outcomes: [{ component: 'lsp', server: 'ts', status: 'failed' }],
    })

    preview = { revision: 'rev-2', configuration: 'cfg-2', affected: [], notify_agents: [] }
    commit = {
      affected: [],
      notify_agents: [],
      outcomes: [{ component: 'mcp', server: 'ops', status: 'restarted' }],
    }
    const mcp = await nodeRun(['reload', 'node', '--component', 'mcp', '--server', 'ops'])
    expect(mcp.exit_code).toBe(0)
    expect(mcp.stdout).toContain('ops: running')
    const previewParams = peer.requests.findLast(
      ({ method }) => method === METHOD_RELOAD_PREVIEW,
    )?.params
    expect(previewParams).toMatchObject({ component: 'mcp', server: 'ops' })
    expect(previewParams).not.toHaveProperty('workspace')
    expect(lastCommit(peer, 60000)).toMatchObject({
      component: 'mcp',
      server: 'ops',
      revision: 'rev-2',
    })

    const unavailable = await nodeRun(['reload', 'ws', '--component', 'mcp'])
    expect(unavailable.exit_code).toBe(2)
    expect(unavailable.stderr).toContain("no reload is available at layer 'ws'")

    const global = await nodeRun(['reload', 'global', '--component', 'mcp'])
    expect(global.exit_code).toBe(0)
    expect(global.stdout).toContain('reload global: completed')

    preview = {
      revision: 'rev-pending',
      configuration: 'cfg-pending',
      affected: [{ agent: 'other', impacts: [{ component: 'lsp', server: 'ts' }] }],
      notify_agents: [],
    }
    const commitsBeforePending = peer.requests.filter(
      ({ method }) => method === METHOD_RELOAD_COMMIT,
    ).length
    const other = host.agent('other')!
    const injectedBefore = other.injected.length
    const refusedReason = await wsRun(['reload', 'ws', '--component', 'lsp', '--server', 'ts'])
    expect(refusedReason.exit_code).toBe(1)
    expect(refusedReason.stdout).toBe('')
    expect(refusedReason.stderr).toContain('brief reason')
    expect(other.injected).toHaveLength(injectedBefore)
    expect(peer.requests.filter(({ method }) => method === METHOD_RELOAD_COMMIT).length).toBe(
      commitsBeforePending,
    )

    const pending = await wsRun([
      'reload',
      'ws',
      '--component',
      'lsp',
      '--server',
      'ts',
      '--reason',
      'update',
      '--json',
    ])
    expect(pending.exit_code).toBe(0)
    const pendingValue: unknown = JSON.parse(pending.stdout)
    if (typeof pendingValue !== 'object' || pendingValue === null) {
      throw new Error('reload pending answer was not an object')
    }
    const status = 'status' in pendingValue ? pendingValue.status : undefined
    const requestId = 'request' in pendingValue ? pendingValue.request : undefined
    const expiresIn = 'expires_in_ms' in pendingValue ? pendingValue.expires_in_ms : undefined
    expect(status).toBe('pending')
    expect(typeof requestId).toBe('string')
    expect(typeof expiresIn).toBe('number')
    expect(peer.requests.filter(({ method }) => method === METHOD_RELOAD_COMMIT).length).toBe(
      commitsBeforePending,
    )
    expect(JSON.stringify(other.injected.at(-1)?.content)).toContain('[reload request]')
    expect(JSON.stringify(other.injected.at(-1)?.content)).toContain(String(requestId))

    const old = await nodeRun(['lsp', 'reload'])
    expect(old.exit_code).toBe(2)
    expect(old.stderr).toContain("no LSP tool 'reload' is available")
    for (const name of ['lsp_reload', 'mcp_reload', 'reload_reply']) {
      // oxlint-disable-next-line no-await-in-loop -- each refusal must settle before the next command id
      const gone = await nodeRun([name])
      expect(gone.exit_code).toBe(2)
      expect(gone.stderr).toContain(`unknown command '${name}'`)
    }
  } finally {
    peer.close()
    await host.close()
  }
})

it('shows canonical MCP required names in command listings from Sigil summaries', async () => {
  const keys = keypair()
  const host = await startPlugin({
    agents: ['owner'],
    trusted: [{ name: 'alpha', key: keys.publicKey }],
  })
  const tools = [
    { name: 'search', description: 'Search code', required: ['query', 'limit'] },
    { name: 'ping', description: 'Ping the server' },
    { name: 'dynamic', description: 'Dynamic arguments' },
  ]
  let channel: string | undefined
  const peer: FakeNode = connectFakeNode({
    url: host.url,
    keys,
    capabilities: [CAPABILITY_COMMAND_BRIDGE],
    answer(request) {
      switch (request.method) {
        case 'shell.start':
          channel = channelFrom(request)
          return reply(peer, request, {
            id: '12-1',
            resolved_as: 'bash',
            workdir: '/home/test',
          })
        case 'mcp.list': {
          const params = request.params
          const hasWorkspace =
            typeof params === 'object' &&
            params !== null &&
            'workspace' in params &&
            params.workspace !== undefined
          return reply(peer, request, {
            page,
            servers: hasWorkspace ? [] : [{ server: 'ops', total: tools.length, tools }],
          })
        }
        default:
          return reply(peer, request, {})
      }
    },
  })
  try {
    await peer.welcome
    expect(
      await host
        .tool('owner', 'shell')!
        .execute(
          { target: 'node:alpha', command: 'run', run_in_background: true },
          toolExecution(host.agent('owner')),
        ),
    ).toMatchObject({ isError: false })
    const run = client(peer, channel!)
    const text = await run(['ls'])
    expect(text.exit_code).toBe(0)
    expect(text.stdout).toContain('mcp__ops_search  required: query, limit; Search code')
    expect(text.stdout).toContain('mcp__ops_ping  Ping the server')
    expect(text.stdout).toContain('mcp__ops_dynamic  Dynamic arguments')

    const json = await run(['ls', '--json'])
    expect(json.exit_code).toBe(0)
    const parsedRows: unknown = JSON.parse(json.stdout)
    if (!Array.isArray(parsedRows)) throw new Error('command listing was not a JSON array')
    const rows: object[] = []
    for (const row of parsedRows) {
      if (typeof row !== 'object' || row === null) {
        throw new Error('command listing row was not an object')
      }
      rows.push(row)
    }
    expect(rows.find((row) => 'name' in row && row.name === 'mcp__ops_search')).toMatchObject({
      required: ['query', 'limit'],
    })
    expect(rows.find((row) => 'name' in row && row.name === 'mcp__ops_ping')).not.toHaveProperty(
      'required',
    )
    expect(rows.find((row) => 'name' in row && row.name === 'mcp__ops_dynamic')).not.toHaveProperty(
      'required',
    )
    for (const row of rows) expect(row).not.toHaveProperty('schema')
    expect(peer.requests.filter(({ method }) => method === 'mcp.describe')).toEqual([])
  } finally {
    peer.close()
    await host.close()
  }
})

it('revokes a detached job bridge as soon as its Agent ID is reused', async () => {
  const keys = keypair()
  const host = await startPlugin({
    agents: ['owner'],
    trusted: [{ name: 'alpha', key: keys.publicKey }],
  })
  let jobs = 0
  let held: Request | undefined
  const peer: FakeNode = connectFakeNode({
    url: host.url,
    keys,
    capabilities: [CAPABILITY_COMMAND_BRIDGE],
    answer(request) {
      switch (request.method) {
        case 'shell.start':
          return reply(peer, request, {
            id: `12-${++jobs}`,
            resolved_as: 'bash',
            workdir: '/home/test',
          })
        case 'mcp.list':
          return reply(peer, request, {
            page,
            servers: [{ server: 'ops', total: 1, tools: [{ name: 'record' }] }],
          })
        case 'mcp.describe':
          held = request
          return
        default:
          return reply(peer, request, {})
      }
    },
  })
  try {
    await peer.welcome
    const owner = host.agent('owner')!
    const shell = host.tool(owner.id, 'shell')!
    const args = { target: 'node:alpha', command: 'run', run_in_background: true }
    const start = async (agent: FakeAgent, signal?: AbortSignal) => {
      const before = peer.requests.length
      expect(await shell.execute(args, toolExecution(agent, signal))).toMatchObject({
        isError: false,
      })
      const request = peer.requests.slice(before).find(({ method }) => method === 'shell.start')!
      return channelFrom(request)
    }
    const startCall = new AbortController()
    const oldChannel = await start(owner, startCall.signal)
    // The job's command route survives cancellation of the completed start call.
    startCall.abort()
    const command = ['mcp', 'node', 'ops', 'record']
    reverse(peer, oldChannel, command, '1')
    await waitFor(() => held !== undefined)
    const describing = held!

    // The replacement enters the host registry before the previous Agent is disposed.
    const successor = asHostAgent(host.createAgent(owner.id))
    await waitFor(() => peer.cancels.some(({ id }) => id === describing.id))
    await waitFor(() => peer.requests.some(({ method }) => method === METHOD_COMMAND_REVOKE))
    expect(peer.requests.find(({ method }) => method === METHOD_COMMAND_REVOKE)?.params).toEqual({
      channel: oldChannel,
    })
    reply(peer, describing, {
      page,
      tool: { name: 'record', inputSchema: { type: 'object', properties: {} } },
    })

    const release = getGrimoireHost()!.claimModeAgent(successor)
    const newChannel = await start(host.agent(owner.id)!)
    expect(newChannel).not.toBe(oldChannel)
    host.events.emit('agent/disposed', { agent: asHostAgent(owner) })
    reverse(peer, oldChannel, command, '2')
    const stillLive = await client(peer, newChannel)(['--json', 'node', 'info'])
    expect(stillLive.exit_code).toBe(0)
    expect(JSON.parse(stillLive.stdout)).toMatchObject({ name: 'alpha' })
    expect(peer.requests.filter(({ method }) => method === 'mcp.describe')).toHaveLength(1)
    expect(peer.requests.filter(({ method }) => method === 'mcp.call')).toEqual([])
    expect(answered(peer, oldChannel, '1')).toBeUndefined()
    expect(answered(peer, oldChannel, '2')).toBeUndefined()
    release()
  } finally {
    peer.close()
    await host.close()
  }
})

it('pages stored results by logical ID and never sends an ownership miss to the node', async () => {
  const keys = keypair()
  const host = await startPlugin({
    agents: ['owner', 'reader'],
    trusted: [{ name: 'alpha', key: keys.publicKey }],
  })
  const channels = new Map<string, string>()
  const facts = {
    bytes_seen: 12,
    bytes_kept: 12,
    total_lines: 2,
    source_complete: true,
    head_dropped: false,
    partial_first_line: false,
  }
  const peer: FakeNode = connectFakeNode({
    url: host.url,
    keys,
    capabilities: [CAPABILITY_COMMAND_BRIDGE],
    resultRetention: {
      idle_ttl_ms: 60_000,
      max_lifetime_ms: 60_000,
      store_id: '0123456789abcdef0123456789abcdef',
    },
    answer(request) {
      if (request.method === 'shell.start') {
        const agent = request.agent!
        channels.set(agent, channelFrom(request))
        return reply(peer, request, {
          id: agent === 'owner' ? '12-1' : '12-2',
          resolved_as: 'bash',
          workdir: '/home/test',
        })
      }
      if (request.method === 'mcp.list') return reply(peer, request, { page, servers: [] })
      if (request.method === 'result.read') {
        const params = request.params
        const id =
          typeof params === 'object' && params !== null && 'id' in params ? params.id : undefined
        if (typeof id !== 'string') throw new Error('result.read params lacked id')
        const selector =
          typeof params === 'object' && params !== null && 'selector' in params
            ? params.selector
            : undefined
        expect(id).toBe('12-1')
        expect(request.agent).toBe('owner')
        const last = Array.isArray(selector) && selector[0] === '2-'
        return reply(peer, request, {
          text: last ? 'tail' : 'first',
          first_line: 1,
          last_line: last ? 2 : 1,
          total_lines: 2,
          truncated: !last,
          closed: true,
          facts,
          ...(last ? {} : { next_selector: ['2-'] }),
        })
      }
      return reply(peer, request, {})
    },
  })
  try {
    await peer.welcome
    const start = await executeTool(
      host.tool('owner', 'shell')!,
      {
        target: 'node:alpha',
        command: 'run',
        run_in_background: true,
      },
      toolExecution(host.agent('owner')),
    )
    const path = start.execution?.stored?.path
    expect(path).toMatch(/^[0-9a-f]{32}$/u)
    const run = client(peer, channels.get('owner')!)
    const list = await run(['--json', 'result', 'ls'])
    expect(JSON.parse(list.stdout)).toMatchObject({ results: [{ id: path }] })
    const first = await run(['result', 'read', '--path', path!])
    expect(first.stdout).toContain('first')
    expect(first.stdout).toContain('next command: targetcall result read')
    const tail = await run([
      '--json',
      'result',
      'read',
      '-j',
      JSON.stringify({ path, selector: ['2-'] }),
    ])
    expect(JSON.parse(tail.stdout)).toMatchObject({ text: 'tail', last_line: 2, truncated: false })
    expect(await run(['result', 'read', '--path', '12-1'])).toMatchObject({
      exit_code: 1,
      stdout: '',
    })

    expect(
      await host.tool('reader', 'shell')!.execute(
        {
          target: 'node:alpha',
          command: 'run',
          run_in_background: true,
        },
        toolExecution(host.agent('reader')),
      ),
    ).toMatchObject({ isError: false })
    const unauthorized = client(peer, channels.get('reader')!)
    const unauthorizedReply = await unauthorized(['result', 'read', '--path', path!])
    expect(unauthorizedReply.exit_code).toBe(1)
    expect(unauthorizedReply.stdout).toBe('')
    expect(unauthorizedReply.stderr).toContain('result unavailable')
    expect(
      await unauthorized(['result', 'read', '--layer', 'global', '--path', path!]),
    ).toMatchObject({ exit_code: 2, stdout: '' })
    expect(peer.requests.filter(({ method }) => method === 'result.read')).toHaveLength(2)
  } finally {
    peer.close()
    await host.close()
  }
})

it('protects global definition groups with file proofs from the current channel only', async () => {
  const keys = keypair()
  const manifest = 'skills/report/SKILL.md'
  const attachment = 'skills/report/references/guide.md'
  const command = 'commands/report.md'
  const records = new Map([
    [manifest, { body: 'manifest', updatedAt: 1 }],
    [attachment, { body: 'guide-before', updatedAt: 2 }],
    [command, { body: 'command-before', updatedAt: 3 }],
  ])
  const table = {
    get: (key: string) => records.get(key),
    entries: () => records.entries(),
    put: async (key: string, value: { body: string; updatedAt: number }) => {
      records.set(key, value)
    },
    delete: async (key: string) => records.delete(key),
    deleteMany: async (removed: readonly string[]) => {
      let count = 0
      for (const key of new Set(removed)) {
        if (records.delete(key)) count += 1
      }
      return count
    },
  }
  const host = await startPlugin({
    agents: ['owner'],
    trusted: [{ name: 'alpha', key: keys.publicKey }],
    services: {
      storageDomain: {
        ...managedStorage(new Map()).storageDomain,
        get: (domain: string) =>
          domain === GLOBAL_FILES_DOMAIN
            ? {
                table: (name: string) => (name === GLOBAL_FILES_TABLE ? table : undefined),
              }
            : undefined,
      },
    },
  })
  let channel: string | undefined
  let jobs = 0
  const peer: FakeNode = connectFakeNode({
    url: host.url,
    keys,
    capabilities: [CAPABILITY_COMMAND_BRIDGE],
    answer(request) {
      if (request.method === 'shell.start') {
        channel = channelFrom(request)
        return reply(peer, request, {
          id: `12-${++jobs}`,
          resolved_as: 'bash',
          workdir: '/home/test',
        })
      }
      return reply(peer, request, request.method === 'mcp.list' ? { page, servers: [] } : {})
    },
  })
  try {
    await peer.welcome
    const exec = toolExecution(host.agent('owner'))
    async function newJob() {
      expect(
        await host.tool('owner', 'shell')!.execute(
          {
            target: 'node:alpha',
            command: 'run',
            run_in_background: true,
          },
          exec,
        ),
      ).toMatchObject({ isError: false })
      return client(peer, channel!)
    }
    const run = await newJob()
    const listed = await run(['--json', 'skill', 'ls'])
    expect(JSON.parse(listed.stdout)).toMatchObject({
      entries: [{ name: 'report', target: 'global', path: manifest }],
    })
    const read = ['skill', 'read', '--layer', 'global', '--name', 'report']
    const remove = ['skill', 'delete', '--layer', 'global', '--name', 'report']
    const guide = ['--file', 'references/guide.md']
    expect((await run(read)).stdout).toContain('manifest')
    expect((await run([...read, ...guide])).stdout).toContain('guide-before')
    expect(await run([...read, '--file', '../elsewhere.md'])).toMatchObject({
      exit_code: 1,
      stdout: '',
    })
    expect(await run([...remove, '--file', 'SKILL.md'])).toMatchObject({ exit_code: 1, stdout: '' })

    // A later writer changes the attachment without lending this channel its evidence.
    records.set(attachment, { body: 'guide-after', updatedAt: 4 })
    const staleReply = await run(remove)
    expect(staleReply.exit_code).toBe(1)
    expect(staleReply.stderr).toContain('stale')
    expect(records.get(manifest)?.body).toBe('manifest')
    expect(records.get(attachment)?.body).toBe('guide-after')
    const separate = await newJob()
    const separateReply = await separate(remove)
    expect(separateReply.exit_code).toBe(1)
    expect(separateReply.stderr).toContain('Read')
    expect((await run([...read, ...guide])).stdout).toContain('guide-after')
    expect(await run(remove)).toMatchObject({ exit_code: 0 })
    expect(records.has(manifest)).toBe(false)
    expect(records.has(attachment)).toBe(false)
    expect(records.get(command)?.body).toBe('command-before')

    const edit = [
      'command',
      'edit',
      '--layer',
      'global',
      '--name',
      'report',
      '--old_string',
      'before',
      '--new_string',
      'after',
    ]
    expect(await run(edit)).toMatchObject({ exit_code: 1 })
    expect(
      (await run(['command', 'read', '--layer', 'global', '--name', 'report'])).stdout,
    ).toContain('command-before')
    expect(await run(edit)).toMatchObject({ exit_code: 0 })
    expect(records.get(command)?.body).toBe('command-after')
  } finally {
    peer.close()
    await host.close()
  }
})

it('lists and reads memory snapshots only when every participant is in the shell layers', async () => {
  const alpha = keypair()
  const beta = keypair()
  const host = await startPlugin({
    agents: ['owner'],
    trusted: [
      { name: 'alpha', key: alpha.publicKey },
      { name: 'beta', key: beta.publicKey },
    ],
    memory: { autoRecall: false },
  })
  const channels = new Map<string, string>()
  function connect(name: 'alpha' | 'beta'): FakeNode {
    const peer: FakeNode = connectFakeNode({
      url: host.url,
      keys: name === 'alpha' ? alpha : beta,
      name,
      nodeId: `id-${name}`,
      capabilities: [CAPABILITY_COMMAND_BRIDGE],
      answer(request) {
        if (request.method === 'shell.start') {
          channels.set(name, channelFrom(request))
          return reply(peer, request, { id: '12-1', resolved_as: 'bash', workdir: '/home/test' })
        }
        return reply(peer, request, request.method === 'mcp.list' ? { page, servers: [] } : {})
      },
    })
    return peer
  }
  const left = connect('alpha')
  const right = connect('beta')
  try {
    await Promise.all([left.welcome, right.welcome])
    const owner = host.agent('owner')
    const targets = ['global', 'node:beta']
    const text = 'note scoped to the beta shell and global'
    await expect(
      executeTool(host.tool('owner', 'retain')!, { targets, text }, toolExecution(owner)),
    ).resolves.toMatchObject({ isError: false })
    const recall = await executeTool(
      host.tool('owner', 'recall')!,
      { targets, match: 'all', selector: ['1'] },
      toolExecution(owner),
    )
    const path = recall.execution?.stored?.path
    if (path === undefined) throw new Error('Expected a snapshot for the remaining record')

    async function open(node: string, peer: FakeNode) {
      await expect(
        executeTool(
          host.tool('owner', 'shell')!,
          { target: `node:${node}`, command: 'run', run_in_background: true },
          toolExecution(owner),
        ),
      ).resolves.toMatchObject({ isError: false })
      return client(peer, channels.get(node)!)
    }
    const denied = await open('alpha', left)
    const admitted = await open('beta', right)
    const list = ['--json', 'result', 'ls']
    const read = ['result', 'read', '--path', path]
    const hidden = await denied(list)
    expect(hidden.exit_code).toBe(0)
    expect(hidden.stdout).not.toContain(path)
    const refused = await denied(read)
    expect(refused).toMatchObject({ exit_code: 1, stdout: '' })
    expect(refused.stderr).toContain('result unavailable')
    expect((await admitted(list)).stdout).toContain(path)
    const result = await admitted(read)
    expect(result.exit_code).toBe(0)
    expect(result.stdout.replaceAll('\n\u21b3', '')).toContain(text)
  } finally {
    left.close()
    right.close()
    await host.close()
  }
})

it('uses the selected memory space and gives a node-only child paged reads but no writes', async () => {
  const keys = keypair()
  const { storageDomain, attached } = managedStorage(
    new Map([['child', { permissions: { allow: ['node:alpha'] } }]]),
  )
  const host = await startPlugin({
    trusted: [{ name: 'alpha', key: keys.publicKey }],
    services: { storageDomain },
    memory: { autoRecall: false, rootRecall: 'reflect' },
  })
  const channels = new Map<string, string>()
  const peer: FakeNode = connectFakeNode({
    url: host.url,
    keys,
    capabilities: [CAPABILITY_COMMAND_BRIDGE],
    answer(request) {
      if (request.method === 'shell.start') {
        const agent = request.agent!
        channels.set(agent, channelFrom(request))
        return reply(peer, request, {
          id: agent === 'owner' ? '12-1' : '12-2',
          resolved_as: 'bash',
          workdir: '/home/test',
        })
      }
      return reply(peer, request, request.method === 'mcp.list' ? { page, servers: [] } : {})
    },
  })
  try {
    await Promise.all([peer.welcome, attached])
    const owner = host.createAgent('owner')
    const child = host.createAgent('child', { origin: 'subagent' })
    async function channelFor(agent: FakeAgent) {
      expect(
        await host.tool(agent.id, 'shell')!.execute(
          {
            target: 'node:alpha',
            command: 'run',
            run_in_background: true,
          },
          toolExecution(agent),
        ),
      ).toMatchObject({ isError: false })
      return client(peer, channels.get(agent.id)!)
    }
    const writer = await channelFor(owner)
    expect(await writer(['memory', 'retain', '--text', 'orchard node memo'])).toMatchObject({
      exit_code: 0,
    })
    expect(
      await writer(['memory', 'retain', '--layer', 'global', '--text', 'orchard global sentinel']),
    ).toMatchObject({ exit_code: 0 })
    const reader = await channelFor(child)
    const first = await reader(['memory', 'recall', '-j', '{"selector":["1-1"]}'])
    expect(first.exit_code).toBe(0)
    expect(first.stdout).not.toContain('orchard node memo')
    const next = await reader(['memory', 'recall', '-j', '{"selector":["2-2"]}'])
    expect(next.stdout).toContain('orchard node memo')
    expect(next.stdout).not.toContain('orchard global sentinel')
    expect(await reader(['memory', 'retain', '--text', 'refused child mutation'])).toMatchObject({
      exit_code: 2,
      stdout: '',
    })
    expect(await reader(['memory', 'recall', '--layer', 'global'])).toMatchObject({
      exit_code: 2,
      stdout: '',
    })
    expect(await writer(['memory', 'reflect', '--query', 'orchard'])).toMatchObject({
      exit_code: 2,
      stdout: '',
    })
    expect(await reader(['memory', 'recall', '-j', '{"targets":["global"]}'])).toMatchObject({
      exit_code: 2,
      stdout: '',
    })
    const inspected = await executeTool(
      host.tool('owner', 'recall')!,
      { targets: ['node:alpha'] },
      toolExecution(owner),
    )
    expect(inspected.value).toMatchObject({ items: [{ text: 'orchard node memo' }] })
    expect(inspected.value).not.toHaveProperty('context')
  } finally {
    peer.close()
    await host.close()
  }
})
