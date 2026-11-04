/**
 * Workspace resources as the model meets them: five actions over a real socket.
 *
 * The node here is the harness's protocol peer, so every assertion is about what
 * actually crossed the wire. The `res` tool owns no workspace state: `open`
 * registers a root, `close` and `reload` name one existing workspace, `status`
 * reads one, and `list` reads a collection — and every one of those is one
 * `workspace.*` request whose answer is the node's. That is why an empty
 * collection is a successful answer, why a workspace the node forgot fails as
 * `ws_unknown`, and why nothing here ever appends a message to a conversation.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { HarnessError } from '@deepseek-ai/dsh-llm'
import type { ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools'
import { SigilError, type ErrorCode, type Request, type WeavedToSigil } from 'sigil'
import { connectFakeNode, keypair, type FakeNode } from 'sigil/testing'
import { startPlugin, type FakeAgent, type PluginHost } from '../../support/plugin.js'

const keys = keypair()
const hosts: PluginHost[] = []
const nodes: FakeNode[] = []

/** Every call in these tests is uncancelled unless a test says otherwise. */
const EXEC = { signal: new AbortController().signal } as unknown as ToolRunContext
const TRUSTED = [{ name: 'alpha', key: keys.publicKey }]

/** One started plugin with one agent and the one `res` tool it resolves. */
async function serve(): Promise<{ host: PluginHost; tool: ToolDefinition; agent: FakeAgent }> {
  const host = await startPlugin({ trusted: TRUSTED })
  hosts.push(host)
  const agent = host.createAgent('agent-1')
  const tool = host.tool(agent.id, 'res')
  if (tool === undefined) throw new Error('the agent scope has no res tool')
  return { host, tool, agent }
}

/** One workspace descriptor as the node would report it. */
function workspace(name: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    name,
    path: `/home/zero/${name}`,
    status: 'stopped',
    lsp: [{ server: 'rust-analyzer', status: 'stopped' }],
    mcp: [{ server: 'docs', status: 'stopped' }],
    ...overrides,
  }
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

/**
 * Connect one node and send whatever `reply` returns for each request.
 * @returns the node, for assertions on the frames it received.
 */
function serveNode(
  host: PluginHost,
  reply: (request: Request) => WeavedToSigil | undefined,
): FakeNode {
  const holder: { node?: FakeNode } = {}
  const node = connectFakeNode({
    url: host.url,
    keys,
    answer: (request) => {
      const frame = reply(request)
      if (frame !== undefined) holder.node?.send(frame)
    },
  })
  holder.node = node
  nodes.push(node)
  return node
}

afterEach(async () => {
  await Promise.all(hosts.splice(0).map(async (host) => host.close()))
  for (const node of nodes.splice(0)) node.close()
})

