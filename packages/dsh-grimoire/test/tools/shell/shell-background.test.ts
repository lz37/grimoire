/**
 * `run_in_background` on the remote `shell`, over a real socket.
 *
 * The call turns one detached command into a job id, and the id is only useful
 * if the job tools can route it back to the node that issued it. These tests
 * therefore check the seam end to end: the `shell.start` request carries no
 * command timeout and no family unless the model named one, the value is the
 * native background handle including the family the node resolved, and a
 * following `job_output` for that id reaches the same node with the right
 * cursor — all through the plugin's own wiring, not a hand-built link.
 *
 * A foreground call keeps its request and terminal card, and appends the
 * resolved family to the model-facing terminal text.
 */
import { afterEach, describe, expect, it } from 'vitest'
import type { ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { Request, WeavedToSigil } from 'sigil'
import { connectFakeNode, keypair, type FakeNode } from 'sigil/testing'
import { startPlugin, type PluginHost } from '../../support/plugin.js'

const keys = keypair()
const hosts: PluginHost[] = []
const nodes: FakeNode[] = []
const EXEC = { signal: new AbortController().signal } as unknown as ToolRunContext
const TRUSTED = [{ name: 'alpha', key: keys.publicKey }]

/** One started plugin with one created agent and its shell tool. */
async function serve(): Promise<{
  host: PluginHost
  shell: ToolDefinition
  agent: string
  jobOutput: ToolDefinition
}> {
  const host = await startPlugin({ trusted: TRUSTED })
  hosts.push(host)
  const agent = host.createAgent('agent-1')
  const shell = host.tool(agent.id, 'shell')
  const jobOutput = host.tool(agent.id, 'job_output')
  if (shell === undefined) throw new Error('the agent scope has no shell tool')
  if (jobOutput === undefined) throw new Error('the agent scope has no job_output tool')
  return { host, shell, agent: agent.id, jobOutput }
}

/** Connect one node and answer each request with what `reply` returns. */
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
function err(request: Request, code: 'shell_unavailable', message: string): WeavedToSigil {
  return { type: 'response', id: request.id, ok: false, error: { code, message } }
}

/** Render one value the way the model would see it. */
function render(tool: ToolDefinition, args: unknown, value: unknown): string {
  const [first] = tool.output.render(args, value as never)
  if (first === undefined || first.type !== 'text') throw new Error('expected one text block')
  return first.text
}

afterEach(async () => {
  await Promise.all(hosts.splice(0).map(async (host) => host.close()))
  for (const node of nodes.splice(0)) node.close()
})

describe('run_in_background', () => {
  it('sends shell.start without a timeout and returns the native handle', async () => {
    const { host, shell } = await serve()
    const node = serveNode(host, (request) =>
      ok(request, {
        resolved_as: 'bash',
        job_id: 'bash-0123456789abcdef',
        workdir: '/home/zero',
      }),
    )
    await node.welcome

    const args = {
      description: 'watch the build',
      command: 'make -j8',
      workdir: 'res://fs/alpha/abs/home/zero',
      run_in_background: true,
    }
    const value = await shell.execute(args, EXEC)

    expect(node.requests).toHaveLength(1)
    const [request] = node.requests
    expect(request.method).toBe('shell.start')
    // No family was named, so none is on the wire; the node resolved it.
    expect(request.params).toEqual({
      command: 'make -j8',
      workdir: '/home/zero',
    })
    expect(request.params).not.toHaveProperty('shell')
    expect(request.deadline_ms).toBe(30_000)
    expect(value).toEqual({
      kind: 'background',
      // The node issues the raw id; the model-visible id names the node too.
      jobId: 'alpha:bash-0123456789abcdef',
      cwd: '/home/zero',
      resolved_as: 'bash',
    })
    expect(render(shell, args, value)).toBe(
      'started background job alpha:bash-0123456789abcdef\n[shell: bash]',
    )
  })

  it('forwards an explicit family and keeps the one the node started', async () => {
    const { host, shell } = await serve()
    const node = serveNode(host, (request) =>
      ok(request, { resolved_as: 'pwsh', job_id: 'pwsh-0011', workdir: 'C:/work' }),
    )
    await node.welcome

    const value = await shell.execute(
      {
        description: 'watch the build',
        command: 'Get-Content build.log -Wait',
        workdir: 'res://fs/alpha/abs/C:/work',
        shell: 'pwsh',
        run_in_background: true,
      },
      EXEC,
    )
    expect(node.requests[0]?.params).toEqual({
      shell: 'pwsh',
      command: 'Get-Content build.log -Wait',
      workdir: 'C:/work',
    })
    expect(value).toMatchObject({ kind: 'background', resolved_as: 'pwsh', cwd: 'C:/work' })
  })

  it('sends the workspace with a workspace-relative background workdir', async () => {
    const { host, shell } = await serve()
    const node = serveNode(host, (request) =>
      ok(request, {
        resolved_as: 'bash',
        job_id: 'bash-0011223344556677',
        workdir: '/home/zero/proj',
      }),
    )
    await node.welcome

    await shell.execute(
      {
        description: 'watch the build',
        command: 'make',
        workdir: 'res://fs/alpha/ws/proj/sub',
        run_in_background: true,
      },
      EXEC,
    )
    expect(node.requests[0]?.params).toEqual({
      command: 'make',
      workdir: 'sub',
      workspace: 'proj',
    })
  })

  it('routes a later job_output for that id back to the same node', async () => {
    const { host, shell, jobOutput } = await serve()
    const node = serveNode(host, (request) => {
      if (request.method === 'shell.start') {
        return ok(request, {
          resolved_as: 'bash',
          job_id: 'bash-89abcdef01234567',
          workdir: '/home/zero',
        })
      }
      if (request.method === 'job.output') {
        return ok(request, {
          job: {
            id: 'bash-89abcdef01234567',
            kind: 'bash',
            label: 'watch the build',
            status: 'running',
            started_at: 1_700_000_000_000,
          },
          chunks: [{ seq: 0, channel: 'stdout', text: 'building\n' }],
          next_seq: 1,
          lossy: false,
        })
      }
      return undefined
    })
    await node.welcome

    await shell.execute(
      {
        description: 'watch the build',
        command: 'make',
        workdir: 'res://fs/alpha/abs/home/zero',
        run_in_background: true,
      },
      EXEC,
    )
    const value = await jobOutput.execute({ job_id: 'alpha:bash-89abcdef01234567' }, EXEC)

    expect(node.requests.map((request) => request.method)).toEqual(['shell.start', 'job.output'])
    expect(node.requests[1]?.params).toEqual({ job_id: 'bash-89abcdef01234567' })
    expect(value).toMatchObject({ text: 'building\n' })
  })

  it('kills a registered job before rejecting an invalid start acknowledgement', async () => {
    const { host, shell } = await serve()
    const node = serveNode(host, (request) => {
      if (request.method === 'shell.start') {
        return ok(request, { job_id: 'bash-invalid', workdir: '/home/zero' })
      }
      if (request.method === 'job.kill') return ok(request, {})
      throw new Error(`unexpected method ${request.method}`)
    })
    await node.welcome
    const args = {
      description: 'watch the build',
      command: 'make',
      workdir: 'res://fs/alpha/abs/home/zero',
      run_in_background: true,
    }
    await expect(shell.execute(args, EXEC)).rejects.toMatchObject({
      code: 'upstream_error',
      message:
        'node alpha answered shell.start with a resolved_as that is not a known shell family',
    })
    expect(node.requests.map((request) => request.method)).toEqual(['shell.start', 'job.kill'])
    expect(node.requests[1]?.params).toEqual({
      job_id: 'bash-invalid',
      reason: 'shell.start acknowledgement was invalid',
    })
  })

  it('keeps the node failure code when the start is refused', async () => {
    const { host, shell } = await serve()
    const node = serveNode(host, (request) => err(request, 'shell_unavailable', 'no bash here'))
    await node.welcome

    await expect(
      shell.execute(
        {
          description: 'watch the build',
          command: 'make',
          workdir: 'res://fs/alpha/abs/home/zero',
          run_in_background: true,
        },
        EXEC,
      ),
    ).rejects.toMatchObject({ code: 'shell_unavailable' })
  })

  it('keeps the foreground request and terminal shape when the flag is absent', async () => {
    const { host, shell } = await serve()
    const node = serveNode(host, (request) =>
      ok(request, {
        resolved_as: 'bash',
        exit_code: 0,
        stdout: 'done\n',
        stderr: '',
        stdout_lost: false,
        stderr_lost: false,
      }),
    )
    await node.welcome

    const args = { description: 'build', command: 'make', workdir: 'res://fs/alpha/abs/home/zero' }
    const value = await shell.execute(args, EXEC)
    expect(node.requests[0]?.method).toBe('shell.run')
    expect(node.requests[0]?.params).toEqual({
      command: 'make',
      workdir: '/home/zero',
      timeout_ms: 120_000,
    })
    expect(value).toMatchObject({ resolved_as: 'bash', exit_code: 0 })
    expect(render(shell, args, value)).toBe('done\n[shell: bash]')
  })
})

describe('background presentation', () => {
  it('uses the generic card for the start and a console block for its result', async () => {
    const { host, shell } = await serve()
    const node = serveNode(host, (request) =>
      ok(request, {
        resolved_as: 'pwsh',
        job_id: 'bash-0123456789abcdef',
        workdir: '/home/zero',
      }),
    )
    await node.welcome

    const args = {
      description: 'watch the build',
      command: 'make',
      workdir: 'res://fs/alpha/abs/home/zero',
      run_in_background: true,
    }
    expect(shell.presentCall?.(args)).toEqual({
      card: 'generic',
      title: 'make',
      kind: 'execute',
      rawInput: 'make',
      content: [{ type: 'text', text: 'watch the build' }],
    })

    const value = await shell.execute(args, EXEC)
    const meta = shell.output.presentationMeta?.(args, value as never)
    // The handle keeps the resolved family through persistence: a replayed
    // background card still knows which shell the job runs.
    expect(meta).toEqual({
      kind: 'background',
      jobId: 'alpha:bash-0123456789abcdef',
      cwd: '/home/zero',
      resolved_as: 'pwsh',
    })
    const result = {
      content: [{ type: 'text' as const, text: render(shell, args, value) }],
      isError: false,
      meta,
    }
    expect(shell.presentResult?.(args, result as never)).toEqual({
      card: 'generic',
      content: [
        {
          type: 'text',
          text: '```console\nstarted background job alpha:bash-0123456789abcdef\n[shell: pwsh]\n```',
        },
      ],
    })
  })
})
