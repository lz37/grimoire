/**
 * The remote `read` as the model meets it, over a real socket.
 *
 * The node here is the harness's protocol peer, so every assertion is about
 * bytes that actually crossed the wire: which method was called, which literal
 * path and selector reached the node, what window travelled with them, and how
 * the node's answer becomes native-shaped line-numbered output. The failures
 * matter as much as the successes: a path that is not a `res://fs` resource is
 * refused before the node hears anything, and an offline or silent node is
 * reported as offline or cancelled — never answered from this machine.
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

/** One started plugin with the standard heartbeat and one created agent. */
async function serve(): Promise<{ host: PluginHost; tool: ToolDefinition; agent: string }> {
  const host = await startPlugin({ trusted: TRUSTED })
  hosts.push(host)
  const agent = host.createAgent('agent-1')
  const tool = host.tool(agent.id, 'read')
  if (tool === undefined) throw new Error('the agent scope has no read tool')
  return { host, tool, agent: agent.id }
}

/**
 * Connect one node and answer each `fs.read` with what `reply` returns.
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

/** Answer one request with a wire error. */
function err(request: Request, code: ErrorCode, message: string): WeavedToSigil {
  return { type: 'response', id: request.id, ok: false, error: { code, message } }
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

describe('remote read routing', () => {
  it('sends one fs.read for the selected node and renders native line numbers', async () => {
    const { host, tool, agent } = await serve()
    const node = serveNode(host, (request) =>
      ok(request, {
        path: '/home/zero/notes.md',
        offset: 1,
        lines: [
          { number: 1, text: 'alpha' },
          { number: 2, text: 'beta' },
        ],
        totalLines: 2,
        version: 'v1',
        resolved_as: 'literal',
      }),
    )
    await node.welcome

    const args = { file_path: 'res://fs/alpha/abs/home/zero/notes.md' }
    const value = await tool.execute(args, EXEC)

    expect(node.requests).toHaveLength(1)
    const [request] = node.requests
    expect(request.method).toBe('fs.read')
    expect(request.params).toEqual({ path: '/home/zero/notes.md', offset: 1, limit: 2000 })
    expect(request.deadline_ms).toBe(30_000)
    expect(value).toEqual({
      path: '/home/zero/notes.md',
      offset: 1,
      lines: [
        { number: 1, text: 'alpha' },
        { number: 2, text: 'beta' },
      ],
      totalLines: 2,
      // The frozen `fs.read` fields keep the contract's own spelling.
      version: 'v1',
      resolved_as: 'literal',
    })
    expect(render(tool, args, value)).toBe(
      [
        '<path>/home/zero/notes.md</path>',
        '<type>file</type>',
        '<content>',
        '1: alpha',
        '2: beta',
        '',
        '(End of file - total 2 lines)',
        '</content>',
      ].join('\n'),
    )
    // The registration is scoped to this agent, not global.
    expect(host.registry.own(agent)).toEqual([
      'approvals',
      'delete',
      'edit',
      'glob',
      'grep',
      'job_kill',
      'job_list',
      'job_output',
      'lsp',
      'read',
      'shell',
      'write',
    ])
  })

  it('forwards the raw selector as a fallback and keeps the requested window', async () => {
    const { host, tool } = await serve()
    const node = serveNode(host, (request) =>
      ok(request, {
        path: '/home/zero/x.ts',
        offset: 120,
        // The node applies the selector's own range, 120 through 180.
        lines: Array.from({ length: 61 }, (_, index) => ({
          number: 120 + index,
          text: `line ${120 + index}`,
        })),
        totalLines: 200,
        version: 'v1',
        resolved_as: 'lines',
      }),
    )
    await node.welcome

    const args = { file_path: 'res://fs/alpha/abs/home/zero/x.ts:120-180' }
    const value = (await tool.execute(args, EXEC)) as { resolved_as: string; version: string }
    // The suffix is only the fallback candidate: the request window stays the
    // model's own, so the literal candidate would be read exactly as asked.
    expect(node.requests[0]?.params).toEqual({
      path: '/home/zero/x.ts',
      selectorFallback: ':120-180',
      offset: 1,
      limit: 2000,
    })
    expect(value.resolved_as).toBe('lines')
    expect(value.version).toBe('v1')
    // A selector window the node chose is short of the request by design; its
    // footer states the window it served and never claims a byte cap.
    expect(render(tool, args, value)).toContain(
      '(Showing lines 120-180 of 200. Use offset=181 to continue.)',
    )
    expect(render(tool, args, value)).not.toContain('Output capped')
  })

  it('reports a short selector window as a window, not as a byte cap', async () => {
    const { host, tool } = await serve()
    // Exactly the E2E shape: the literal path is absent, the node applied the
    // `:2-3` fallback, and two lines out of ten is a window — not a cap.
    const node = serveNode(host, (request) =>
      ok(request, {
        path: '/home/zero/read-fixture.txt',
        offset: 2,
        lines: [
          { number: 2, text: 'two' },
          { number: 3, text: 'three' },
        ],
        totalLines: 10,
        version: 'v1',
        resolved_as: 'lines',
      }),
    )
    await node.welcome

    const args = { file_path: 'res://fs/alpha/abs/home/zero/read-fixture.txt:2-3' }
    const value = await tool.execute(args, EXEC)
    const text = render(tool, args, value)
    expect(text).toContain('(Showing lines 2-3 of 10. Use offset=4 to continue.)')
    expect(text).not.toContain('Output capped')
  })

  it('never lets a selector-like filename narrow a literal file’s window', async () => {
    const { host, tool } = await serve()
    // The node answers the fallback shape for the literal candidate too: the
    // window in the answer is the window the request carried.
    const content = ['one', 'two', 'three']
    const node = serveNode(host, (request) => {
      const { offset = 1, limit = 2000 } = request.params as { offset?: number; limit?: number }
      return ok(request, {
        path: '/home/zero/literal.txt',
        offset,
        lines: content
          .slice(offset - 1, offset - 1 + limit)
          .map((text, index) => ({ number: offset + index, text })),
        totalLines: content.length,
        version: 'v1',
        resolved_as: 'literal',
      })
    })
    await node.welcome

    const args = { file_path: 'res://fs/alpha/abs/home/zero/literal.txt:2-3' }
    const value = (await tool.execute(args, EXEC)) as {
      lines: { number: number; text: string }[]
      resolved_as: string
    }
    // A file named `literal.txt:2-3` exists, so the literal candidate wins and
    // the selector's range must not shrink what the model asked to read.
    expect(node.requests[0]?.params).toEqual({
      path: '/home/zero/literal.txt',
      selectorFallback: ':2-3',
      offset: 1,
      limit: 2000,
    })
    expect(value.resolved_as).toBe('literal')
    expect(value.lines).toEqual([
      { number: 1, text: 'one' },
      { number: 2, text: 'two' },
      { number: 3, text: 'three' },
    ])
    expect(render(tool, args, value)).toContain('(End of file - total 3 lines)')

    // An explicit window survives the same path unchanged.
    const explicit = (await tool.execute({ ...args, offset: 2, limit: 2 }, EXEC)) as {
      lines: { number: number }[]
    }
    expect(node.requests[1]?.params).toEqual({
      path: '/home/zero/literal.txt',
      selectorFallback: ':2-3',
      offset: 2,
      limit: 2,
    })
    expect(explicit.lines.map((line) => line.number)).toEqual([2, 3])
  })

  it('keeps the explicit window alongside a raw selector', async () => {
    const { host, tool } = await serve()
    const node = serveNode(host, (request) =>
      ok(request, {
        path: '/home/zero/x.ts',
        offset: 5,
        lines: [{ number: 5, text: 'raw' }],
        totalLines: 40,
        version: 'v1',
        resolved_as: 'literal',
      }),
    )
    await node.welcome

    await tool.execute(
      { file_path: 'res://fs/alpha/abs/home/zero/x.ts:raw', offset: 5, limit: 10 },
      EXEC,
    )
    expect(node.requests[0]?.params).toEqual({
      path: '/home/zero/x.ts',
      selectorFallback: ':raw',
      offset: 5,
      limit: 10,
    })
  })

  it('claims the byte cap only when the 256 KiB budget actually bites', async () => {
    const { host, tool } = await serve()
    const long = 'a'.repeat(200 * 1024)
    const node = serveNode(host, (request) =>
      ok(request, {
        path: '/home/zero/big.txt',
        offset: 1,
        lines: [
          { number: 1, text: long },
          { number: 2, text: long },
          { number: 3, text: 'tail' },
        ],
        totalLines: 9,
        version: 'v1',
        resolved_as: 'literal',
      }),
    )
    await node.welcome

    const args = { file_path: 'res://fs/alpha/abs/home/zero/big.txt' }
    const value = (await tool.execute(args, EXEC)) as { lines: unknown[] }
    // 2 x 200 KiB exceeds the 256 KiB cap, so only the first line survives.
    expect(value.lines).toHaveLength(1)
    expect(render(tool, args, value)).toContain(
      '(Output capped. Showing lines 1-1. Use offset=2 to continue.)',
    )
  })
})

describe('remote read failures', () => {
  it('refuses a non-res path before any node hears about it', async () => {
    const { host, tool } = await serve()
    const node = serveNode(host, (request) => ok(request, {}))
    await node.welcome

    await expect(tool.execute({ file_path: '/home/zero/notes.md' }, EXEC)).rejects.toMatchObject({
      code: 'path_invalid',
    })
    expect(node.requests).toHaveLength(0)
  })

  it('reports a workspace the node no longer holds as ws_unknown', async () => {
    const { host, tool } = await serve()
    const node = serveNode(host, (request) => err(request, 'ws_unknown', 'no workspace named proj'))
    await node.welcome

    // A closed workspace is gone as far as the node is concerned; this side has
    // no cache of its own to fall back to, so the node's code is what the model sees.
    await expect(
      tool.execute({ file_path: 'res://fs/alpha/ws/proj/src/a.ts' }, EXEC),
    ).rejects.toMatchObject({ code: 'ws_unknown' })
    expect(node.requests[0]?.params).toEqual({
      path: 'src/a.ts',
      workspace: 'proj',
      offset: 1,
      limit: 2000,
    })
  })

  it('reports an unknown node instead of reading anything', async () => {
    const { tool } = await serve()
    await expect(
      tool.execute({ file_path: 'res://fs/ghost/abs/home/zero/x' }, EXEC),
    ).rejects.toMatchObject({ code: 'node_unknown' })
  })

  it('reports a node that went offline', async () => {
    const { host, tool } = await serve()
    const node = serveNode(host, (request) => ok(request, {}))
    await node.welcome
    node.close()
    await waitFor(() => host.logs.some((line) => line.message.includes('is offline')))

    await expect(
      tool.execute({ file_path: 'res://fs/alpha/abs/home/zero/x' }, EXEC),
    ).rejects.toMatchObject({ code: 'node_offline' })
  })

  it('passes a node error code and message through unchanged', async () => {
    const { host, tool } = await serve()
    const node = serveNode(host, (request) =>
      err(request, 'path_denied', '/etc is outside deny_roots'),
    )
    await node.welcome

    await expect(
      tool.execute({ file_path: 'res://fs/alpha/abs/etc/passwd' }, EXEC),
    ).rejects.toMatchObject({
      code: 'path_denied',
      message: expect.stringContaining('/etc is outside deny_roots'),
    })
  })

  it('rejects a malformed node answer as an upstream fault', async () => {
    const { host, tool } = await serve()
    const node = serveNode(host, (request) => ok(request, { path: '/x', lines: [] }))
    await node.welcome

    await expect(tool.execute({ file_path: 'res://fs/alpha/abs/x' }, EXEC)).rejects.toMatchObject({
      code: 'upstream_error',
    })
  })

  it('rejects an answer that drops a frozen field', async () => {
    const { host, tool } = await serve()
    // The frozen `fs.read` result always carries `version` and `resolved_as`;
    // a node that omits or empties either has not answered this contract.
    const answers: unknown[] = [
      { path: '/x', offset: 1, lines: [], totalLines: 0, resolved_as: 'literal' },
      { path: '/x', offset: 1, lines: [], totalLines: 0, version: '', resolved_as: 'literal' },
      { path: '/x', offset: 1, lines: [], totalLines: 0, version: 'v1' },
    ]
    const node = serveNode(host, (request) => ok(request, answers.shift()))
    await node.welcome

    await expect(tool.execute({ file_path: 'res://fs/alpha/abs/x' }, EXEC)).rejects.toMatchObject({
      code: 'upstream_error',
      message: expect.stringContaining('no version'),
    })
    await expect(tool.execute({ file_path: 'res://fs/alpha/abs/x' }, EXEC)).rejects.toMatchObject({
      code: 'upstream_error',
      message: expect.stringContaining('no version'),
    })
    await expect(tool.execute({ file_path: 'res://fs/alpha/abs/x' }, EXEC)).rejects.toMatchObject({
      code: 'upstream_error',
      message: expect.stringContaining('resolved_as'),
    })
  })

  it('cancels a live read and tells the node exactly once', async () => {
    const { host, tool } = await serve()
    const node = serveNode(host, () => undefined)
    await node.welcome

    const controller = new AbortController()
    const call = tool.execute({ file_path: 'res://fs/alpha/abs/home/zero/slow.txt' }, {
      signal: controller.signal,
    } as ToolRunContext)
    await waitFor(() => node.requests.length === 1)
    controller.abort()

    await expect(call).rejects.toMatchObject({ code: 'cancelled' })
    // The cancel reaches the node as its own frame, exactly once.
    await waitFor(() => node.cancels.length === 1)
    expect(node.cancels[0]).toMatchObject({ id: node.requests[0]?.id, reason: 'cancelled' })
  })

  it('rejects a window the frozen contract refuses', async () => {
    const { host, tool } = await serve()
    const node = serveNode(host, (request) => ok(request, {}))
    await node.welcome

    await expect(
      tool.execute({ file_path: 'res://fs/alpha/abs/x', limit: 2001 }, EXEC),
    ).rejects.toMatchObject({ code: 'bad_frame' })
    await expect(
      tool.execute({ file_path: 'res://fs/alpha/abs/x', offset: 0 }, EXEC),
    ).rejects.toMatchObject({ code: 'bad_frame' })
    expect(node.requests).toHaveLength(0)
  })

  it('renders an empty file as an empty window', async () => {
    const { host, tool } = await serve()
    const node = serveNode(host, (request) =>
      ok(request, {
        path: '/home/zero/empty.txt',
        offset: 1,
        lines: [],
        totalLines: 0,
        version: 'v1',
        resolved_as: 'literal',
      }),
    )
    await node.welcome

    const args = { file_path: 'res://fs/alpha/abs/home/zero/empty.txt' }
    const value = await tool.execute(args, EXEC)
    expect(render(tool, args, value)).toBe(
      [
        '<path>/home/zero/empty.txt</path>',
        '<type>file</type>',
        '<content>',
        '(End of file - total 0 lines)',
        '</content>',
      ].join('\n'),
    )
  })
})

describe('remote read presentation', () => {
  it('projects the same window it rendered into the native read card', async () => {
    const { host, tool } = await serve()
    const node = serveNode(host, (request) =>
      ok(request, {
        path: '/home/zero/notes.md',
        offset: 1,
        lines: [
          { number: 1, text: 'alpha' },
          { number: 2, text: 'beta' },
        ],
        totalLines: 2,
        version: 'v1',
        resolved_as: 'literal',
      }),
    )
    await node.welcome

    const args = { file_path: 'res://fs/alpha/abs/home/zero/notes.md' }
    const value = await tool.execute(args, EXEC)
    const meta = tool.output.presentationMeta?.(args, value as never)
    expect(meta).toEqual({
      path: '/home/zero/notes.md',
      offset: 1,
      lines: [
        { number: 1, text: 'alpha' },
        { number: 2, text: 'beta' },
      ],
      totalLines: 2,
    })

    // The completed card is rebuilt from the persisted metadata, so a UI gets
    // the line-numbered window even on a replayed session log.
    const view = tool.presentResult?.(args, {
      content: tool.output.render(args, value as never),
      isError: false,
      meta: meta,
    })
    expect(view).toMatchObject({
      card: 'read',
      path: '/home/zero/notes.md',
      offset: 1,
      totalLines: 2,
      content: [{ type: 'text', text: '1: alpha\n2: beta\n\n(End of file - total 2 lines)' }],
    })
    // The pending card names the file and the requested window.
    expect(tool.presentCall?.({ file_path: args.file_path, offset: 2, limit: 3 })).toMatchObject({
      card: 'generic',
      title: `Read ${args.file_path} (2 - 4)`,
      kind: 'read',
    })
  })
})

describe('remote read inside a workspace', () => {
  it('sends the workspace with the relative path and keeps the node’s answer', async () => {
    const { host, tool } = await serve()
    const node = serveNode(host, (request) =>
      ok(request, {
        path: '/home/zero/proj/src/a.ts',
        offset: 1,
        lines: [{ number: 1, text: 'alpha' }],
        totalLines: 1,
        version: 'v1',
        resolved_as: 'literal',
        workspace: 'proj',
      }),
    )
    await node.welcome

    const args = { file_path: 'res://fs/alpha/ws/proj/src/a.ts' }
    const value = await tool.execute(args, EXEC)

    // The relative path and the workspace travel as themselves; nothing here
    // resolves them into an absolute path it has never seen.
    expect(node.requests[0]?.params).toEqual({
      path: 'src/a.ts',
      workspace: 'proj',
      offset: 1,
      limit: 2000,
    })
    expect(value).toEqual({
      path: '/home/zero/proj/src/a.ts',
      offset: 1,
      lines: [{ number: 1, text: 'alpha' }],
      totalLines: 1,
      version: 'v1',
      resolved_as: 'literal',
      workspace: 'proj',
    })
    // The native envelope keeps the node's path; the association follows it as a
    // note, so the file content is never polluted with tool state.
    expect(render(tool, args, value)).toBe(
      [
        '<path>/home/zero/proj/src/a.ts</path>',
        '<type>file</type>',
        '<content>',
        '1: alpha',
        '',
        '(End of file - total 1 lines)',
        '</content>',
        '',
        'workspace: res://ws/alpha/proj',
        '(reading a file starts no LSP server; the workspace reports its own service state)',
      ].join('\n'),
    )
  })

  it('keeps the selector fallback and the requested window in the ws form', async () => {
    const { host, tool } = await serve()
    const node = serveNode(host, (request) =>
      ok(request, {
        path: '/home/zero/proj/src/x.ts',
        offset: 10,
        lines: [{ number: 10, text: 'ten' }],
        totalLines: 40,
        version: 'v1',
        resolved_as: 'lines',
      }),
    )
    await node.welcome

    const args = { file_path: 'res://fs/alpha/ws/proj/src/x.ts:10-20', limit: 5 }
    await tool.execute(args, EXEC)
    // The suffix is still only the second candidate, and the window is still the
    // model's own; a workspace form changes nothing about that.
    expect(node.requests[0]?.params).toEqual({
      path: 'src/x.ts',
      workspace: 'proj',
      selectorFallback: ':10-20',
      offset: 1,
      limit: 5,
    })
  })

  it('refuses a relative path that climbs out before the node hears anything', async () => {
    const { host, tool } = await serve()
    const node = serveNode(host, (request) =>
      ok(request, {
        path: '/home/zero/x',
        offset: 1,
        lines: [],
        totalLines: 0,
        version: 'v1',
        resolved_as: 'literal',
      }),
    )
    await node.welcome

    for (const file_path of [
      'res://fs/alpha/ws/proj/../etc/passwd',
      'res://fs/alpha/ws/proj//home/zero/x',
      'res://fs/alpha/ws/proj/C:/work/x',
      'res://fs/alpha/ws/Proj/x',
      'res://fs/alpha/ws/proj',
    ]) {
      await expect(tool.execute({ file_path }, EXEC), file_path).rejects.toMatchObject({
        code: 'path_invalid',
      })
    }
    expect(node.requests).toHaveLength(0)
  })

  it('shows the association on the card, and nothing for an absolute read', async () => {
    const { host, tool } = await serve()
    const node = serveNode(host, (request) =>
      ok(request, {
        path: '/home/zero/proj/src/a.ts',
        offset: 1,
        lines: [{ number: 1, text: 'alpha' }],
        totalLines: 1,
        version: 'v1',
        resolved_as: 'literal',
        workspace: 'proj',
      }),
    )
    await node.welcome

    const args = { file_path: 'res://fs/alpha/ws/proj/src/a.ts' }
    const value = await tool.execute(args, EXEC)
    const meta = tool.output.presentationMeta?.(args, value as never)
    // The card keeps the native path and adds the copyable workspace address.
    expect(meta).toMatchObject({
      path: '/home/zero/proj/src/a.ts',
      workspace: 'res://ws/alpha/proj',
    })

    const view = tool.presentResult?.(args, {
      content: tool.output.render(args, value as never),
      isError: false,
      meta: meta,
    }) as { content?: Array<{ type: string; text?: string }> }
    expect(view.content?.[0]?.text).toBe(
      [
        '1: alpha',
        '',
        '(End of file - total 1 lines)',
        '',
        'workspace: res://ws/alpha/proj',
        '(reading a file starts no LSP server; the workspace reports its own service state)',
      ].join('\n'),
    )

    // An absolute read the node did not associate stays exactly as it was: the
    // note appears only when the node named a workspace.
    const absolute = { file_path: 'res://fs/alpha/abs/home/zero/notes.md' }
    const plain = {
      path: '/home/zero/notes.md',
      offset: 1,
      lines: [{ number: 1, text: 'alpha' }],
      totalLines: 1,
      version: 'v1',
      resolved_as: 'literal',
    }
    expect(tool.output.presentationMeta?.(absolute, plain as never)).toEqual({
      path: '/home/zero/notes.md',
      offset: 1,
      lines: [{ number: 1, text: 'alpha' }],
      totalLines: 1,
    })
    expect(render(tool, absolute, plain)).not.toContain('workspace:')
  })
})
