/**
 * The remote `shell` as the model meets it, over a real socket.
 *
 * The node here is the harness's protocol peer, so every assertion is about
 * frames that actually crossed the wire: which method was called, whether the
 * requested family travelled at all, which working directory the request
 * carried, what budget and transport deadline travelled with it, and how the
 * node's answer becomes native terminal text. The failures matter as much as the
 * successes: a call with no workdir is refused as `target_required` before the
 * node hears anything, a workdir outside `res://fs` is `path_invalid`, an
 * unknown or offline node is reported as itself, and a command timeout keeps the
 * output it produced instead of reporting silence.
 */
import { afterEach, describe, expect, it } from 'vitest'
import type { ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { ErrorCode, Request, WeavedToSigil } from 'sigil'
import { connectFakeNode, keypair, waitFor, type FakeNode } from 'sigil/testing'
import { startPlugin, type PluginHost } from '../../support/plugin.js'

const keys = keypair()
const hosts: PluginHost[] = []
const nodes: FakeNode[] = []

/** Every call in these tests is uncancelled unless a test says otherwise. */
const EXEC = { signal: new AbortController().signal } as unknown as ToolRunContext
const TRUSTED = [{ name: 'alpha', key: keys.publicKey }]

/** One started plugin with one created agent and its shell tool. */
async function serve(): Promise<{
  host: PluginHost
  shell: ToolDefinition
  agent: string
}> {
  const host = await startPlugin({ trusted: TRUSTED })
  hosts.push(host)
  const agent = host.createAgent('agent-1')
  const shell = host.tool(agent.id, 'shell')
  if (shell === undefined) throw new Error('the agent scope has no shell tool')
  return { host, shell, agent: agent.id }
}

/**
 * Connect one node and send whatever `reply` returns for each `shell.run`.
 * @returns the node, for assertions on the frames it received.
 */
function serveNode(
  host: PluginHost,
  reply: (request: Request) => WeavedToSigil | readonly WeavedToSigil[] | undefined,
): FakeNode {
  const holder: { node?: FakeNode } = {}
  const node = connectFakeNode({
    url: host.url,
    keys,
    answer: (request) => {
      const frames = reply(request)
      if (frames === undefined) return
      for (const frame of Array.isArray(frames) ? frames : [frames]) holder.node?.send(frame)
    },
  })
  holder.node = node
  nodes.push(node)
  return node
}

/** Answer one request with a successful result. */
function ok(request: Request, result: unknown): WeavedToSigil {
  return { type: 'response', id: request.id, ok: true, result }
}

/** Answer one request with a wire error. */
function err(request: Request, code: ErrorCode, message: string, data?: unknown): WeavedToSigil {
  return {
    type: 'response',
    id: request.id,
    ok: false,
    error: { code, message, ...(data === undefined ? {} : { data }) },
  }
}

/** Send one streaming fragment on the request's own id. */
function event(
  request: Request,
  stream: 'stdout' | 'stderr',
  seq: number,
  data: string,
  lost?: boolean,
): WeavedToSigil {
  return {
    type: 'event',
    id: request.id,
    stream,
    seq,
    data,
    ...(lost === undefined ? {} : { lost }),
  }
}

/** The frozen result of a clean command, resolved to bash unless overridden. */
function run(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    resolved_as: 'bash',
    exit_code: 0,
    stdout: 'done\n',
    stderr: '',
    stdout_lost: false,
    stderr_lost: false,
    ...overrides,
  }
}

/** The failure one call is expected to raise, as the model would meet it. */
interface Failure {
  readonly code: string
  readonly message: string
}

/**
 * Await one call that must fail, and hand back its failure.
 * @param call - the tool execution under test.
 * @returns the thrown failure's code and message.
 */
async function rejection(call: Promise<unknown>): Promise<Failure> {
  try {
    await call
  } catch (error) {
    if (typeof error === 'object' && error !== null && 'code' in error && 'message' in error) {
      const { code, message } = error
      if (typeof code === 'string' && typeof message === 'string') return { code, message }
    }
    throw error
  }
  throw new Error('the call succeeded but a failure was expected')
}

