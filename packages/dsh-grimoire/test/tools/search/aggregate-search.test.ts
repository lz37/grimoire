import { afterEach, describe, expect, it } from 'vitest'
import type { ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { Request, WeavedToSigil } from 'sigil'
import { connectFakeNode, keypair, waitFor, type FakeNode, type KeyMaterial } from 'sigil/testing'
import { startPlugin, type PluginHost, type PluginHostOptions } from '../../support/plugin.js'

const EXEC = { signal: new AbortController().signal } as unknown as ToolRunContext
const hosts: PluginHost[] = []
const nodes: FakeNode[] = []

function ok(request: Request, result: unknown): WeavedToSigil {
  return { type: 'response', id: request.id, ok: true, result }
}

function workspaceInfo(name: string): Record<string, unknown> {
  return { name, path: `/home/zero/${name}`, status: 'stopped', lsp: [], mcp: [] }
}

async function serveOne(
  keys: KeyMaterial,
  reply: (request: Request) => WeavedToSigil | undefined,
  search?: PluginHostOptions['search'],
  grants?: PluginHostOptions['grants'],
): Promise<{ tool: ToolDefinition; node: FakeNode }> {
  const host = await startPlugin({
    trusted: [{ name: 'alpha', key: keys.publicKey }],
    search,
    grants,
  })
  hosts.push(host)
  const agent = host.createAgent('agent-1')
  const tool = host.tool(agent.id, 'res')
  if (tool === undefined) throw new Error('missing res tool')
  const holder: { node?: FakeNode } = {}
  const node = connectFakeNode({
    url: host.url,
    keys,
    answer: (request) => {
      const current = holder.node
      if (current === undefined) throw new Error('fake node used before initialization')
      const frame = reply(request)
      if (frame !== undefined) current.send(frame)
    },
  })
  holder.node = node
  nodes.push(node)
  await node.welcome
  return { tool, node }
}

afterEach(async () => {
  await Promise.all(hosts.splice(0).map(async (host) => host.close()))
  for (const node of nodes.splice(0)) node.close()
})

describe('res search', () => {
  it('runs grep on one concrete workspace and returns the aggregate envelope', async () => {
    const keys = keypair()
    const { tool, node } = await serveOne(keys, (request) => {
      if (request.method === 'workspace.open') return ok(request, workspaceInfo('proj'))
      return ok(request, {
        path: '/home/zero/proj/src',
        matches: [{ path: '/home/zero/proj/src/a.ts', line: 8, text: '// TODO: alpha' }],
        truncated: false,
        workspace: 'proj',
      })
    })
    await tool.execute({ action: 'open', path: 'res://fs/alpha/abs/home/zero/proj' }, EXEC)

    const value = await tool.execute(
      { action: 'search', scope: 'res://fs/alpha/ws/proj/src', pattern: 'TODO' },
      EXEC,
    )

    expect(value).toEqual({
      action: 'search',
      kind: 'grep',
      mode: 'matches',
      matches: [
        {
          node: 'alpha',
          workspace: 'proj',
          path: '/home/zero/proj/src/a.ts',
          line: 8,
          text: '// TODO: alpha',
        },
      ],
      skipped: [],
      partial: false,
      coverage: { limit: 1, machines: 1, roots: 1, skipped: 0, truncated: false },
    })
    expect(node.requests.at(-1)).toMatchObject({
      method: 'search.grep',
      params: {
        path: 'src',
        pattern: 'TODO',
        workspace: 'proj',
        max_results: 50,
      },
    })
    // Fan-out walks roots on the node's authority: every root carries the
    // caller's grant so the node can refuse a target outside it.
    expect(node.requests.at(-1)?.grant_roots).toEqual(['/'])
  })

  it('reports an ungranted root as skipped, without a frame', async () => {
    const { tool, node } = await serveOne(
      keypair(),
      (request) => ok(request, { path: '/home/zero/src', matches: [], truncated: false }),
      undefined,
      {},
    )

    const value = (await tool.execute(
      { action: 'search', scope: 'res://fs/alpha/abs/home/zero/src', pattern: '*' },
      EXEC,
    )) as {
      skipped: Array<{ node: string; code: string }>
      coverage: { skipped: number }
    }

    expect(value.skipped).toEqual([
      expect.objectContaining({ node: 'alpha', code: 'grant_denied' }),
    ])
    expect(value.coverage.skipped).toBe(1)
    // Local authorization per root: the node is never asked.
    expect(node.requests).toEqual([])
  })

  it('returns glob count mode without expanding match payloads', async () => {
    const { tool, node } = await serveOne(keypair(), (request) =>
      ok(request, {
        path: '/home/zero/proj/src',
        matches: [
          { path: '/home/zero/proj/src/a.ts', kind: 'file' },
          { path: '/home/zero/proj/src/b.ts', kind: 'file' },
        ],
        truncated: true,
        workspace: 'proj',
      }),
    )

    const value = await tool.execute(
      {
        action: 'search',
        scope: 'res://fs/alpha/ws/proj/src',
        pattern: '*.ts',
        kind: 'glob',
        mode: 'count',
      },
      EXEC,
    )

    expect(value).toEqual({
      action: 'search',
      kind: 'glob',
      mode: 'count',
      counts: [
        {
          node: 'alpha',
          workspace: 'proj',
          path: '/home/zero/proj/src',
          count: 2,
          truncated: true,
        },
      ],
      skipped: [],
      partial: false,
      coverage: { limit: 1, machines: 1, roots: 1, skipped: 0, truncated: true },
    })
    expect(node.requests.at(-1)).toMatchObject({ method: 'search.glob' })
  })

  it('sorts multi-node matches independently of reply order and isolates a failed root', async () => {
    const alphaKeys = keypair()
    const betaKeys = keypair()
    const gammaKeys = keypair()
    const host = await startPlugin({
      trusted: [
        { name: 'alpha', key: alphaKeys.publicKey },
        { name: 'beta', key: betaKeys.publicKey },
        { name: 'gamma', key: gammaKeys.publicKey },
      ],
      search: { fraction: null },
    })
    hosts.push(host)
    const agent = host.createAgent('agent-1')
    const tool = host.tool(agent.id, 'res')
    if (tool === undefined) throw new Error('missing res tool')

    async function connect(
      name: string,
      keys: KeyMaterial,
      answer: (request: Request, node: FakeNode) => void,
    ): Promise<FakeNode> {
      const holder: { node?: FakeNode } = {}
      const node = connectFakeNode({
        url: host.url,
        keys,
        name,
        nodeId: `node-${name}`,
        answer: (request) => {
          const current = holder.node
          if (current === undefined) throw new Error('fake node used before initialization')
          answer(request, current)
        },
      })
      holder.node = node
      nodes.push(node)
      await node.welcome
      return node
    }

    const gammaReplied = Promise.withResolvers<void>()
    await Promise.all([
      connect('alpha', alphaKeys, (request, node) => {
        void gammaReplied.promise.then(() => {
          node.send(
            ok(request, {
              path: '/srv/alpha/proj',
              matches: [
                { path: '/srv/alpha/proj/z.ts', line: 9, text: 'alpha z' },
                { path: '/srv/alpha/proj/a.ts', line: 10, text: 'alpha a' },
              ],
              truncated: true,
              workspace: 'proj',
            }),
          )
        })
      }),
      connect('beta', betaKeys, (request, node) => {
        node.send({
          type: 'response',
          id: request.id,
          ok: false,
          error: { code: 'upstream_error', message: 'disk failed' },
        })
      }),
      connect('gamma', gammaKeys, (request, node) => {
        node.send(
          ok(request, {
            path: '/srv/gamma/proj',
            matches: [{ path: '/srv/gamma/proj/a.ts', line: 2, text: 'gamma a' }],
            truncated: false,
            workspace: 'proj',
          }),
        )
        gammaReplied.resolve()
      }),
    ])

    const value = await tool.execute(
      {
        action: 'search',
        scope: ['res://fs/gamma/ws/proj', 'res://fs/beta/ws/proj', 'res://fs/alpha/ws/proj'],
        pattern: 'alpha|gamma',
      },
      EXEC,
    )

    expect(value).toMatchObject({
      action: 'search',
      kind: 'grep',
      mode: 'matches',
      matches: [
        { node: 'alpha', workspace: 'proj', path: '/srv/alpha/proj/a.ts', line: 10 },
        { node: 'alpha', workspace: 'proj', path: '/srv/alpha/proj/z.ts', line: 9 },
        { node: 'gamma', workspace: 'proj', path: '/srv/gamma/proj/a.ts', line: 2 },
      ],
      skipped: [{ node: 'beta', workspace: 'proj', path: '.', code: 'upstream_error' }],
      partial: true,
      coverage: { limit: 8, machines: 3, roots: 3, skipped: 1, truncated: true },
    })
  })

  it('keeps only the configured number of requests in flight', async () => {
    const { tool, node } = await serveOne(keypair(), () => undefined, { concurrency: 1 })
    const workspaces = ['one', 'two', 'three'] as const
    const pending = tool.execute(
      {
        action: 'search',
        scope: workspaces.map((workspace) => `res://fs/alpha/ws/${workspace}`),
        pattern: 'TODO',
      },
      EXEC,
    )

    for (let count = 1; count <= 3; count += 1) {
      await waitFor(() => node.requests.length === count)
      expect(node.requests).toHaveLength(count)
      const request = node.requests[count - 1]
      const workspace = workspaces[count - 1]
      node.send(
        ok(request, {
          path: `/home/zero/${workspace}`,
          matches: [],
          truncated: false,
          workspace,
        }),
      )
    }

    expect(await pending).toMatchObject({
      matches: [],
      skipped: [],
      partial: false,
      coverage: { machines: 1, roots: 3, skipped: 0 },
    })
  })

  it('propagates caller cancellation to the in-flight node request', async () => {
    const { tool, node } = await serveOne(keypair(), () => undefined)
    const controller = new AbortController()
    const pending = tool.execute(
      { action: 'search', scope: 'res://fs/alpha/ws/proj', pattern: 'TODO' },
      { signal: controller.signal } as unknown as ToolRunContext,
    )
    const rejection = expect(pending).rejects.toMatchObject({ code: 'cancelled' })
    await waitFor(() => node.requests.some((request) => request.method === 'search.grep'))

    controller.abort()

    await rejection
    const request = node.requests.find((candidate) => candidate.method === 'search.grep')
    await waitFor(() => node.cancels.some((cancel) => cancel.id === request?.id))
  })

  it('marks an unfinished root as timeout at the overall search deadline', async () => {
    // This intentionally exercises SigilLink's real relative-deadline timer and
    // its wire cancel; fake clocks would not verify the transport integration.
    const { tool, node } = await serveOne(keypair(), () => undefined, { deadlineMs: 20 })

    const value = await tool.execute(
      { action: 'search', scope: 'res://fs/alpha/ws/proj', pattern: 'TODO' },
      EXEC,
    )

    expect(value).toMatchObject({
      action: 'search',
      matches: [],
      skipped: [{ node: 'alpha', workspace: 'proj', path: '.', code: 'timeout' }],
      partial: true,
      coverage: { limit: 1, machines: 1, roots: 1, skipped: 1, truncated: false },
    })
    const request = node.requests.find((candidate) => candidate.method === 'search.grep')
    await waitFor(() => node.cancels.some((cancel) => cancel.id === request?.id))
  })
})
