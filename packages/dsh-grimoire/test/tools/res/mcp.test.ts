/**
 * MCP resources as the model meets them: lifecycle, catalog, detail and call.
 *
 * The node here is the harness's protocol peer, so every assertion is about
 * what actually crossed the wire. `mcp.*` selects one workspace by name and
 * optionally a server list; nothing starts a server implicitly, the catalog is
 * a compact projection, exact detail is the native Tool object, and `call`
 * returns the server's own CallToolResult — including `isError`, which is a
 * successful RPC result.
 */
import { afterEach, describe, expect, it } from 'vitest'
import type { ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import type { ErrorCode, Request, WeavedToSigil } from 'sigil'
import { connectFakeNode, keypair, type FakeNode } from 'sigil/testing'
import { startPlugin, type PluginHost, type PluginHostOptions } from '../../support/plugin.js'

const keys = keypair()
const alphaKeys = keypair()
const betaKeys = keypair()
const hosts: PluginHost[] = []
const nodes: FakeNode[] = []

/** Every call in these tests is uncancelled unless a test says otherwise. */
const EXEC = { signal: new AbortController().signal } as unknown as ToolRunContext
const TRUSTED = [{ name: 'alpha', key: keys.publicKey }]

/** One native tool as an MCP server reports it. */
const FULL_TOOL = {
  name: 'read file',
  description: 'Read one workspace file.',
  inputSchema: {
    type: 'object',
    properties: { path: { type: 'string' } },
    required: ['path'],
  },
  outputSchema: { type: 'object' },
  annotations: { readOnlyHint: true },
}

/** Start one plugin and return the one `res` tool agent-1 resolves. */
async function serve(
  trusted = TRUSTED,
  grants?: PluginHostOptions['grants'],
): Promise<{ host: PluginHost; tool: ToolDefinition; agent: string }> {
  const host = await startPlugin({ trusted, grants })
  hosts.push(host)
  const agent = host.createAgent('agent-1')
  const tool = host.tool(agent.id, 'res')
  if (tool === undefined) throw new Error('the agent scope has no res tool')
  return { host, tool, agent: agent.id }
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

/** Connect one node and send whatever `reply` returns for each request. */
function serveNode(
  host: PluginHost,
  reply: (request: Request) => WeavedToSigil | undefined,
  options: {
    readonly name?: string
    readonly nodeId?: string
    readonly keys?: typeof keys
  } = {},
): FakeNode {
  const holder: { node?: FakeNode } = {}
  const node = connectFakeNode({
    url: host.url,
    keys: options.keys ?? keys,
    ...(options.name === undefined ? {} : { name: options.name }),
    ...(options.nodeId === undefined ? {} : { nodeId: options.nodeId }),
    answer: (request) => {
      const frame = reply(request)
      if (frame !== undefined) holder.node?.send(frame)
    },
  })
  holder.node = node
  nodes.push(node)
  return node
}

/** Render one value the way the model would see it. */
function render(tool: ToolDefinition, args: unknown, value: unknown): JsonValue {
  const blocks = tool.output.render(args, value as never)
  const [first] = blocks
  if (first === undefined || first.type !== 'text') throw new Error('expected one text block')
  return JSON.parse(first.text) as JsonValue
}

/** The raw text block, for projections that are deliberately not JSON. */
function renderText(tool: ToolDefinition, args: unknown, value: unknown): string {
  const blocks = tool.output.render(args, value as never)
  const [first] = blocks
  if (first === undefined || first.type !== 'text') throw new Error('expected one text block')
  return first.text
}

/** One call with an Agent identity, so result snapshots can be scoped. */
function execFor(agent: string): ToolRunContext {
  return {
    signal: new AbortController().signal,
    agent: { id: agent },
  } as unknown as ToolRunContext
}

afterEach(async () => {
  await Promise.all(hosts.splice(0).map(async (host) => host.close()))
  for (const node of nodes.splice(0)) node.close()
})

describe('MCP lifecycle over the wire', () => {
  it('sends start, stop and restart to one workspace, with an exact server selection', async () => {
    const { host, tool } = await serve()
    const node = serveNode(host, (request) =>
      ok(request, {
        workspace: 'proj',
        servers: [{ server: 'git', status: 'running' }],
      }),
    )
    await node.welcome

    await tool.execute({ action: 'mcp.start', ws: 'res://ws/alpha/proj', servers: ['git'] }, EXEC)
    await tool.execute({ action: 'mcp.stop', ws: 'res://ws/alpha/proj', servers: [] }, EXEC)
    const restarted = (await tool.execute(
      { action: 'mcp.restart', ws: 'res://ws/alpha/proj' },
      EXEC,
    )) as JsonValue

    expect(node.requests.map((request) => request.method)).toEqual([
      'mcp.start',
      'mcp.stop',
      'mcp.restart',
    ])
    // The node identifies the workspace by name; the address never travels.
    expect(node.requests.map((request) => request.params)).toEqual([
      { workspace: 'proj', servers: ['git'] },
      { workspace: 'proj', servers: [] },
      { workspace: 'proj' },
    ])
    const restartParams = node.requests[2]?.params
    expect(
      typeof restartParams === 'object' && restartParams !== null && 'servers' in restartParams,
    ).toBe(false)
    expect(node.requests.map((request) => request.deadline_ms)).toEqual([60_000, 60_000, 60_000])
    expect(restarted).toEqual({
      action: 'mcp.restart',
      ws: 'res://ws/alpha/proj',
      servers: [{ server: 'git', status: 'running' }],
    })
  })

  it('keeps a per-server failure alongside the servers that did start', async () => {
    const { host, tool } = await serve()
    const failure = { code: 'mcp_unavailable', message: 'spawn failed' }
    const node = serveNode(host, (request) =>
      ok(request, {
        workspace: 'proj',
        servers: [
          { server: 'git', status: 'running' },
          { server: 'docs', status: 'failed', error: failure },
        ],
      }),
    )
    await node.welcome

    const value = (await tool.execute(
      { action: 'mcp.start', ws: 'res://ws/alpha/proj', servers: ['git', 'docs'] },
      EXEC,
    )) as JsonValue
    // Partial success is the answer: one server's error does not turn the whole
    // lifecycle call into a failure or hide the server that is running.
    expect(value).toEqual({
      action: 'mcp.start',
      ws: 'res://ws/alpha/proj',
      servers: [
        { server: 'git', status: 'running' },
        { server: 'docs', status: 'failed', error: failure },
      ],
    })
  })
})

describe('MCP catalog and exact detail', () => {
  it('projects each tool to address, name and description only', async () => {
    const { host, tool } = await serve()
    const node = serveNode(host, (request) =>
      ok(request, {
        workspace: 'proj',
        servers: [
          {
            server: 'docs',
            tools: [
              FULL_TOOL,
              { name: 'no-desc', inputSchema: { type: 'object' } },
              { name: '.', inputSchema: { type: 'object' } },
              { name: '..', inputSchema: { type: 'object' } },
            ],
          },
        ],
      }),
    )
    await node.welcome

    const args = { action: 'mcp.list', ws: 'res://ws/alpha/proj', servers: ['docs'] }
    const value = (await tool.execute(args, EXEC)) as JsonValue

    expect(node.requests[0]?.method).toBe('mcp.list')
    expect(node.requests[0]?.params).toEqual({ workspace: 'proj', servers: ['docs'] })
    expect(node.requests[0]?.deadline_ms).toBe(30_000)
    expect(value).toEqual({
      action: 'mcp.list',
      ws: 'res://ws/alpha/proj',
      servers: [
        {
          server: 'docs',
          tools: [
            {
              address: 'res://mcp/alpha/proj/docs/read%20file',
              name: 'read file',
              description: 'Read one workspace file.',
            },
            { address: 'res://mcp/alpha/proj/docs/no-desc', name: 'no-desc' },
            { address: 'res://mcp/alpha/proj/docs/.', name: '.' },
            { address: 'res://mcp/alpha/proj/docs/..', name: '..' },
          ],
        },
      ],
    })
    // The schema-bearing native object never leaks into the catalog projection.
    let first: object | undefined
    if (
      typeof value === 'object' &&
      value !== null &&
      !Array.isArray(value) &&
      'servers' in value &&
      Array.isArray(value.servers)
    ) {
      const catalog = value.servers[0]
      if (
        typeof catalog === 'object' &&
        catalog !== null &&
        'tools' in catalog &&
        Array.isArray(catalog.tools)
      ) {
        const entry = catalog.tools[0]
        if (typeof entry === 'object' && entry !== null && !Array.isArray(entry)) first = entry
      }
    }
    expect(first === undefined ? [] : Object.keys(first).sort()).toEqual([
      'address',
      'description',
      'name',
    ])
    // The model content is the same JSON value, not a pre-stringified or
    // schema-converted rendering.
    expect(render(tool, args, value)).toEqual(value)
  })

  it('forwards an omitted and an explicitly empty server selection differently', async () => {
    const { host, tool } = await serve()
    const node = serveNode(host, (request) => ok(request, { workspace: 'proj', servers: [] }))
    await node.welcome

    const all = (await tool.execute({ action: 'mcp.list', ws: 'res://ws/alpha/proj' }, EXEC)) as {
      servers: unknown[]
    }
    const none = (await tool.execute(
      { action: 'mcp.list', ws: 'res://ws/alpha/proj', servers: [] },
      EXEC,
    )) as { servers: unknown[] }

    // An empty catalog is a successful answer, not a reason to ask other servers.
    expect(all.servers).toEqual([])
    expect(none.servers).toEqual([])
    expect(node.requests.map((request) => request.params)).toEqual([
      { workspace: 'proj' },
      { workspace: 'proj', servers: [] },
    ])
  })

  it('returns the full native Tool for one exact address', async () => {
    const { host, tool } = await serve()
    const node = serveNode(host, (request) => ok(request, FULL_TOOL))
    await node.welcome

    const args = { action: 'list', path: 'res://mcp/alpha/proj/docs/read%20file' }
    const value = (await tool.execute(args, EXEC)) as JsonValue

    expect(node.requests).toHaveLength(1)
    expect(node.requests[0]?.method).toBe('mcp.describe')
    expect(node.requests[0]?.params).toEqual({
      workspace: 'proj',
      server: 'docs',
      tool: 'read file',
    })
    expect(node.requests[0]?.deadline_ms).toBe(30_000)
    // The full description — including inputSchema and annotations — is the
    // answer; there is no abbreviated signature here.
    expect(value).toEqual(FULL_TOOL)
    expect(render(tool, args, value)).toEqual(FULL_TOOL)
  })
})

describe('MCP calls', () => {
  it('returns the native CallToolResult, including isError', async () => {
    const { host, tool } = await serve()
    const result = {
      content: [{ type: 'text', text: 'permission denied' }],
      structuredContent: { reason: 'denied' },
      isError: true,
    }
    const node = serveNode(host, (request) => ok(request, result))
    await node.welcome

    const args = {
      action: 'call',
      path: 'res://mcp/alpha/proj/docs/read%20file',
      arguments: { path: '/etc/shadow' },
    }
    const value = (await tool.execute(args, EXEC)) as JsonValue

    expect(node.requests[0]?.method).toBe('mcp.call')
    expect(node.requests[0]?.params).toEqual({
      workspace: 'proj',
      server: 'docs',
      tool: 'read file',
      arguments: { path: '/etc/shadow' },
    })
    expect(node.requests[0]?.deadline_ms).toBe(120_000)
    // A tool-level failure is the server's answer, not a transport error: the
    // native object comes back untouched.
    expect(value).toEqual(result)
    expect(render(tool, args, value)).toEqual(result)
  })

  it('stores an oversized result and shows a preview', async () => {
    const { host, tool, agent } = await serve()
    const lines = Array.from({ length: 301 }, (_, index) => `line ${index + 1} ${'x'.repeat(300)}`)
    const result = { content: [{ type: 'text', text: lines.join('\n') }] }
    const node = serveNode(host, (request) => ok(request, result))
    await node.welcome

    const args = {
      action: 'call',
      path: 'res://mcp/alpha/proj/docs/read%20file',
      arguments: {},
    }
    const value = (await tool.execute(args, execFor(agent))) as JsonValue
    const text = renderText(tool, args, structuredClone(value))
    expect(text).toMatch(/Output truncated: showing the first \d+ bytes of \d+\./u)
    const uri = /res:\/\/result\/[A-Za-z0-9_-]+/u.exec(text)?.[0]
    expect(uri).toBeDefined()

    const read = host.tool(agent, 'read')
    if (read === undefined) throw new Error('the agent scope has no read tool')
    const window = (await read.execute({ file_path: uri }, execFor(agent))) as {
      totalLines: number
    }
    expect(window.totalLines).toBeGreaterThan(0)
  })

  it('leaves a non-snapshot JSON projection valid', async () => {
    const { host, tool, agent } = await serve()
    const result = { content: [{ type: 'text', text: 'x'.repeat(9 * 1024) }] }
    const node = serveNode(host, (request) => ok(request, result))
    await node.welcome

    const args = {
      action: 'call',
      path: 'res://mcp/alpha/proj/docs/read%20file',
      arguments: {},
    }
    const value = (await tool.execute(args, execFor(agent))) as JsonValue
    const text = renderText(tool, args, structuredClone(value))
    expect(text).not.toContain('res://result/')
    expect(() => JSON.parse(text)).not.toThrow()
  })

  it('calls dot-named tools through their exact addresses', async () => {
    const { host, tool } = await serve()
    const node = serveNode(host, (request) =>
      ok(request, { content: [{ type: 'text', text: 'ok' }] }),
    )
    await node.welcome

    for (const path of [
      'res://mcp/alpha/proj/docs/.',
      'res://mcp/alpha/proj/docs/%2E%2E',
    ] as const) {
      const value = await tool.execute({ action: 'call', path }, EXEC)
      expect(value).toEqual({ content: [{ type: 'text', text: 'ok' }] })
    }
    expect(node.requests.map((request) => request.params)).toEqual([
      { workspace: 'proj', server: 'docs', tool: '.', arguments: {} },
      { workspace: 'proj', server: 'docs', tool: '..', arguments: {} },
    ])
  })

  it('defaults arguments to an empty object and rejects anything that is not one', async () => {
    const { host, tool } = await serve()
    const node = serveNode(host, (request) => ok(request, { content: [] }))
    await node.welcome

    const path = 'res://mcp/alpha/proj/docs/read%20file'
    await tool.execute({ action: 'call', path }, EXEC)
    expect(node.requests[0]?.params).toEqual({
      workspace: 'proj',
      server: 'docs',
      tool: 'read file',
      arguments: {},
    })

    // The declared parameter schema rejects a non-object `arguments` before
    // the handler runs; the handler's own guard remains the wire-decode net.
    for (const argumentsValue of [[], null, 'path', 1, true]) {
      await expect(
        tool.execute({ action: 'call', path, arguments: argumentsValue }, EXEC),
        JSON.stringify(argumentsValue),
      ).rejects.toMatchObject({ code: 'INVALID_ARGS' })
    }
    // Rejected calls never reach the node.
    expect(node.requests).toHaveLength(1)
  })
})

describe('MCP failures and routing boundaries', () => {
  it('propagates the node’s mcp_unavailable and path_invalid codes', async () => {
    const { host, tool } = await serve()
    const node = serveNode(host, (request) =>
      request.method === 'mcp.list'
        ? err(request, 'mcp_unavailable', 'server docs is not running; run res mcp.start')
        : err(request, 'path_invalid', 'no tool read file is enumerated for docs'),
    )
    await node.welcome

    await expect(
      tool.execute({ action: 'mcp.list', ws: 'res://ws/alpha/proj' }, EXEC),
    ).rejects.toMatchObject({ code: 'mcp_unavailable' })
    await expect(
      tool.execute({ action: 'list', path: 'res://mcp/alpha/proj/docs/read%20file' }, EXEC),
    ).rejects.toMatchObject({ code: 'path_invalid' })
    await expect(
      tool.execute({ action: 'call', path: 'res://mcp/alpha/proj/docs/read%20file' }, EXEC),
    ).rejects.toMatchObject({ code: 'path_invalid' })
  })

  it('rejects malformed addresses and selectors without asking any node', async () => {
    const { host, tool } = await serve()
    const node = serveNode(host, (request) => ok(request, { workspace: 'proj', servers: [] }))
    await node.welcome

    for (const [action, args, code] of [
      ['mcp.start', {}, 'bad_frame'],
      ['mcp.start', { ws: 'res://ws/al*/proj' }, 'path_invalid'],
      ['mcp.stop', { ws: 'res://ws/alpha/proj/meta' }, 'path_invalid'],
      ['mcp.restart', { ws: 'res://mcp/alpha/proj/docs' }, 'path_invalid'],
      ['mcp.list', { ws: 'res://ws/alpha/proj', servers: 'docs' }, 'INVALID_ARGS'],
      ['mcp.list', { ws: 'res://ws/alpha/proj', servers: ['Git'] }, 'bad_frame'],
      ['mcp.list', { ws: 'res://ws/alpha/proj', servers: [1] }, 'INVALID_ARGS'],
      ['list', { path: 'res://mcp/alpha/proj/docs' }, 'path_invalid'],
      ['list', { path: 'res://mcp/alpha/proj/docs/read%20file/extra' }, 'path_invalid'],
      ['list', { path: 'res://mcp/alpha/proj/docs/%' }, 'path_invalid'],
      ['call', { path: 'res://ws/alpha/proj' }, 'path_invalid'],
    ] as const) {
      await expect(
        tool.execute({ action, ...args }, EXEC),
        `${action} ${JSON.stringify(args)}`,
      ).rejects.toMatchObject({ code })
    }
    expect(node.requests).toHaveLength(0)
  })

  it('routes only to the node and workspace the address names', async () => {
    const host = await startPlugin({
      trusted: [
        { name: 'alpha', key: alphaKeys.publicKey },
        { name: 'beta', key: betaKeys.publicKey },
      ],
    })
    hosts.push(host)
    const agent = host.createAgent('agent-1')
    const tool = host.tool(agent.id, 'res')
    if (tool === undefined) throw new Error('the agent scope has no res tool')
    const alpha = serveNode(host, (request) => ok(request, FULL_TOOL), {
      name: 'alpha',
      nodeId: 'node-a',
      keys: alphaKeys,
    })
    const beta = serveNode(host, (request) => ok(request, { workspace: 'proj', servers: [] }), {
      name: 'beta',
      nodeId: 'node-b',
      keys: betaKeys,
    })
    await Promise.all([alpha.welcome, beta.welcome])

    await tool.execute({ action: 'mcp.list', ws: 'res://ws/beta/proj' }, EXEC)
    expect(alpha.requests).toHaveLength(0)
    expect(beta.requests).toHaveLength(1)
    expect(beta.requests[0]?.params).toEqual({ workspace: 'proj' })

    await tool.execute({ action: 'list', path: 'res://mcp/alpha/proj/docs/read%20file' }, EXEC)
    expect(alpha.requests).toHaveLength(1)
    expect(alpha.requests[0]?.method).toBe('mcp.describe')
    expect(beta.requests).toHaveLength(1)

    // A workspace on a node that never connected cannot be answered by the
    // other node, and it does not fall back to a local read.
    await expect(
      tool.execute({ action: 'mcp.list', ws: 'res://ws/ghost/proj' }, EXEC),
    ).rejects.toMatchObject({ code: 'node_unknown' })
    expect(alpha.requests).toHaveLength(1)
    expect(beta.requests).toHaveLength(1)
  })

  it('refuses mcp actions and call on an ungranted node before any frame', async () => {
    const { host, tool } = await serve(TRUSTED, {})
    const node = serveNode(host, (request) => ok(request, { content: [], servers: [] }))
    await node.welcome

    // Name-addressed actions need no path roots, but they still need the node in
    // the caller's grant; nothing reaches the node when it is not.
    const actions = [
      { action: 'mcp.start', ws: 'res://ws/alpha/proj' },
      { action: 'mcp.stop', ws: 'res://ws/alpha/proj' },
      { action: 'mcp.restart', ws: 'res://ws/alpha/proj' },
      { action: 'mcp.list', ws: 'res://ws/alpha/proj' },
      { action: 'call', path: 'res://mcp/alpha/proj/docs/read%20file' },
    ]
    for (const args of actions) {
      await expect(tool.execute(args, EXEC)).rejects.toMatchObject({
        code: 'grant_denied',
        data: { node: 'alpha', reason: 'no_grant' },
      })
    }
    expect(node.requests).toEqual([])
  })
})