/** Render one value the way the model would see it. */
function render(tool: ToolDefinition, args: unknown, value: unknown): string {
  const blocks = tool.output.render(args, value as never)
  const [first] = blocks
  if (first === undefined || first.type !== 'text') throw new Error('expected one text block')
  return first.text
}

const BUILD = { description: 'Build the project', command: 'pnpm build' }

afterEach(async () => {
  await Promise.all(hosts.splice(0).map(async (host) => host.close()))
  for (const node of nodes.splice(0)) node.close()
})

describe('remote shell routing', () => {
  it('sends one shell.run for the workdir node and renders terminal text', async () => {
    const { host, shell, agent } = await serve()
    const node = serveNode(host, (request) => ok(request, run()))
    await node.welcome

    const args = { ...BUILD, workdir: 'res://fs/alpha/abs/home/dev/proj' }
    const value = await shell.execute(args, EXEC)

    expect(node.requests).toHaveLength(1)
    const [request] = node.requests
    expect(request.method).toBe('shell.run')
    // No family was named, so none is on the wire: the node resolves it.
    expect(request.params).toEqual({
      command: 'pnpm build',
      workdir: '/home/dev/proj',
      timeout_ms: 120_000,
    })
    expect(request.params).not.toHaveProperty('shell')
    expect(request.grant_roots).toEqual(['/'])
    // The transport budget is the command's budget plus the cleanup grace, so a
    // node enforcing its own timeout can still answer first.
    expect(request.deadline_ms).toBe(125_000)
    // The value is the frozen `shell.run` result, untouched, including the family
    // the node chose.
    expect(value).toEqual(run())
    expect(render(shell, args, value)).toBe('done\n[shell: bash]')
    // The registration is scoped to this agent, and it is the one shell tool: the
    // host's own shell names are never registered by this surface.
    expect(host.registry.own(agent)).toContain('shell')
    expect(host.registry.own(agent)).not.toContain('bash')
    expect(host.registry.own(agent)).not.toContain('pwsh')
  })

  it('stores an oversized foreground result and renders a preview', async () => {
    const { host, shell, agent } = await serve()
    const lines = Array.from({ length: 301 }, (_, index) => `line ${index + 1}`)
    const node = serveNode(host, (request) => ok(request, run({ stdout: `${lines.join('\n')}\n` })))
    await node.welcome

    const exec = {
      signal: new AbortController().signal,
      agent: { id: agent },
    } as unknown as ToolRunContext
    const args = { ...BUILD, workdir: 'res://fs/alpha/abs/home/dev/proj' }
    const value = await shell.execute(args, exec)
    const output = render(shell, args, structuredClone(value))
    expect(output).toContain('Output truncated: showing lines 1-300 of 302.')
    const uri = /res:\/\/result\/[A-Za-z0-9_-]+/u.exec(output)?.[0]
    expect(uri).toBeDefined()

    const read = host.tool(agent, 'read')
    if (read === undefined) throw new Error('the agent scope has no read tool')
    const window = (await read.execute({ file_path: uri }, exec)) as {
      totalLines: number
    }
    expect(window.totalLines).toBeGreaterThan(300)
  })

  it('forwards an explicit family and keeps the one the node reports', async () => {
    const { host, shell } = await serve()
    const node = serveNode(host, (request) => ok(request, run({ resolved_as: 'pwsh' })))
    await node.welcome

    const args = {
      description: 'List the working directory',
      command: 'Get-ChildItem',
      workdir: 'res://fs/alpha/abs/C:/work',
      shell: 'pwsh',
    }
    const value = (await shell.execute(args, EXEC)) as { resolved_as: string }
    expect(node.requests[0]?.params).toEqual({
      shell: 'pwsh',
      command: 'Get-ChildItem',
      workdir: 'C:/work',
      timeout_ms: 120_000,
    })
    // The node's answer is authoritative about what ran.
    expect(value.resolved_as).toBe('pwsh')
  })

  it('passes an explicit budget and the workdir spelling the target OS uses', async () => {
    const { host, shell } = await serve()
    const node = serveNode(host, (request) => ok(request, run()))
    await node.welcome

    await shell.execute(
      { ...BUILD, workdir: 'res://fs/alpha/abs//nas/share/proj', timeout_ms: 600_000 },
      EXEC,
    )
    expect(node.requests[0]?.params).toEqual({
      command: 'pnpm build',
      workdir: '//nas/share/proj',
      timeout_ms: 600_000,
    })
    expect(node.requests[0]?.deadline_ms).toBe(605_000)
  })

  it('sends the workspace with a relative workdir for either family', async () => {
    const { host, shell } = await serve()
    const node = serveNode(host, (request) => ok(request, run()))
    await node.welcome

    const args = { ...BUILD, workdir: 'res://fs/alpha/ws/proj/src', timeout_ms: 30_000 }
    await shell.execute(args, EXEC)
    expect(node.requests[0]?.params).toEqual({
      command: 'pnpm build',
      workdir: 'src',
      timeout_ms: 30_000,
      workspace: 'proj',
    })
    await shell.execute({ ...args, workdir: 'res://fs/alpha/ws/proj/.', shell: 'pwsh' }, EXEC)
    expect(node.requests[1]?.params).toEqual({
      shell: 'pwsh',
      command: 'pnpm build',
      workdir: '.',
      timeout_ms: 30_000,
      workspace: 'proj',
    })
    await shell.execute({ ...args, workdir: 'res://fs/alpha/ws/proj', shell: 'bash' }, EXEC)
    expect(node.requests[2]?.params).toEqual({
      shell: 'bash',
      command: 'pnpm build',
      workdir: '.',
      timeout_ms: 30_000,
      workspace: 'proj',
    })
    await shell.execute({ ...args, workdir: 'res://fs/alpha/ws/proj/' }, EXEC)
    expect(node.requests[3]?.params).toEqual({
      command: 'pnpm build',
      workdir: '.',
      timeout_ms: 30_000,
      workspace: 'proj',
    })

    // The terminal card shows the directory the model named — the native path
    // for an absolute workdir, the relative one inside a workspace — and never a
    // rewritten URI.
    expect(shell.presentCall?.(args)).toMatchObject({ card: 'terminal', cwd: 'src' })
  })
})