describe('workspace actions over the wire', () => {
  it('routes each of the five actions to exactly one workspace request', async () => {
    const { host, tool } = await serve()
    const node = serveNode(host, (request) =>
      request.method === 'workspace.list'
        ? ok(request, { workspaces: [workspace('proj')] })
        : ok(request, workspace('proj')),
    )
    await node.welcome

    await tool.execute({ action: 'open', path: 'res://fs/alpha/abs/home/zero/proj' }, EXEC)
    await tool.execute({ action: 'list', path: 'res://ws/alpha' }, EXEC)
    await tool.execute({ action: 'status', path: 'res://ws/alpha/proj/status' }, EXEC)
    await tool.execute({ action: 'reload', path: 'res://ws/alpha/proj' }, EXEC)
    await tool.execute({ action: 'close', path: 'res://ws/alpha/proj' }, EXEC)

    expect(node.requests.map((request) => request.method)).toEqual([
      'workspace.open',
      'workspace.list',
      'workspace.status',
      'workspace.reload',
      'workspace.close',
    ])
    // The root is the target-native absolute path, and the four named actions
    // name exactly one workspace: nothing travels that the node did not ask for.
    expect(node.requests.map((request) => request.params)).toEqual([
      { path: '/home/zero/proj' },
      {},
      { name: 'proj' },
      { name: 'proj' },
      { name: 'proj' },
    ])
    expect(node.requests.map((request) => request.deadline_ms)).toEqual([
      60_000, 10_000, 10_000, 10_000, 10_000,
    ])
    // `open` and `reload` walk a filesystem path, so they carry the caller's
    // grant; the three name-addressed actions do not, because the node
    // authorizes those itself.
    expect(node.requests.map((request) => request.grant_roots)).toEqual([
      ['/'],
      undefined,
      undefined,
      ['/'],
      undefined,
    ])
  })

  it('refuses an ungranted open before the node registers anything', async () => {
    const host = await startPlugin({ trusted: TRUSTED, grants: {} })
    hosts.push(host)
    const agent = host.createAgent('agent-1')
    const tool = host.tool(agent.id, 'res')
    if (tool === undefined) throw new Error('the agent scope has no res tool')
    const node = serveNode(host, (request) => ok(request, workspace('proj')))
    await node.welcome

    await expect(
      tool.execute({ action: 'open', path: 'res://fs/alpha/abs/home/zero/proj' }, EXEC),
    ).rejects.toMatchObject({
      code: 'grant_denied',
      data: { node: 'alpha', reason: 'no_grant' },
    })
    expect(node.requests).toEqual([])
  })

  it('reports what open registered, with a copyable address and an explicit start hint', async () => {
    const { host, tool } = await serve()
    const node = serveNode(host, (request) => ok(request, workspace('proj')))
    await node.welcome

    const value = (await tool.execute(
      { action: 'open', path: 'res://fs/alpha/abs/home/zero/proj' },
      EXEC,
    )) as {
      action: string
      path: string
      workspace: Record<string, unknown>
      start_hint: string
    }

    expect(value.action).toBe('open')
    expect(value.path).toBe('res://fs/alpha/abs/home/zero/proj')
    expect(value.workspace).toEqual({
      uri: 'res://ws/alpha/proj',
      name: 'proj',
      path: '/home/zero/proj',
      status: 'stopped',
      lsp: [{ server: 'rust-analyzer', status: 'stopped' }],
      mcp: [{ server: 'docs', status: 'stopped' }],
    })
    // Opening starts nothing, and the result says so rather than leaving the
    // model to guess from a `stopped` status.
    expect(value.start_hint).toContain('no LSP or MCP process is started')
    expect(value.start_hint).toContain('reload')
  })

  it('passes an explicit name, and omits the field when the node derives one', async () => {
    const { host, tool } = await serve()
    const node = serveNode(host, (request) => ok(request, workspace('chosen')))
    await node.welcome

    await tool.execute(
      { action: 'open', path: 'res://fs/alpha/abs/home/zero/proj', name: 'chosen' },
      EXEC,
    )
    expect(node.requests[0]?.params).toEqual({ path: '/home/zero/proj', name: 'chosen' })

    await tool.execute({ action: 'open', path: 'res://fs/alpha/abs/home/zero/proj' }, EXEC)
    const params = node.requests[1]?.params as Record<string, unknown>
    expect('name' in params).toBe(false)
  })

  it('passes direnv and timeout on open, and refuses an out-of-range timeout', async () => {
    const { host, tool } = await serve()
    const node = serveNode(host, (request) => ok(request, workspace('proj')))
    await node.welcome

    await tool.execute(
      {
        action: 'open',
        path: 'res://fs/alpha/abs/home/zero/proj',
        direnv: false,
        timeout_ms: 5_000,
      },
      EXEC,
    )
    expect(node.requests[0]?.params).toEqual({
      path: '/home/zero/proj',
      direnv: false,
      timeout_ms: 5_000,
    })
    await expect(
      tool.execute(
        {
          action: 'open',
          path: 'res://fs/alpha/abs/home/zero/proj',
          timeout_ms: 400_000,
        },
        EXEC,
      ),
    ).rejects.toMatchObject({ code: 'bad_frame' })
    expect(node.requests).toHaveLength(1)
  })

  it('refuses an open path that is not the absolute root, and a name it could not address', async () => {
    const { host, tool } = await serve()
    const node = serveNode(host, (request) => ok(request, workspace('proj')))
    await node.welcome

    // A workspace-relative path presupposes the workspace it would create.
    await expect(
      tool.execute({ action: 'open', path: 'res://fs/alpha/ws/proj/src' }, EXEC),
    ).rejects.toMatchObject({ code: 'path_invalid' })
    // A local path is not a remote resource at all.
    await expect(
      tool.execute({ action: 'open', path: '/home/zero/proj' }, EXEC),
    ).rejects.toMatchObject({ code: 'path_invalid' })
    // A name that cannot parse back out of res://ws is not usable.
    await expect(
      tool.execute(
        { action: 'open', path: 'res://fs/alpha/abs/home/zero/proj', name: 'Proj 1' },
        EXEC,
      ),
    ).rejects.toMatchObject({ code: 'bad_frame' })
    expect(node.requests).toHaveLength(0)
  })
})

