/**
 * The remote `glob` and `grep` as the model meets them, over a real socket.
 *
 * Every assertion is about what crossed the wire and what came back: which
 * `search.*` method was called, which root/workspace/cap travelled with it,
 * what the node's native paths and line numbers became, and how a short result
 * says so. The failures are the other half: a literal path that is not a
 * `res://fs` resource or that carries a wildcard is refused before the node
 * hears anything, an unknown or offline node is never answered from this
 * machine, a node's own failure keeps its code, `data`, and `cause`, and a
 * malformed answer is an upstream fault instead of a partial result.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { HarnessError } from '@deepseek-ai/dsh-llm'
import type { ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools'
import { isSigilError, type ErrorCode, type Request, type WeavedToSigil } from 'sigil'
import { connectFakeNode, keypair, waitFor, type FakeNode } from 'sigil/testing'
import { startPlugin, type PluginHost } from '../../support/plugin.js'

const keys = keypair()
const hosts: PluginHost[] = []
const nodes: FakeNode[] = []

/** Every call in these tests is uncancelled unless a test says otherwise. */
const EXEC = { signal: new AbortController().signal } as unknown as ToolRunContext
const TRUSTED = [{ name: 'alpha', key: keys.publicKey }]

/** One started plugin with one created agent and both remote search tools. */
async function serve(): Promise<{
  host: PluginHost
  glob: ToolDefinition
  grep: ToolDefinition
  agent: string
}> {
  const host = await startPlugin({ trusted: TRUSTED })
  hosts.push(host)
  const agent = host.createAgent('agent-1')
  const glob = host.tool(agent.id, 'glob')
  const grep = host.tool(agent.id, 'grep')
  if (glob === undefined || grep === undefined) {
    throw new Error('the agent scope has no remote glob/grep')
  }
  return { host, glob, grep, agent: agent.id }
}

/**
 * Connect one node and answer each request with what `reply` returns.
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

/** Answer one request with a successful result. */
function ok(request: Request, result: unknown): WeavedToSigil {
  return { type: 'response', id: request.id, ok: true, result }
}

/** Answer one request with a wire error, optionally carrying structured data. */
function err(request: Request, code: ErrorCode, message: string, data?: unknown): WeavedToSigil {
  return {
    type: 'response',
    id: request.id,
    ok: false,
    error: { code, message, ...(data === undefined ? {} : { data }) },
  }
}

/** Render one value the way the model would see it. */
function render(tool: ToolDefinition, args: unknown, value: unknown): string {
  const blocks = tool.output.render(args, value as never)
  const [first] = blocks
  if (first === undefined || first.type !== 'text') throw new Error('expected one text block')
  return first.text
}

afterEach(async () => {
  await Promise.all(hosts.splice(0).map(async (host) => host.close()))
  for (const node of nodes.splice(0)) node.close()
})