describe('remote shell result rendering', () => {
  it('marks stderr, a lost tail, and a nonzero exit', async () => {
    const { host, shell } = await serve()
    const node = serveNode(host, (request) =>
      ok(request, run({ exit_code: 3, stdout: 'partial', stderr: 'boom\n', stderr_lost: true })),
    )
    await node.welcome

    const args = { ...BUILD, workdir: 'res://fs/alpha/abs/home/dev/proj' }
    const value = await shell.execute(args, EXEC)
    expect(render(shell, args, value)).toBe(
      ['partial', '[stderr]', 'boom', '[stderr lost]', '[exit code: 3]', '[shell: bash]'].join(
        '\n',
      ),
    )
  })

  it('reports a signal instead of an exit code', async () => {
    const { host, shell } = await serve()
    const node = serveNode(host, (request) =>
      ok(request, run({ exit_code: null, signal: 'SIGKILL', stdout: '' })),
    )
    await node.welcome

    const args = { ...BUILD, workdir: 'res://fs/alpha/abs/home/dev/proj' }
    const value = await shell.execute(args, EXEC)
    expect(value).toEqual({
      resolved_as: 'bash',
      exit_code: null,
      signal: 'SIGKILL',
      stdout: '',
      stderr: '',
      stdout_lost: false,
      stderr_lost: false,
    })
    expect(render(shell, args, value)).toBe(
      '(no output)\n[killed by signal: SIGKILL]\n[shell: bash]',
    )
  })

  it('renders a silent clean run as no output', async () => {
    const { host, shell } = await serve()
    const node = serveNode(host, (request) => ok(request, run({ stdout: '' })))
    await node.welcome

    const args = { ...BUILD, workdir: 'res://fs/alpha/abs/home/dev/proj' }
    const value = await shell.execute(args, EXEC)
    expect(render(shell, args, value)).toBe('(no output)\n[shell: bash]')
  })

  it('shows a value that is not a run result as data', async () => {
    const { shell } = await serve()
    expect(render(shell, BUILD, { unexpected: true })).toBe(
      JSON.stringify({ unexpected: true }, null, 2),
    )
  })
})

