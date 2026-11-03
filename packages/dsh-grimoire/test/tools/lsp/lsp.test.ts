/**
 * `lsp` and the diagnostics a mutation asks for, as the model meets them over a
 * real socket.
 *
 * The explicit query keeps the `res://fs` grammar and routes by node: a
 * workspace path travels as `workspace` + relative `path`, an absolute path
 * travels alone, and an unassociated path keeps the node's own `ws_unknown`
 * instead of opening a workspace. One file may be analyzed by several servers, so
 * the answer is grouped per server and a failed server is reported inside its own
 * group without failing the call; unknown server fields never reach the value.
 *
 * The mutation half is a receipt contract with two delivery channels. Only a
 * successful write or edit that names BOTH a workspace and one or more receipts
 * asks `lsp.diagnostics` — one pinned query per receipt. An answer that arrives
 * inside the short inline budget is appended to the mutation's own result; a
 * slower one is appended to the owning agent's conversation when it settles, and
 * never both. A `ws/` mutation names the workspace it used together with its
 * relative path, so the query cannot drift into a nested root whose servers never
 * saw that document version; an `abs/` mutation sends the node's path alone and
 * lets the node associate it. Each notice reaches the owning agent only, a stale
 * exact version ends silently, and a server-level or job-level failure is a hint
 * that never contradicts the file result. Teardown cancels the outstanding
 * queries and appends nothing.
 */
