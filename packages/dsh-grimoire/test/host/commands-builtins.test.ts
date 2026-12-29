import {
  CAPABILITY_COMMAND_BRIDGE,
  METHOD_COMMAND_REPLY,
  METHOD_COMMAND_REVOKE,
  NOTIFY_COMMAND_CANCELLED,
  NOTIFY_COMMAND_REQUEST,
} from 'sigil'
import { connectFakeNode, keypair, waitFor } from 'sigil/testing'
import { expect, it } from 'vitest'

import { getGrimoireHost } from '#dsh-grimoire/contract'
import { GLOBAL_FILES_DOMAIN, GLOBAL_FILES_TABLE } from '#dsh-grimoire/storage/global'

import { managedStorage } from '../support/agent-storage.js'
import { asHostAgent, executeTool, startPlugin, toolExecution } from '../support/plugin.js'

import type { CommandReplyParams, JobInfo, Request, ShellStartParams } from 'sigil'
import type { FakeNode } from 'sigil/testing'

import type { FakeAgent } from '../support/plugin.js'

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
  const { commands } = request.params as ShellStartParams
  if (commands === undefined) throw new Error('shell did not receive a command channel')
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
    const answer = request.params as CommandReplyParams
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
    expect(await answerFor(peer, id, '0')).toMatchObject({
      exit_code: 1,
      stdout: '',
      stderr: expect.stringContaining('cannot wait for itself'),
    })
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
        const params = request.params as { id: string; selector?: readonly string[] }
        expect(params.id).toBe('12-1')
        expect(request.agent).toBe('owner')
        const last = params.selector?.[0] === '2-'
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
    expect(await unauthorized(['result', 'read', '--path', path!])).toMatchObject({
      exit_code: 1,
      stdout: '',
      stderr: expect.stringContaining('result unavailable'),
    })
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
    deleteMany: async (keys: readonly string[]) => {
      let count = 0
      for (const key of new Set(keys)) {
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
    expect(await run(remove)).toMatchObject({
      exit_code: 1,
      stderr: expect.stringContaining('stale'),
    })
    expect(records.get(manifest)?.body).toBe('manifest')
    expect(records.get(attachment)?.body).toBe('guide-after')
    const separate = await newJob()
    expect(await separate(remove)).toMatchObject({
      exit_code: 1,
      stderr: expect.stringContaining('Read'),
    })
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
    const inspected = await executeTool(
      host.tool('owner', 'recall')!,
      { target: 'node:alpha' },
      toolExecution(owner),
    )
    expect(inspected.value).toMatchObject({ items: [{ text: 'orchard node memo' }] })
    expect(inspected.value).not.toHaveProperty('context')
  } finally {
    peer.close()
    await host.close()
  }
})