describe('remote shell failures', () => {
  it('refuses a call with no workdir as target_required', async () => {
    const { host, shell } = await serve()
    const node = serveNode(host, (request) => ok(request, run()))
    await node.welcome

    await expect(shell.execute(BUILD, EXEC)).rejects.toMatchObject({ code: 'target_required' })
    await expect(shell.execute({ ...BUILD, workdir: '   ' }, EXEC)).rejects.toMatchObject({
      code: 'target_required',
    })
    expect(node.requests).toHaveLength(0)
  })

  it('refuses a path-only grant the shell process capability', async () => {
    const host = await startPlugin({
      trusted: TRUSTED,
      grants: { default: { nodes: [{ name: 'alpha', roots: ['/'] }] } },
    })
    hosts.push(host)
    const agent = host.createAgent('agent-1')
    const shell = host.tool(agent.id, 'shell')
    if (shell === undefined) throw new Error('the agent scope has no shell tool')
    const node = serveNode(host, (request) => ok(request, run()))
    await node.welcome

    await expect(
      shell.execute({ ...BUILD, workdir: 'res://fs/alpha/abs/home/dev/proj' }, EXEC),
    ).rejects.toMatchObject({
      code: 'grant_denied',
      data: { reason: 'process_not_granted', capability: 'shell' },
    })
    expect(node.requests).toHaveLength(0)
  })

  it('refuses a node outside the agent grant before any request', async () => {
    const host = await startPlugin({
      trusted: TRUSTED,
      grants: { default: { nodes: [] } },
    })
    hosts.push(host)
    const agent = host.createAgent('agent-1')
    const shell = host.tool(agent.id, 'shell')
    if (shell === undefined) throw new Error('the agent scope has no shell tool')
    const node = serveNode(host, (request) => ok(request, run()))
    await node.welcome

    await expect(
      shell.execute({ ...BUILD, workdir: 'res://fs/alpha/abs/home/dev/proj' }, EXEC),
    ).rejects.toMatchObject({ code: 'grant_denied' })
    expect(node.requests).toHaveLength(0)
  })

  it('refuses a local, incomplete, or escaping workdir before any node hears about it', async () => {
    const { host, shell } = await serve()
    const node = serveNode(host, (request) => ok(request, run()))
    await node.welcome

    for (const workdir of [
      '/home/dev/proj',
      'res://fs/alpha/ws/proj/../../etc',
      'res://fs/alpha/ws/proj//home/dev',
      'res://fs/alpha/abs/',
    ]) {
      await expect(shell.execute({ ...BUILD, workdir }, EXEC), workdir).rejects.toMatchObject({
        code: 'path_invalid',
      })
    }
    expect(node.requests).toHaveLength(0)
  })

  it('rejects a budget the frozen contract refuses', async () => {
    const { host, shell } = await serve()
    const node = serveNode(host, (request) => ok(request, run()))
    await node.welcome

    for (const timeout_ms of [0, -1, 1.5, 600_001]) {
      await expect(
        shell.execute({ ...BUILD, workdir: 'res://fs/alpha/abs/home/dev/proj', timeout_ms }, EXEC),
      ).rejects.toMatchObject({ code: 'bad_frame' })
    }
    expect(node.requests).toHaveLength(0)
  })

  it('rejects an empty description or command', async () => {
    const { shell } = await serve()
    await expect(
      shell.execute({ ...BUILD, description: '  ', workdir: 'res://fs/alpha/abs/x' }, EXEC),
    ).rejects.toMatchObject({ code: 'bad_frame' })
    await expect(
      shell.execute({ ...BUILD, command: '', workdir: 'res://fs/alpha/abs/x' }, EXEC),
    ).rejects.toMatchObject({ code: 'bad_frame' })
  })

  it('reports an unknown node instead of running anything', async () => {
    const { shell } = await serve()
    await expect(
      shell.execute({ ...BUILD, workdir: 'res://fs/ghost/abs/home/dev' }, EXEC),
    ).rejects.toMatchObject({ code: 'node_unknown' })
  })

  it('reports a node that went offline', async () => {
    const { host, shell } = await serve()
    const node = serveNode(host, (request) => ok(request, run()))
    await node.welcome
    node.close()
    await waitFor(() => host.logs.some((line) => line.message.includes('is offline')))

    await expect(
      shell.execute({ ...BUILD, workdir: 'res://fs/alpha/abs/home/dev' }, EXEC),
    ).rejects.toMatchObject({ code: 'node_offline' })
  })

  it('passes shell_unavailable through with the node’s available list', async () => {
    const { host, shell } = await serve()
    const node = serveNode(host, (request) =>
      err(request, 'shell_unavailable', 'pwsh is not configured on this node', {
        available: ['bash'],
      }),
    )
    await node.welcome

    const failure = await rejection(
      shell.execute(
        {
          ...BUILD,
          command: 'Get-Location',
          workdir: 'res://fs/alpha/abs/C:/work',
          shell: 'pwsh',
        },
        EXEC,
      ),
    )
    expect(failure.code).toBe('shell_unavailable')
    expect(failure.message).toContain('pwsh is not configured on this node')
    expect(failure.message).toContain('available: bash')
  })

  it('rejects a malformed run result as an upstream fault', async () => {
    const { host, shell } = await serve()
    const answers: unknown[] = [
      // The answer must name a family the protocol knows, or it is not a run.
      run({ resolved_as: undefined }),
      run({ resolved_as: 'nushell' }),
      run({ stdout_lost: 'no' }),
      run({ exit_code: null }),
      run({ signal: 'SIGTERM' }),
      [],
    ]
    const node = serveNode(host, (request) => ok(request, answers.shift()))
    await node.welcome

    for (let index = 0; index < 6; index += 1) {
      await expect(
        shell.execute({ ...BUILD, workdir: 'res://fs/alpha/abs/home/dev' }, EXEC),
      ).rejects.toMatchObject({
        code: 'upstream_error',
        message: expect.stringContaining('shell.run'),
      })
    }
    expect(node.requests).toHaveLength(6)
  })

  it('keeps a command timeout’s partial output from the node’s own answer', async () => {
    const { host, shell } = await serve()
    const node = serveNode(host, (request) => [
      event(request, 'stdout', 0, 'building\n'),
      err(request, 'timeout', 'the command exceeded its budget', {
        reason: 'command_timeout',
        stdout: 'building\npartial\n',
        stderr: 'warning\n',
        stdout_lost: false,
        stderr_lost: true,
      }),
    ])
    await node.welcome

    const failure = await rejection(
      shell.execute({ ...BUILD, workdir: 'res://fs/alpha/abs/home/dev', timeout_ms: 2_000 }, EXEC),
    )

    expect(failure.code).toBe('timeout')
    // The node already drained both tails, so its answer is authoritative and
    // the collected event is not counted a second time.
    expect(failure.message).toContain('partial')
    expect(failure.message).not.toContain('building\nbuilding')
    expect(failure.message).toContain('warning')
    expect(failure.message).toContain('[stderr lost]')
    expect(failure.message).toContain('[timed out after 2000ms]')
  })

  it('appends collected output to a node-side failure', async () => {
    const { host, shell } = await serve()
    const node = serveNode(host, (request) => [
      event(request, 'stdout', 0, 'compiling\n'),
      event(request, 'stderr', 0, 'deprecated\n'),
      err(request, 'upstream_error', 'the command could not be started', {
        reason: 'spawn_failed',
      }),
    ])
    await node.welcome

    const failure = await rejection(
      shell.execute({ ...BUILD, workdir: 'res://fs/alpha/abs/home/dev' }, EXEC),
    )
    // The node's own code survives; the output it did produce is kept.
    expect(failure.code).toBe('upstream_error')
    expect(failure.message).toContain('the command could not be started')
    expect(failure.message).toContain('compiling')
    expect(failure.message).toContain('[stderr]\ndeprecated')
  })

  it('keeps a timeout’s collected output when the node reports none', async () => {
    const { host, shell } = await serve()
    const node = serveNode(host, (request) => [
      event(request, 'stdout', 0, 'step one\n'),
      event(request, 'stdout', 1, 'step two\n'),
      err(request, 'timeout', 'the command exceeded its budget'),
    ])
    await node.welcome

    const failure = await rejection(
      shell.execute({ ...BUILD, workdir: 'res://fs/alpha/abs/home/dev', timeout_ms: 1_500 }, EXEC),
    )

    expect(failure.code).toBe('timeout')
    expect(failure.message).toContain('step one\nstep two\n')
    expect(failure.message).toContain('[timed out after 1500ms]')
  })

  it('cancels a live command once and drops its late answer', async () => {
    const { host, shell } = await serve()
    const node = serveNode(host, () => undefined)
    await node.welcome

    const controller = new AbortController()
    const call = shell.execute({ ...BUILD, workdir: 'res://fs/alpha/abs/home/dev' }, {
      signal: controller.signal,
    } as ToolRunContext)
    await waitFor(() => node.requests.length === 1)
    controller.abort()

    await expect(call).rejects.toMatchObject({ code: 'cancelled' })
    await waitFor(() => node.cancels.length === 1)
    const [request] = node.requests
    expect(node.cancels[0]).toMatchObject({ id: request?.id, reason: 'cancelled' })

    // A terminal answer that arrives after the local settlement is dropped, so
    // the call has exactly one outcome.
    node.send(ok(request, run()))
    await waitFor(() =>
      host.logs.some((line) => line.message.includes('ignoring response for unknown request')),
    )
    expect(node.cancels).toHaveLength(1)
  })
})