describe('remote glob', () => {
  it('sends one search.glob for the selected node and renders native paths', async () => {
    const { host, glob, agent } = await serve()
    const node = serveNode(host, (request) =>
      ok(request, {
        path: '/home/zero/repo/src',
        matches: [
          { path: '/home/zero/repo/src/a.ts', kind: 'file' },
          { path: '/home/zero/repo/src/b.ts', kind: 'file' },
        ],
        truncated: false,
      }),
    )
    await node.welcome

    const args = { path: 'res://fs/alpha/abs/home/zero/repo/src', pattern: '*.ts' }
    const value = await glob.execute(args, EXEC)

    expect(node.requests).toHaveLength(1)
    const [request] = node.requests
    expect(request.method).toBe('search.glob')
    expect(request.params).toEqual({
      path: '/home/zero/repo/src',
      pattern: '*.ts',
      max_results: 50,
    })
    expect(request.deadline_ms).toBe(30_000)
    // The node canonicalizes the walked root; the frame states the Agent's roots.
    expect(request.grant_roots).toEqual(['/'])
    expect(value).toEqual({
      root: '/home/zero/repo/src',
      paths: ['/home/zero/repo/src/a.ts', '/home/zero/repo/src/b.ts'],
      truncated: false,
      resource: 'res://fs/alpha/abs/home/zero/repo/src',
    })
    expect(render(glob, args, value)).toBe(
      ['/home/zero/repo/src/a.ts', '/home/zero/repo/src/b.ts'].join('\n'),
    )
    expect(host.registry.own(agent)).toContain('glob')
  })

  it('refuses an ungranted Agent before any search frame', async () => {
    const host = await startPlugin({ trusted: TRUSTED, grants: {} })
    hosts.push(host)
    const agent = host.createAgent('agent-1')
    const glob = host.tool(agent.id, 'glob')
    if (glob === undefined) throw new Error('the agent scope has no remote glob')
    const node = serveNode(host, (request) =>
      ok(request, { path: '/home/zero/repo', matches: [], truncated: false }),
    )
    await node.welcome

    await expect(
      glob.execute({ path: 'res://fs/alpha/abs/home/zero/repo', pattern: '*' }, EXEC),
    ).rejects.toMatchObject({
      code: 'grant_denied',
      data: { node: 'alpha', reason: 'no_grant' },
    })
    // Local authorization, so the node never sees the call.
    expect(node.requests).toEqual([])
  })

  it('roots a workspace search at its relative root and names the association', async () => {
    const { host, glob } = await serve()
    const node = serveNode(host, (request) =>
      ok(request, {
        path: '/home/zero/proj',
        matches: [{ path: '/home/zero/proj/a.ts', kind: 'file' }],
        truncated: false,
        workspace: 'proj',
      }),
    )
    await node.welcome

    const args = { path: 'res://fs/alpha/ws/proj', pattern: '**/*.ts' }
    const value = (await glob.execute(args, EXEC)) as {
      root: string
      paths: string[]
      workspace?: string
      resource: string
    }

    // A bare workspace address is its root, sent as the relative path `.`.
    expect(node.requests[0]?.params).toEqual({
      path: '.',
      pattern: '**/*.ts',
      workspace: 'proj',
      max_results: 50,
    })
    expect(value.workspace).toBe('proj')
    expect(value.resource).toBe('res://fs/alpha/ws/proj')
    const text = render(glob, args, value)
    expect(text).toBe(['/home/zero/proj/a.ts', '', 'workspace: res://ws/alpha/proj'].join('\n'))
    // Paths stay the node's own; only the association is a res address.
    expect(text).not.toContain('res://fs')
  })

  it('refuses a non-res or empty path before the node hears about it', async () => {
    const { host, glob } = await serve()
    const node = serveNode(host, (request) => ok(request, {}))
    await node.welcome

    // A local path is not a target: there is no session-workspace default to
    // fall back to, so the call fails instead of searching this machine.
    await expect(
      glob.execute({ path: '/home/zero/repo', pattern: '*' }, EXEC),
    ).rejects.toMatchObject({ code: 'path_invalid' })
    await expect(
      glob.execute({ path: 'res://fs/alpha', pattern: '*' }, EXEC),
    ).rejects.toMatchObject({ code: 'path_invalid' })
    await expect(glob.execute({ path: '   ', pattern: '*' }, EXEC)).rejects.toMatchObject({
      code: 'path_invalid',
    })
    expect(node.requests).toHaveLength(0)
  })

  it('refuses a wildcard path before the node hears about it', async () => {
    const { host, glob } = await serve()
    const node = serveNode(host, (request) => ok(request, {}))
    await node.welcome

    await expect(
      glob.execute({ path: 'res://fs/*/abs/home/zero', pattern: '*' }, EXEC),
    ).rejects.toMatchObject({
      code: 'scope_invalid',
      message: expect.stringContaining('res search'),
    })
    await expect(
      glob.execute({ path: 'res://fs/alpha/abs/home/zero/wo?k', pattern: '*' }, EXEC),
    ).rejects.toMatchObject({ code: 'scope_invalid' })
    expect(node.requests).toHaveLength(0)
  })

  it('rejects a cap outside the frozen bound instead of clamping it', async () => {
    const { host, glob } = await serve()
    const node = serveNode(host, (request) => ok(request, {}))
    await node.welcome

    for (const limit of [0, 1001, 1.5, -1]) {
      await expect(
        glob.execute({ path: 'res://fs/alpha/abs/home/zero', pattern: '*', limit }, EXEC),
      ).rejects.toMatchObject({ code: 'bad_frame' })
    }
    expect(node.requests).toHaveLength(0)
  })

  it('forwards a custom cap and says where the node stopped', async () => {
    const { host, glob } = await serve()
    const node = serveNode(host, (request) =>
      ok(request, {
        path: '/home/zero/repo',
        matches: [
          { path: '/home/zero/repo/a', kind: 'file' },
          { path: '/home/zero/repo/b', kind: 'file' },
        ],
        truncated: true,
      }),
    )
    await node.welcome

    const args = { path: 'res://fs/alpha/abs/home/zero/repo', pattern: '*', limit: 2 }
    const value = await glob.execute(args, EXEC)

    expect(node.requests[0]?.params).toMatchObject({ max_results: 2 })
    expect(render(glob, args, value)).toContain(
      '(Truncated at 2 paths; more matched. Narrow path or pattern to see more.)',
    )
  })

  it('renders an empty result as no files, not as a local search', async () => {
    const { host, glob } = await serve()
    const node = serveNode(host, (request) =>
      ok(request, { path: '/home/zero/empty', matches: [], truncated: false }),
    )
    await node.welcome

    const args = { path: 'res://fs/alpha/abs/home/zero/empty', pattern: '*.rs' }
    const value = await glob.execute(args, EXEC)

    expect(value).toMatchObject({ paths: [], truncated: false })
    expect(render(glob, args, value)).toBe('No files found')
  })

  it('reports an unknown node instead of searching anything', async () => {
    const { glob } = await serve()
    await expect(
      glob.execute({ path: 'res://fs/ghost/abs/home/zero', pattern: '*' }, EXEC),
    ).rejects.toMatchObject({ code: 'node_unknown' })
  })

  it('reports a node that went offline', async () => {
    const { host, glob } = await serve()
    const node = serveNode(host, (request) => ok(request, {}))
    await node.welcome
    node.close()
    await waitFor(() => host.logs.some((line) => line.message.includes('is offline')))

    await expect(
      glob.execute({ path: 'res://fs/alpha/abs/home/zero', pattern: '*' }, EXEC),
    ).rejects.toMatchObject({ code: 'node_offline' })
  })

  it('keeps the node error code, data, and cause', async () => {
    const { host, glob } = await serve()
    const node = serveNode(host, (request) =>
      err(request, 'ws_unknown', 'no workspace named proj', { name: 'proj' }),
    )
    await node.welcome

    const exec = { ...EXEC, token: Symbol('call') } as ToolRunContext
    const failure = await glob
      .execute({ path: 'res://fs/alpha/ws/proj', pattern: '*' }, exec)
      .catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(HarnessError)
    if (!(failure instanceof HarnessError)) throw new Error('expected a HarnessError')
    expect(failure.code).toBe('ws_unknown')
    expect(failure).toMatchObject({ data: { name: 'proj' } })
    expect(isSigilError(failure.cause)).toBe(true)
    if (!isSigilError(failure.cause)) throw new Error('expected the SigilError cause')
    expect(failure.cause.data).toEqual({ name: 'proj' })

    const content = glob.finalizeContent?.(exec, {
      isError: true,
      error: {
        message: failure.message,
        info: { name: 'SigilError', code: 'ws_unknown' },
      },
      content: [{ type: 'text', text: `Error: ${failure.message}` }],
    })
    expect(content?.at(-1)).toEqual({
      type: 'text',
      text: 'Sigil error details (ws_unknown):\n{\n  "name": "proj"\n}',
    })
  })

  it('rejects a malformed answer as an upstream fault', async () => {
    const { host, glob } = await serve()
    const answers: unknown[] = [
      // No `truncated`: the frozen result always carries it.
      { path: '/x', matches: [] },
      // A match without a kind is not a glob result.
      { path: '/x', matches: [{ path: '/x/a' }], truncated: false },
      // A workspace field that is empty is not an association.
      { path: '/x', matches: [], truncated: false, workspace: '' },
      // Nor is a name that cannot appear in res://ws.
      { path: '/x', matches: [], truncated: false, workspace: '../x' },
      'not an object',
    ]
    let next = 0
    const node = serveNode(host, (request) => ok(request, answers[next++]))
    await node.welcome

    for (let index = 0; index < answers.length; index += 1) {
      await expect(
        glob.execute({ path: 'res://fs/alpha/abs/x', pattern: '*' }, EXEC),
      ).rejects.toMatchObject({
        code: 'upstream_error',
        data: { reason: 'invalid_result' },
        message: expect.stringContaining('search.glob'),
      })
    }
  })
})