describe('workspace listing', () => {
  it('asks the node every time, so an empty collection and a later one both show', async () => {
    const { host, tool } = await serve()
    let workspaces: unknown[] = []
    const node = serveNode(host, (request) => ok(request, { workspaces }))
    await node.welcome

    const empty = (await tool.execute({ action: 'list', path: 'res://ws/alpha' }, EXEC)) as {
      total: number
      workspaces: unknown[]
    }
    // A node with nothing open is a normal node, not a failure.
    expect(empty).toMatchObject({
      action: 'list',
      path: 'res://ws/alpha',
      total: 0,
      workspaces: [],
    })

    workspaces = [workspace('proj'), workspace('scratch', { path: '/tmp/scratch' })]
    const all = (await tool.execute({ action: 'list', path: 'res://ws/alpha' }, EXEC)) as {
      total: number
      workspaces: Array<{ uri: string }>
    }
    expect(all.total).toBe(2)
    expect(all.workspaces.map((entry) => entry.uri)).toEqual([
      'res://ws/alpha/proj',
      'res://ws/alpha/scratch',
    ])
    // Two calls, two requests: nothing is remembered between them.
    expect(node.requests).toHaveLength(2)
  })

  it('filters one workspace out of the collection and reports a missing name as ws_unknown', async () => {
    const { host, tool } = await serve()
    const node = serveNode(host, (request) =>
      ok(request, { workspaces: [workspace('proj'), workspace('scratch')] }),
    )
    await node.welcome

    const meta = (await tool.execute(
      { action: 'list', path: 'res://ws/alpha/scratch/meta' },
      EXEC,
    )) as {
      total: number
      workspaces: Array<{ uri: string; path: string }>
    }
    expect(meta.total).toBe(1)
    expect(meta.workspaces[0]).toMatchObject({
      uri: 'res://ws/alpha/scratch',
      path: '/home/zero/scratch',
    })

    await expect(
      tool.execute({ action: 'list', path: 'res://ws/alpha/ghost/meta' }, EXEC),
    ).rejects.toMatchObject({ code: 'ws_unknown' })
  })

  it('rejects a path the resources do not define, without asking the node', async () => {
    const { host, tool } = await serve()
    const node = serveNode(host, (request) => ok(request, { workspaces: [] }))
    await node.welcome

    for (const [action, path] of [
      ['list', 'res://ws'],
      ['list', 'res://ws/alpha/proj'],
      ['list', 'res://ws/alpha/*'],
      ['status', 'res://ws/alpha/proj'],
      ['status', 'res://ws/alpha'],
      ['close', 'res://ws/alpha/proj/status'],
      ['close', 'res://ws/alpha'],
      ['reload', 'res://ws/alpha/proj/meta'],
    ] as const) {
      await expect(tool.execute({ action, path }, EXEC), `${action} ${path}`).rejects.toMatchObject(
        {
          code: 'path_invalid',
        },
      )
    }
    expect(node.requests).toHaveLength(0)
  })
})