describe('remote shell presentation', () => {
  it('presents the terminal card and its exit status', async () => {
    const { host, shell } = await serve()
    const node = serveNode(host, (request) =>
      ok(request, run({ exit_code: 2, stdout: 'out\n', stderr: 'err\n' })),
    )
    await node.welcome

    const args = { ...BUILD, workdir: 'res://fs/alpha/abs/home/dev/proj' }
    const value = await shell.execute(args, EXEC)
    expect(shell.presentCall?.({ ...args, workdir: args.workdir })).toMatchObject({
      card: 'terminal',
      title: 'pnpm build',
      description: 'Build the project',
      cwd: '/home/dev/proj',
    })

    const meta = shell.output.presentationMeta?.(args, value as never)
    // The family that ran is part of the persisted metadata, so a replayed
    // transcript still knows which shell produced this text.
    expect(meta).toMatchObject({
      resolved_as: 'bash',
      exit_code: 2,
      stdout: 'out\n',
      stderr: 'err\n',
    })
    const view = shell.presentResult?.(args, {
      content: shell.output.render(args, value as never),
      isError: false,
      meta: meta,
    })
    expect(view).toEqual({
      card: 'terminal',
      output: 'out\n[stderr]\nerr\n',
      exitCode: 2,
    })
  })

  it('presents a failure as console text without an exit pill', async () => {
    const { shell } = await serve()
    const view = shell.presentResult?.(BUILD, {
      content: [{ type: 'text', text: 'alpha: shell_unavailable: no bash\n' }],
      isError: true,
      meta: {},
    })
    expect(view).toEqual({
      card: 'generic',
      content: [{ type: 'text', text: '```console\nalpha: shell_unavailable: no bash\n```' }],
    })
  })

  it('declines metadata that is not a complete run', async () => {
    const { shell } = await serve()
    expect(
      shell.presentResult?.(BUILD as never, {
        content: [{ type: 'text', text: 'x' }],
        isError: false,
        meta: { exit_code: 'zero' },
      }),
    ).toBeUndefined()
    // A run that does not name its family is not a complete run either: the
    // terminal would otherwise claim a shell it cannot show.
    expect(
      shell.presentResult?.(BUILD as never, {
        content: [{ type: 'text', text: 'x' }],
        isError: false,
        meta: { exit_code: 0, stdout: '', stderr: '', stdout_lost: false, stderr_lost: false },
      }),
    ).toBeUndefined()
  })
})