import { afterEach, describe, expect, it } from 'vitest'
import type { ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { ErrorCode, Request, WeavedToSigil } from 'sigil'
import { connectFakeNode, keypair, sleep, waitFor, type FakeNode } from 'sigil/testing'
import { startPlugin, type FakeAgent, type PluginHost } from '../../support/plugin.js'

const keys = keypair()
const hosts: PluginHost[] = []
const nodes: FakeNode[] = []

/** One uncancelled call that is not bound to an agent. */
const EXEC = { signal: new AbortController().signal } as unknown as ToolRunContext

/** One call issued by a specific fake agent, as the agent loop supplies it. */
function agentExec(agent: FakeAgent, signal?: AbortSignal): ToolRunContext {
  return { signal: signal ?? new AbortController().signal, agent } as unknown as ToolRunContext
}

/** Answer one request with a successful result. */
function ok(request: Request, result: unknown): WeavedToSigil {
  return { type: 'response', id: request.id, ok: true, result }
}

/** Answer one request with a wire error, carrying its structured body when given. */
function err(request: Request, code: ErrorCode, message: string, data?: unknown): WeavedToSigil {
  return {
    type: 'response',
    id: request.id,
    ok: false,
    error: data === undefined ? { code, message } : { code, message, data },
  }
}

/** Connect one node whose answers are supplied per request. */
function serveNode(
  host: PluginHost,
  answer: (request: Request) => WeavedToSigil | undefined,
): FakeNode {
  const holder: { node?: FakeNode } = {}
  const node = connectFakeNode({
    url: host.url,
    keys,
    answer: (request) => {
      const frame = answer(request)
      if (frame !== undefined) holder.node?.send(frame)
    },
  })
  holder.node = node
  nodes.push(node)
  return node
}

/** Start the plugin and create one agent; hand back both. */
async function serve(): Promise<{ host: PluginHost; agent: FakeAgent }> {
  const host = await startPlugin({ trusted: [{ name: 'alpha', key: keys.publicKey }] })
  hosts.push(host)
  const agent = host.createAgent('agent-1')
  return { host, agent }
}

/** The one tool an agent resolves by name. */
function toolOf(host: PluginHost, agent: FakeAgent, name: string): ToolDefinition {
  const tool = host.tool(agent.id, name)
  if (tool === undefined) throw new Error(`the agent scope has no ${name} tool`)
  return tool
}

/** Render one value the way the model would see it. */
function render(tool: ToolDefinition, args: unknown, value: unknown): string {
  const blocks = tool.output.render(args, value as never)
  const [first] = blocks
  if (first === undefined || first.type !== 'text') throw new Error('expected one text block')
  return first.text
}

/** The text block of the one message an agent received. */
function injectedText(agent: FakeAgent): string {
  const [message] = agent.injected
  const [block] = message?.content ?? []
  return block?.type === 'text' ? block.text : ''
}

/** One request's params as a plain record; an absent or malformed body is empty. */
function paramsOf(request: Request): Record<string, unknown> {
  const { params } = request
  return typeof params === 'object' && params !== null && !Array.isArray(params)
    ? (params as Record<string, unknown>)
    : {}
}

/** The `lsp.diagnostics` request a node received for one pinned server. */
function diagnosticsRequest(node: FakeNode, server: string): Request {
  const request = node.requests.find(
    (candidate) => candidate.method === 'lsp.diagnostics' && paramsOf(candidate).server === server,
  )
  if (request === undefined)
    throw new Error(`the node received no diagnostics request for ${server}`)
  return request
}

/** The one `fs.write` result a mutation test answers with. */
const WRITE_RESULT = {
  path: '/home/zero/proj/src/lib.rs',
  operation: 'updated',
  version: 'v2-31-1-1',
  before: 'fn main() {}\n',
  after: 'fn main() { let x = 1; }\n',
}

/** One wire answer for a document, grouped per server. */
function diagnosticsAnswer(
  version: number,
  servers: Array<{ server: string; diagnostics: unknown[]; error?: unknown }>,
  where: { workspace: string; path: string } = {
    workspace: 'proj',
    path: '/home/zero/proj/src/lib.rs',
  },
): unknown {
  return { workspace: where.workspace, path: where.path, version, servers }
}

/** Every projected diagnostic the explicit query is expected to keep. */
const PROJECTED = {
  range: { start: { line: 12, character: 4 }, end: { line: 12, character: 9 } },
  message: 'cannot find value `x` in this scope',
  severity: 1,
  code: 'E0425',
  source: 'rustc',
  tags: [1],
}

afterEach(async () => {
  await Promise.all(hosts.splice(0).map(async (host) => host.close()))
  for (const node of nodes.splice(0)) node.close()
})

describe('explicit lsp diagnostics', () => {
  it('sends a workspace path as workspace plus relative path', async () => {
    const { host, agent } = await serve()
    const lsp = toolOf(host, agent, 'lsp')
    const node = serveNode(host, (request) =>
      ok(
        request,
        diagnosticsAnswer(7, [
          {
            server: 'rust-analyzer',
            diagnostics: [
              {
                ...PROJECTED,
                // Fields this tool does not declare must not reach the value.
                data: { rendered: 'nope' },
                relatedInformation: [{ message: 'declared here' }],
                unknown: true,
              },
            ],
          },
        ]),
      ),
    )
    await node.welcome

    const args = { action: 'diagnostics', file_path: 'res://fs/alpha/ws/proj/src/lib.rs' }
    const value = await lsp.execute(args, EXEC)

    expect(node.requests).toHaveLength(1)
    const [request] = node.requests
    expect(request.method).toBe('lsp.diagnostics')
    // The node resolves the relative path inside the workspace it holds, and the
    // explicit query pins no server or version.
    expect(request.params).toEqual({ path: 'src/lib.rs', workspace: 'proj', wait_ms: 1000 })
    expect(request.deadline_ms).toBe(60_000)
    expect(value).toEqual({
      resource: 'res://fs/alpha/ws/proj/src/lib.rs',
      workspace: 'res://ws/alpha/proj',
      version: 7,
      servers: [{ server: 'rust-analyzer', diagnostics: [PROJECTED] }],
    })
    const text = render(lsp, args, value)
    expect(text).toContain('<path>res://fs/alpha/ws/proj/src/lib.rs</path>')
    expect(text).toContain('<workspace>res://ws/alpha/proj</workspace>')
    expect(text).toContain('<version>7</version>')
    expect(text).toContain('<servers>1</servers>')
    expect(text).toContain('rust-analyzer: 1 diagnostic:')
    expect(text).toContain('error 13:5-13:10 [E0425]: cannot find value `x` in this scope (rustc)')
  })

  it('sends an absolute path alone and keeps per-server partial success', async () => {
    const { host, agent } = await serve()
    const lsp = toolOf(host, agent, 'lsp')
    const node = serveNode(host, (request) =>
      ok(
        request,
        diagnosticsAnswer(1, [
          { server: 'rust-analyzer', diagnostics: [] },
          {
            server: 'tsserver',
            diagnostics: [],
            error: { code: 'lsp_unavailable', message: 'the command is not on PATH' },
          },
        ]),
      ),
    )
    await node.welcome

    const args = { action: 'diagnostics', file_path: 'res://fs/alpha/abs/home/zero/src/a.rs' }
    const value = await lsp.execute(args, EXEC)

    // No workspace key at all: an absolute path is associated by the node.
    expect(node.requests[0]?.params).toEqual({ path: '/home/zero/src/a.rs', wait_ms: 1000 })
    expect(node.requests[0]?.grant_roots).toEqual(['/'])
    expect(value).toEqual({
      resource: 'res://fs/alpha/abs/home/zero/src/a.rs',
      workspace: 'res://ws/alpha/proj',
      version: 1,
      servers: [
        { server: 'rust-analyzer', diagnostics: [] },
        {
          server: 'tsserver',
          diagnostics: [],
          error: { code: 'lsp_unavailable', message: 'the command is not on PATH' },
        },
      ],
    })
    const text = render(lsp, args, value)
    expect(text).toContain('<servers>2</servers>')
    expect(text).toContain('rust-analyzer: no diagnostics')
    expect(text).toContain('tsserver: failed (lsp_unavailable): the command is not on PATH')
  })

  it('passes an unassociated absolute path through as ws_unknown', async () => {
    const { host, agent } = await serve()
    const lsp = toolOf(host, agent, 'lsp')
    const node = serveNode(host, (request) =>
      err(request, 'ws_unknown', 'no workspace contains that path'),
    )
    await node.welcome

    await expect(
      lsp.execute({ action: 'diagnostics', file_path: 'res://fs/alpha/abs/home/zero/x.rs' }, EXEC),
    ).rejects.toMatchObject({
      code: 'ws_unknown',
      message: expect.stringContaining('no workspace contains that path'),
    })
  })

  it('refuses a non-workspace path before any request', async () => {
    const { host, agent } = await serve()
    const lsp = toolOf(host, agent, 'lsp')

    await expect(
      lsp.execute({ action: 'diagnostics', file_path: 'res://docs/step-1' }, EXEC),
    ).rejects.toMatchObject({ code: 'path_invalid' })
  })
})

describe('diagnostics after a write', () => {
  it('attaches both fast answers to the write result and appends nothing', async () => {
    const { host, agent } = await serve()
    const other = host.createAgent('agent-2')
    const write = toolOf(host, agent, 'write')
    const node = serveNode(host, (request) => {
      if (request.method === 'fs.write') {
        return ok(request, {
          ...WRITE_RESULT,
          workspace: 'proj',
          lsp: [
            { server: 'rust-analyzer', version: 3 },
            { server: 'tsserver', version: 3 },
          ],
        })
      }
      const server = String(paramsOf(request).server)
      return ok(
        request,
        diagnosticsAnswer(3, [
          { server, diagnostics: server === 'rust-analyzer' ? [PROJECTED] : [] },
        ]),
      )
    })
    await node.welcome

    const args = { file_path: 'res://fs/alpha/ws/proj/src/lib.rs', content: WRITE_RESULT.after }
    const value = (await write.execute(args, agentExec(agent))) as {
      operation: string
      diagnostics?: string
    }

    // The file result keeps its native value; the findings join it.
    expect(value.operation).toBe('update')
    expect(value.diagnostics).toContain('LSP diagnostics for res://fs/alpha/ws/proj/src/lib.rs')
    expect(value.diagnostics).toContain('workspace res://ws/alpha/proj')
    expect(value.diagnostics).toContain('from rust-analyzer@3: 1 diagnostic:')
    expect(value.diagnostics).toContain('error 13:5-13:10 [E0425]')
    expect(value.diagnostics).toContain('cannot find value')
    expect(value.diagnostics).toContain('(rustc)')
    expect(value.diagnostics).toContain('from tsserver@3: no diagnostics')
    // The query itself keeps the background contract: a 60 s RPC deadline around
    // the node's own 1 s publish wait.
    expect(diagnosticsRequest(node, 'rust-analyzer').deadline_ms).toBe(60_000)
    expect(diagnosticsRequest(node, 'rust-analyzer').grant_roots).toEqual(['/'])
    // The model-facing text is the confirmation followed by those findings.
    const text = render(write, args, value)
    expect(text).toContain('Updated file')
    expect(text).toContain('from rust-analyzer@3: 1 diagnostic:')
    // Nothing was appended: both answers rode along with the result.
    await sleep(40)
    expect(agent.injected).toHaveLength(0)
    // And the other agent never hears about this write.
    expect(other.injected).toHaveLength(0)
  })

  it('delivers a slow answer once, as a later message', async () => {
    const { host, agent } = await serve()
    const write = toolOf(host, agent, 'write')
    const node = serveNode(host, (request) => {
      if (request.method === 'fs.write') {
        return ok(request, {
          ...WRITE_RESULT,
          workspace: 'proj',
          lsp: [{ server: 'rust-analyzer', version: 4 }],
        })
      }
      // Hold the answer so the write cannot wait for it: the call must return on
      // its own, with no diagnostics in the value.
      return undefined
    })
    await node.welcome

    const value = (await write.execute(
      { file_path: 'res://fs/alpha/ws/proj/src/lib.rs', content: WRITE_RESULT.after },
      agentExec(agent),
    )) as Record<string, unknown>
    expect(value).toEqual({
      path: WRITE_RESULT.path,
      operation: 'update',
      before: WRITE_RESULT.before,
      after: WRITE_RESULT.after,
    })

    const request = diagnosticsRequest(node, 'rust-analyzer')
    expect(agent.injected).toHaveLength(0)

    node.send(ok(request, diagnosticsAnswer(4, [{ server: 'rust-analyzer', diagnostics: [] }])))
    await waitFor(() => agent.injected.length === 1)
    const text = injectedText(agent)
    expect(text).toContain('LSP diagnostics for res://fs/alpha/ws/proj/src/lib.rs')
    expect(text).toContain('workspace res://ws/alpha/proj')
    expect(text).toContain('from rust-analyzer@4: no diagnostics')
    // Exactly one notice: the inline channel returned without it.
    await sleep(60)
    expect(agent.injected).toHaveLength(1)
  })

  it('splits a fast server inline and a slow one into a later message', async () => {
    const { host, agent } = await serve()
    const write = toolOf(host, agent, 'write')
    const node = serveNode(host, (request) => {
      if (request.method === 'fs.write') {
        return ok(request, {
          ...WRITE_RESULT,
          workspace: 'proj',
          lsp: [
            { server: 'rust-analyzer', version: 6 },
            { server: 'tsserver', version: 6 },
          ],
        })
      }
      if (paramsOf(request).server === 'tsserver') return undefined
      return ok(
        request,
        diagnosticsAnswer(6, [{ server: 'rust-analyzer', diagnostics: [PROJECTED] }]),
      )
    })
    await node.welcome

    const value = (await write.execute(
      { file_path: 'res://fs/alpha/ws/proj/src/lib.rs', content: WRITE_RESULT.after },
      agentExec(agent),
    )) as { diagnostics?: string }

    expect(value.diagnostics).toContain('from rust-analyzer@6: 1 diagnostic:')
    expect(value.diagnostics).not.toContain('tsserver')
    await waitFor(() =>
      node.requests.some(
        (request) =>
          request.method === 'lsp.diagnostics' && paramsOf(request).server === 'tsserver',
      ),
    )
    expect(agent.injected).toHaveLength(0)

    const late = diagnosticsRequest(node, 'tsserver')
    node.send(ok(late, diagnosticsAnswer(6, [{ server: 'tsserver', diagnostics: [] }])))
    await waitFor(() => agent.injected.length === 1)
    // The slow server's notice is a message of its own, and only for itself.
    expect(injectedText(agent)).toContain('from tsserver@6: no diagnostics')
    expect(injectedText(agent)).not.toContain('rust-analyzer')
    await sleep(60)
    expect(agent.injected).toHaveLength(1)
  })

  it('names the parsed workspace and relative path so a nested root cannot answer', async () => {
    const { host, agent } = await serve()
    const write = toolOf(host, agent, 'write')
    const node = serveNode(host, (request) => {
      if (request.method === 'fs.write') {
        // The node's canonical path lives in 'inner', a workspace nested inside
        // the one the model addressed.
        return ok(request, {
          path: '/home/zero/outer/inner/src/lib.rs',
          operation: 'updated',
          version: 'v2-9-1-1',
          before: 'a\n',
          after: 'b\n',
          workspace: 'outer',
          lsp: [{ server: 'rust-analyzer', version: 8 }],
        })
      }
      return ok(
        request,
        diagnosticsAnswer(8, [{ server: 'rust-analyzer', diagnostics: [] }], {
          workspace: 'outer',
          path: 'src/lib.rs',
        }),
      )
    })
    await node.welcome

    const args = { file_path: 'res://fs/alpha/ws/outer/src/lib.rs', content: 'b\n' }
    const value = (await write.execute(args, agentExec(agent))) as { diagnostics?: string }

    // The query travels as the workspace plus the relative path the model wrote.
    // An absolute path alone would be associated with the nested 'inner' root,
    // whose servers never saw this document version.
    expect(diagnosticsRequest(node, 'rust-analyzer').params).toEqual({
      path: 'src/lib.rs',
      workspace: 'outer',
      server: 'rust-analyzer',
      version: 8,
      wait_ms: 1000,
    })
    // The notice names the addresses the model used, not the node's inner path.
    expect(value.diagnostics).toContain('LSP diagnostics for res://fs/alpha/ws/outer/src/lib.rs')
    expect(value.diagnostics).toContain('workspace res://ws/alpha/outer')
    expect(value.diagnostics).not.toContain('inner')
  })

  it('sends the node path alone for an absolute write', async () => {
    const { host, agent } = await serve()
    const write = toolOf(host, agent, 'write')
    const node = serveNode(host, (request) =>
      request.method === 'fs.write'
        ? ok(request, {
            ...WRITE_RESULT,
            workspace: 'proj',
            lsp: [{ server: 'rust-analyzer', version: 9 }],
          })
        : ok(request, diagnosticsAnswer(9, [{ server: 'rust-analyzer', diagnostics: [] }])),
    )
    await node.welcome

    const value = (await write.execute(
      { file_path: 'res://fs/alpha/abs/home/zero/proj/src/lib.rs', content: WRITE_RESULT.after },
      agentExec(agent),
    )) as { diagnostics?: string }

    // No workspace key at all: an abs/ mutation lets the node associate the path
    // it produced, exactly as it associated the write.
    const params = diagnosticsRequest(node, 'rust-analyzer').params as Record<string, unknown>
    expect(params).toEqual({
      path: WRITE_RESULT.path,
      server: 'rust-analyzer',
      version: 9,
      wait_ms: 1000,
    })
    expect('workspace' in params).toBe(false)
    expect(value.diagnostics).toContain('workspace res://ws/alpha/proj')
  })

  it('asks nothing without a receipt and leaves the write result untouched', async () => {
    const { host, agent } = await serve()
    const write = toolOf(host, agent, 'write')
    const node = serveNode(host, (request) => ok(request, { ...WRITE_RESULT, workspace: 'proj' }))
    await node.welcome

    const value = (await write.execute(
      { file_path: 'res://fs/alpha/ws/proj/src/lib.rs', content: WRITE_RESULT.after },
      agentExec(agent),
    )) as Record<string, unknown>
    expect(value).not.toHaveProperty('diagnostics')
    await sleep(40)
    expect(node.requests.map((request) => request.method)).toEqual(['fs.write'])
    expect(agent.injected).toHaveLength(0)
  })

  it('asks nothing when the call has no owning agent', async () => {
    const { host, agent } = await serve()
    const write = toolOf(host, agent, 'write')
    const node = serveNode(host, (request) =>
      ok(request, {
        ...WRITE_RESULT,
        workspace: 'proj',
        lsp: [{ server: 'rust-analyzer', version: 2 }],
      }),
    )
    await node.welcome

    const value = (await write.execute(
      { file_path: 'res://fs/alpha/ws/proj/src/lib.rs', content: WRITE_RESULT.after },
      EXEC,
    )) as Record<string, unknown>
    expect(value).not.toHaveProperty('diagnostics')
    await sleep(40)
    expect(node.requests.map((request) => request.method)).toEqual(['fs.write'])
  })

  it('reports a server-level lsp_unavailable as an inline hint without failing the write', async () => {
    const { host, agent } = await serve()
    const write = toolOf(host, agent, 'write')
    const node = serveNode(host, (request) =>
      request.method === 'fs.write'
        ? ok(request, {
            ...WRITE_RESULT,
            workspace: 'proj',
            lsp: [{ server: 'rust-analyzer', version: 12 }],
          })
        : ok(
            request,
            diagnosticsAnswer(12, [
              {
                server: 'rust-analyzer',
                diagnostics: [],
                error: { code: 'lsp_unavailable', message: 'no language server tracks this file' },
              },
            ]),
          ),
    )
    await node.welcome

    const args = { file_path: 'res://fs/alpha/ws/proj/src/lib.rs', content: WRITE_RESULT.after }
    const value = (await write.execute(args, agentExec(agent))) as {
      operation: string
      diagnostics?: string
    }
    // The mutation succeeded even though the server did not answer.
    expect(value.operation).toBe('update')
    expect(value.diagnostics).toContain('were not collected')
    expect(value.diagnostics).toContain('lsp_unavailable: no language server tracks this file')
    expect(value.diagnostics).toContain('The file change succeeded')
    expect(value.diagnostics).toContain('start one on the node')
    // A failure is a hint inside the successful result, never a second outcome.
    const text = render(write, args, value)
    expect(text).toContain('Updated file')
    expect(text).toContain('lsp_unavailable: no language server tracks this file')
    await sleep(40)
    expect(agent.injected).toHaveLength(0)
  })

  it('ends silently when the exact version is already stale', async () => {
    const { host, agent } = await serve()
    const write = toolOf(host, agent, 'write')
    const node = serveNode(host, (request) =>
      request.method === 'fs.write'
        ? ok(request, {
            ...WRITE_RESULT,
            workspace: 'proj',
            lsp: [{ server: 'rust-analyzer', version: 5 }],
          })
        : err(request, 'gone', 'version 5 was superseded', { reason: 'stale_lsp_version' }),
    )
    await node.welcome

    const value = (await write.execute(
      { file_path: 'res://fs/alpha/ws/proj/src/lib.rs', content: WRITE_RESULT.after },
      agentExec(agent),
    )) as Record<string, unknown>
    await waitFor(() => node.requests.some((request) => request.method === 'lsp.diagnostics'))
    await sleep(40)
    // Stale diagnostics describe bytes the model already replaced; saying
    // anything about them would be worse than saying nothing.
    expect(value).not.toHaveProperty('diagnostics')
    expect(agent.injected).toHaveLength(0)
  })

  it('hands a cancelled call notice to the agent instead of a discarded result', async () => {
    const { host, agent } = await serve()
    const write = toolOf(host, agent, 'write')
    // Cancel the call once the bytes are on disk: the model never reads this
    // result, so an inline notice would be lost.
    const controller = new AbortController()
    host.events.on('fs/observed', () => controller.abort())
    const node = serveNode(host, (request) =>
      request.method === 'fs.write'
        ? ok(request, {
            ...WRITE_RESULT,
            workspace: 'proj',
            lsp: [{ server: 'rust-analyzer', version: 11 }],
          })
        : ok(
            request,
            diagnosticsAnswer(11, [{ server: 'rust-analyzer', diagnostics: [PROJECTED] }]),
          ),
    )
    await node.welcome

    const value = (await write.execute(
      { file_path: 'res://fs/alpha/ws/proj/src/lib.rs', content: WRITE_RESULT.after },
      agentExec(agent, controller.signal),
    )) as Record<string, unknown>
    expect(value).not.toHaveProperty('diagnostics')

    await waitFor(() => agent.injected.length === 1)
    expect(injectedText(agent)).toContain('from rust-analyzer@11: 1 diagnostic:')
    // Delivered once: the answer is neither lost nor repeated.
    await sleep(60)
    expect(agent.injected).toHaveLength(1)
  })

  it('cancels every outstanding query when the agent is disposed', async () => {
    const { host, agent } = await serve()
    const write = toolOf(host, agent, 'write')
    const held: Request[] = []
    const node = serveNode(host, (request) => {
      if (request.method === 'fs.write') {
        return ok(request, {
          ...WRITE_RESULT,
          workspace: 'proj',
          lsp: [
            { server: 'rust-analyzer', version: 13 },
            { server: 'tsserver', version: 13 },
          ],
        })
      }
      held.push(request)
      return undefined
    })
    await node.welcome

    await write.execute(
      { file_path: 'res://fs/alpha/ws/proj/src/lib.rs', content: WRITE_RESULT.after },
      agentExec(agent),
    )
    await waitFor(() => held.length === 2)

    host.disposeAgent(agent.id)
    await waitFor(() =>
      held.every((request) => node.cancels.some((cancel) => cancel.id === request.id)),
    )
    await sleep(40)
    expect(agent.injected).toHaveLength(0)
  })
})

describe('diagnostics after an edit', () => {
  it('forwards each receipt version exactly and keeps fast answers inline', async () => {
    const { host, agent } = await serve()
    const edit = toolOf(host, agent, 'edit')
    const node = serveNode(host, (request) => {
      if (request.method === 'fs.edit') {
        return ok(request, {
          path: '/home/zero/proj/src/lib.rs',
          version: 'v9-77-2-2',
          replacements: 1,
          before: 'fn main() {}\n',
          after: 'fn main() { let x = 1; }\n',
          workspace: 'proj',
          lsp: [
            { server: 'rust-analyzer', version: 41 },
            { server: 'tsserver', version: 41 },
          ],
        })
      }
      const server = String(paramsOf(request).server)
      return ok(request, diagnosticsAnswer(41, [{ server, diagnostics: [] }]))
    })
    await node.welcome

    const args = {
      file_path: 'res://fs/alpha/ws/proj/src/lib.rs',
      old_string: 'fn main() {}',
      new_string: 'fn main() { let x = 1; }',
    }
    const value = (await edit.execute(args, agentExec(agent))) as { diagnostics?: string }

    // Each receipt's exact version is forwarded, not the file version string, and
    // each query keeps the workspace plus the relative path the edit used.
    expect(diagnosticsRequest(node, 'rust-analyzer').params).toEqual({
      path: 'src/lib.rs',
      workspace: 'proj',
      server: 'rust-analyzer',
      version: 41,
      wait_ms: 1000,
    })
    expect(diagnosticsRequest(node, 'tsserver').params).toEqual({
      path: 'src/lib.rs',
      workspace: 'proj',
      server: 'tsserver',
      version: 41,
      wait_ms: 1000,
    })
    expect(value.diagnostics).toContain('from rust-analyzer@41: no diagnostics')
    expect(value.diagnostics).toContain('from tsserver@41: no diagnostics')
    const text = render(edit, args, value)
    expect(text).toContain('The file /home/zero/proj/src/lib.rs has been updated successfully.')
    expect(text).toContain('from rust-analyzer@41: no diagnostics')
    await sleep(40)
    expect(agent.injected).toHaveLength(0)
  })

  it('delivers an edit slow answer once, as a later message', async () => {
    const { host, agent } = await serve()
    const edit = toolOf(host, agent, 'edit')
    const node = serveNode(host, (request) => {
      if (request.method === 'fs.edit') {
        return ok(request, {
          path: '/home/zero/proj/src/lib.rs',
          version: 'v9-77-2-3',
          replacements: 1,
          before: 'fn main() {}\n',
          after: 'fn main() { let x = 1; }\n',
          workspace: 'proj',
          lsp: [{ server: 'rust-analyzer', version: 42 }],
        })
      }
      return undefined
    })
    await node.welcome

    const value = (await edit.execute(
      {
        file_path: 'res://fs/alpha/ws/proj/src/lib.rs',
        old_string: 'fn main() {}',
        new_string: 'fn main() { let x = 1; }',
      },
      agentExec(agent),
    )) as Record<string, unknown>
    expect(value).toEqual({
      path: '/home/zero/proj/src/lib.rs',
      before: 'fn main() {}\n',
      after: 'fn main() { let x = 1; }\n',
    })

    const request = diagnosticsRequest(node, 'rust-analyzer')
    node.send(
      ok(request, diagnosticsAnswer(42, [{ server: 'rust-analyzer', diagnostics: [PROJECTED] }])),
    )
    await waitFor(() => agent.injected.length === 1)
    expect(injectedText(agent)).toContain('from rust-analyzer@42: 1 diagnostic:')
    await sleep(60)
    expect(agent.injected).toHaveLength(1)
  })
})