describe('workspace failures and side effects', () => {
  it('reports a closed workspace as ws_unknown, in the node’s own code', async () => {
    const { host, tool } = await serve()
    let closed = false
    const node = serveNode(host, (request) => {
      if (request.method === 'workspace.close') {
        closed = true
        return ok(request, workspace('proj'))
      }
      if (closed) return err(request, 'ws_unknown', `no workspace named proj`)
      return ok(request, workspace('proj'))
    })
    await node.welcome

    await tool.execute({ action: 'close', path: 'res://ws/alpha/proj' }, EXEC)
    // The node is the authority on what still exists; this side has no cache to
    // answer from, so the code it sends back is the code the model sees.
    await expect(
      tool.execute({ action: 'status', path: 'res://ws/alpha/proj/status' }, EXEC),
    ).rejects.toMatchObject({ code: 'ws_unknown' })
    await expect(
      tool.execute({ action: 'reload', path: 'res://ws/alpha/proj' }, EXEC),
    ).rejects.toMatchObject({ code: 'ws_unknown' })
  })

  it('keeps the node’s conflict suggestions in the structured tool error', async () => {
    const { host, tool } = await serve()
    const data = {
      existing: { name: 'proj', path: '/home/zero/proj' },
      suggestions: { parent_basename: 'zero_proj', basename_hash: 'proj-0123456789abcdef' },
    }
    const node = serveNode(host, (request) =>
      err(request, 'ws_path_taken', 'the canonical root is already registered', data),
    )
    await node.welcome

    // The global boundary: the node's coded failure reaches dsh as a
    // `HarnessError` with the same code and `data`, and the SDK error as cause.
    const exec = { ...EXEC, token: Symbol('call') } as ToolRunContext
    const failure = await tool
      .execute({ action: 'open', path: 'res://fs/alpha/abs/home/zero/proj' }, exec)
      .catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(HarnessError)
    if (!(failure instanceof HarnessError)) throw new Error('expected a HarnessError')
    expect(failure).toMatchObject({ name: 'SigilError', code: 'ws_path_taken', data })
    expect(failure.cause).toBeInstanceOf(SigilError)

    const content = tool.finalizeContent?.(exec, {
      isError: true,
      error: {
        message: failure.message,
        info: { name: 'SigilError', code: 'ws_path_taken' },
      },
      content: [{ type: 'text', text: `Error: ${failure.message}` }],
    })
    const detail = content?.at(-1)
    expect(detail).toMatchObject({ type: 'text' })
    if (detail?.type === 'text') {
      expect(detail.text).toContain('ws_path_taken')
      expect(detail.text).toContain('"parent_basename": "zero_proj"')
      expect(detail.text).toContain('"basename_hash": "proj-0123456789abcdef"')
    }
  })

  it('drops pending details when the result lifecycle cleans up first', async () => {
    const { host, tool } = await serve()
    const node = serveNode(host, (request) =>
      err(request, 'ws_unknown', 'no workspace named proj', { name: 'proj' }),
    )
    await node.welcome

    const exec = { ...EXEC, token: Symbol('call') } as ToolRunContext
    const failure = await tool
      .execute({ action: 'status', path: 'res://ws/alpha/proj/status' }, exec)
      .catch((error: unknown) => error)
    if (!(failure instanceof HarnessError)) throw new Error('expected a HarnessError')
    const result = {
      isError: true as const,
      error: {
        message: failure.message,
        info: { name: 'SigilError', code: 'ws_unknown' },
      },
      content: [{ type: 'text' as const, text: `Error: ${failure.message}` }],
    }

    host.events.emit('tools/result', exec, result)

    expect(tool.finalizeContent?.(exec, result)).toBeUndefined()
  })

  it('fails as node_unknown and node_offline instead of answering locally', async () => {
    const { host, tool } = await serve()
    const node = serveNode(host, (request) => ok(request, { workspaces: [] }))
    await node.welcome

    await expect(
      tool.execute({ action: 'list', path: 'res://ws/ghost' }, EXEC),
    ).rejects.toMatchObject({ code: 'node_unknown' })

    node.close()
    await vi.waitFor(async () => {
      await expect(
        tool.execute({ action: 'list', path: 'res://ws/alpha' }, EXEC),
      ).rejects.toMatchObject({ code: 'node_offline' })
    })
  })

  it('reports a descriptor the node could not have produced as upstream_error', async () => {
    const { host, tool } = await serve()
    const node = serveNode(host, (request) => ok(request, workspace('', { path: '' })))
    await node.welcome

    await expect(
      tool.execute({ action: 'open', path: 'res://fs/alpha/abs/home/zero/proj' }, EXEC),
    ).rejects.toMatchObject({ code: 'upstream_error' })
    await expect(
      tool.execute({ action: 'list', path: 'res://ws/alpha' }, EXEC),
    ).rejects.toMatchObject({ code: 'upstream_error' })
  })

  it('appends no notification to any agent while workspaces change', async () => {
    const { host, tool, agent } = await serve()
    const node = serveNode(host, (request) =>
      request.method === 'workspace.list'
        ? ok(request, { workspaces: [workspace('proj')] })
        : ok(request, workspace('proj')),
    )
    await node.welcome

    await tool.execute({ action: 'open', path: 'res://fs/alpha/abs/home/zero/proj' }, EXEC)
    await tool.execute({ action: 'list', path: 'res://ws/alpha' }, EXEC)
    await tool.execute({ action: 'status', path: 'res://ws/alpha/proj/status' }, EXEC)
    await tool.execute({ action: 'reload', path: 'res://ws/alpha/proj' }, EXEC)
    await tool.execute({ action: 'close', path: 'res://ws/alpha/proj' }, EXEC)
    expect(node.requests).toHaveLength(5)

    // The caller reads what the call returned; the plugin never pushes state
    // into a conversation behind its back.
    expect(agent.injected).toEqual([])
  })
})