describe('remote grep', () => {
  it('forwards the root, filters, case switch, and cap, then renders grouped lines', async () => {
    const { host, grep, agent } = await serve()
    const node = serveNode(host, (request) =>
      ok(request, {
        path: '/home/zero/proj/src',
        matches: [
          { path: '/home/zero/proj/src/a.ts', line: 8, text: '// TODO: tighten this' },
          { path: '/home/zero/proj/src/b.ts', line: 2, text: '// TODO: and this' },
        ],
        truncated: false,
        workspace: 'proj',
      }),
    )
    await node.welcome

    const args = {
      path: 'res://fs/alpha/ws/proj/src',
      pattern: 'TODO',
      include: '**/*.ts',
      ignore_case: true,
      limit: 10,
    }
    const value = (await grep.execute(args, EXEC)) as {
      matches: { path: string; lineNumber: number; line: string }[]
      resource: string
    }

    expect(node.requests[0]?.method).toBe('search.grep')
    expect(node.requests[0]?.params).toEqual({
      path: 'src',
      pattern: 'TODO',
      include: '**/*.ts',
      workspace: 'proj',
      max_results: 10,
      ignore_case: true,
    })
    expect(node.requests[0]?.deadline_ms).toBe(30_000)
    expect(node.requests[0]?.grant_roots).toEqual(['/'])
    expect(value.matches).toEqual([
      { path: '/home/zero/proj/src/a.ts', lineNumber: 8, line: '// TODO: tighten this' },
      { path: '/home/zero/proj/src/b.ts', lineNumber: 2, line: '// TODO: and this' },
    ])
    expect(value.resource).toBe('res://fs/alpha/ws/proj/src')
    expect(render(grep, args, value)).toBe(
      [
        'Found 2 matches',
        '',
        '/home/zero/proj/src/a.ts',
        'Line 8: // TODO: tighten this',
        '',
        '/home/zero/proj/src/b.ts',
        'Line 2: // TODO: and this',
        '',
        'workspace: res://ws/alpha/proj',
      ].join('\n'),
    )
    expect(host.registry.own(agent)).toContain('grep')
  })

  it('omits the optional filters when the model gave none', async () => {
    const { host, grep } = await serve()
    const node = serveNode(host, (request) =>
      ok(request, { path: '/home/zero/one.txt', matches: [], truncated: false }),
    )
    await node.welcome

    await grep.execute({ path: 'res://fs/alpha/abs/home/zero/one.txt', pattern: 'needle' }, EXEC)

    expect(node.requests[0]?.params).toEqual({
      path: '/home/zero/one.txt',
      pattern: 'needle',
      max_results: 50,
    })
  })

  it('renders an empty search as no matches and a capped one with its footer', async () => {
    const { host, grep } = await serve()
    const answers: unknown[] = [
      { path: '/home/zero/one.txt', matches: [], truncated: false },
      {
        path: '/home/zero/one.txt',
        matches: [{ path: '/home/zero/one.txt', line: 3, text: 'needle' }],
        truncated: true,
      },
    ]
    const node = serveNode(host, (request) => ok(request, answers.shift()))
    await node.welcome

    const args = { path: 'res://fs/alpha/abs/home/zero/one.txt', pattern: 'needle', limit: 1 }
    expect(render(grep, args, await grep.execute(args, EXEC))).toBe('No matches found')
    expect(render(grep, args, await grep.execute(args, EXEC))).toBe(
      [
        'Found 1 match',
        '',
        '/home/zero/one.txt',
        'Line 3: needle',
        '',
        '(Truncated at 1 matches; more matched. Narrow path, pattern, or include to see more.)',
      ].join('\n'),
    )
  })

  it('rejects a blank include and an empty pattern without a request', async () => {
    const { host, grep } = await serve()
    const node = serveNode(host, (request) => ok(request, {}))
    await node.welcome

    await expect(
      grep.execute({ path: 'res://fs/alpha/abs/home/zero', pattern: 'x', include: '  ' }, EXEC),
    ).rejects.toMatchObject({ code: 'bad_frame' })
    await expect(
      grep.execute({ path: 'res://fs/alpha/abs/home/zero', pattern: '' }, EXEC),
    ).rejects.toMatchObject({ code: 'bad_frame' })
    expect(node.requests).toHaveLength(0)
  })

  it('rejects a malformed answer as an upstream fault', async () => {
    const { host, grep } = await serve()
    const answers: unknown[] = [
      // Zero is not a 1-based line number.
      { path: '/x', matches: [{ path: '/x/a', line: 0, text: 't' }], truncated: false },
      // The line text is always present.
      { path: '/x', matches: [{ path: '/x/a', line: 1 }], truncated: false },
      // No `path` root at all.
      { matches: [], truncated: false },
      // Workspace associations must be legal resource names on first validation.
      { path: '/x', matches: [], truncated: false, workspace: '../x' },
    ]
    let next = 0
    const node = serveNode(host, (request) => ok(request, answers[next++]))
    await node.welcome

    for (let index = 0; index < answers.length; index += 1) {
      await expect(
        grep.execute({ path: 'res://fs/alpha/abs/x', pattern: 't' }, EXEC),
      ).rejects.toMatchObject({
        code: 'upstream_error',
        data: { reason: 'invalid_result' },
        message: expect.stringContaining('search.grep'),
      })
    }
  })
})
