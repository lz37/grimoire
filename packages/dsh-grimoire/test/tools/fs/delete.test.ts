/**
 * The remote `delete` as the model meets it, over a real socket.
 *
 * Every assertion is about something that crossed the wire: which method was
 * called, which target-native path travelled, whether the recursive flag was
 * sent, and what the node's answer became. The result side is checked against
 * the declared value shape — the node's canonical paths, the entry kinds, and a
 * `count` that agrees with `deleted` — and against the card, which is a plain
 * title rather than a diff.
 *
 * The failures carry the contract: a missing target becomes the native
 * `FS_NOT_FOUND`, while a non-empty directory, an over-large tree and a
 * protected entry keep the node's own code and structured `data`, because none
 * of them has a native counterpart. A path that is not a `res://fs` resource is
 * refused before the node hears anything, nothing is retried, and a removal that
 * leaves entries behind is never reported as an absent path.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { HarnessError } from '@deepseek-ai/dsh-llm'
import { FsError, type FsObservation, type FsTarget } from '@deepseek-ai/dsh-fs'
import type { ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import { SigilError, type ErrorCode, type Request, type WeavedToSigil } from 'sigil'
import { connectFakeNode, keypair, waitFor, type FakeNode } from 'sigil/testing'
import { startPlugin, type PluginHost } from '../../support/plugin.js'

const keys = keypair()
const hosts: PluginHost[] = []
const nodes: FakeNode[] = []

/** Every call in these tests is uncancelled unless a test says otherwise. */
const EXEC = { signal: new AbortController().signal } as unknown as ToolRunContext
const TRUSTED = [{ name: 'alpha', key: keys.publicKey }]

/** One observation as a listener saw it. */
interface Seen {
  readonly target: FsTarget
  readonly observation: FsObservation
  readonly actor: unknown
}

/** Record every `fs/observed` emission the plugin makes on this host. */
function observe(host: PluginHost): Seen[] {
  const seen: Seen[] = []
  host.events.on('fs/observed', (target, observation, actor) => {
    seen.push({ target, observation, actor })
  })
  return seen
}

/** One started plugin with one created agent and its remote `delete`. */
async function serve(): Promise<{
  host: PluginHost
  tool: ToolDefinition
  agent: string
  seen: Seen[]
}> {
  const host = await startPlugin({ trusted: TRUSTED })
  hosts.push(host)
  const agent = host.createAgent('agent-1')
  const tool = host.tool(agent.id, 'delete')
  if (tool === undefined) throw new Error('the agent scope has no delete tool')
  return { host, tool, agent: agent.id, seen: observe(host) }
}

/**
 * Connect one node and answer each `fs.delete` with what `reply` returns.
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

/** Answer one request with a wire error, carrying its structured body when given. */
function err(request: Request, code: ErrorCode, message: string, data?: unknown): WeavedToSigil {
  return {
    type: 'response',
    id: request.id,
    ok: false,
    error: data === undefined ? { code, message } : { code, message, data },
  }
}

/** Render one value the way the model would see it. */
function render(tool: ToolDefinition, args: unknown, value: unknown): string {
  const blocks = tool.output.render(args, value as never)
  const [first] = blocks
  if (first === undefined || first.type !== 'text') throw new Error('expected one text block')
  return first.text
}

/** The result metadata this tool records, as the registry would persist it. */
function metaOf(tool: ToolDefinition, args: unknown, value: unknown): JsonValue {
  if (tool.output.presentationMeta === undefined) {
    throw new Error('the delete tool declares no result metadata')
  }
  return tool.output.presentationMeta(args, value as never)
}

afterEach(async () => {
  await Promise.all(hosts.splice(0).map(async (host) => host.close()))
  for (const node of nodes.splice(0)) node.close()
})

describe('remote delete over the wire', () => {
  it('sends one fs.delete and reports the canonical entry', async () => {
    const { host, tool, seen } = await serve()
    const node = serveNode(host, (request) =>
      ok(request, {
        path: '/home/zero/tmp/a.txt',
        deleted: [{ path: '/home/zero/tmp/a.txt', kind: 'file', bytes: 5 }],
        count: 1,
        failed: [],
      }),
    )
    await node.welcome

    const args = { file_path: 'res://fs/alpha/abs/home/zero/tmp/a.txt' }
    const value = await tool.execute(args, EXEC)

    expect(node.requests).toHaveLength(1)
    const [request] = node.requests
    expect(request.method).toBe('fs.delete')
    // Neither `recursive` nor a version is sent unasked: a single-entry removal
    // is the default, and a removal has nothing to compare a version against.
    expect(request.params).toEqual({ path: '/home/zero/tmp/a.txt' })
    expect(request.deadline_ms).toBe(30_000)
    expect(value).toEqual({
      path: '/home/zero/tmp/a.txt',
      count: 1,
      deleted: [{ path: '/home/zero/tmp/a.txt', kind: 'file', bytes: 5 }],
      failed: [],
    })
    expect(render(tool, args, value)).toBe(
      [
        '<path>/home/zero/tmp/a.txt</path>',
        '<type>entry</type>',
        '<content>',
        'Deleted 1 entry',
        '</content>',
      ].join('\n'),
    )
    // A removal has no diff; the card names the path and what is gone.
    expect(metaOf(tool, args, value)).toEqual({
      path: '/home/zero/tmp/a.txt',
      count: 1,
      deleted: ['/home/zero/tmp/a.txt'],
      failed: [],
    })
    // The path is gone, so the next guarded write must see it as absent.
    expect(seen).toHaveLength(1)
    expect(seen[0]?.observation).toEqual({ kind: 'absent' })
    expect(seen[0]?.target.displayPath).toBe('res://fs/alpha/abs/home/zero/tmp/a.txt')
    expect(seen[0]?.target.targetKey).toBe('["node-1","/home/zero/tmp/a.txt"]')
  })

  it('sends recursive for a tree and reports children before their parent', async () => {
    const { host, tool } = await serve()
    const node = serveNode(host, (request) =>
      ok(request, {
        path: '/home/zero/tree',
        deleted: [
          { path: '/home/zero/tree/a.txt', kind: 'file', bytes: 1 },
          { path: '/home/zero/tree/sub', kind: 'dir' },
          { path: '/home/zero/tree', kind: 'dir' },
        ],
        count: 3,
        failed: [],
      }),
    )
    await node.welcome

    const args = { file_path: 'res://fs/alpha/abs/home/zero/tree', recursive: true }
    const value = (await tool.execute(args, EXEC)) as { count: number }
    expect(node.requests[0]?.params).toEqual({
      path: '/home/zero/tree',
      recursive: true,
    })
    expect(value.count).toBe(3)
    expect(render(tool, args, value)).toContain('Deleted 3 entries')
  })

  it('reports what stayed and never observes a partly removed tree as absent', async () => {
    const { host, tool, seen } = await serve()
    const node = serveNode(host, (request) =>
      ok(request, {
        path: '/home/zero/tree',
        deleted: [{ path: '/home/zero/tree/a.txt', kind: 'file', bytes: 1 }],
        count: 1,
        failed: [{ path: '/home/zero/tree/locked', reason: 'Permission denied (os error 13)' }],
      }),
    )
    await node.welcome

    const args = { file_path: 'res://fs/alpha/abs/home/zero/tree', recursive: true }
    const value = (await tool.execute(args, EXEC)) as { failed: unknown[] }
    expect(value.failed).toEqual([
      { path: '/home/zero/tree/locked', reason: 'Permission denied (os error 13)' },
    ])
    // The refused entry keeps the requested path, so nothing may claim absence.
    expect(seen).toEqual([])
    expect(render(tool, args, value)).toContain(
      '/home/zero/tree/locked: Permission denied (os error 13)',
    )
  })

  it('deletes an empty directory without the recursive flag', async () => {
    const { host, tool, seen } = await serve()
    const node = serveNode(host, (request) =>
      ok(request, {
        path: '/home/zero/empty',
        deleted: [{ path: '/home/zero/empty', kind: 'dir' }],
        count: 1,
        failed: [],
      }),
    )
    await node.welcome

    const args = { file_path: 'res://fs/alpha/abs/home/zero/empty' }
    const value = (await tool.execute(args, EXEC)) as { deleted: unknown[] }
    expect(node.requests[0]?.params).toEqual({ path: '/home/zero/empty' })
    expect(value.deleted).toEqual([{ path: '/home/zero/empty', kind: 'dir' }])
    // A directory carries no size, and the absence of `bytes` survives the narrow.
    expect(JSON.stringify(value)).not.toContain('bytes')
    expect(seen[0]?.observation).toEqual({ kind: 'absent' })
  })
})

describe('remote delete failures', () => {
  it('maps a missing target to the native FS_NOT_FOUND', async () => {
    const { host, tool, seen } = await serve()
    const node = serveNode(host, (request) =>
      err(request, 'path_invalid', 'no such file on this node: /home/zero/gone.txt', {
        reason: 'not_found',
        path: '/home/zero/gone.txt',
      }),
    )
    await node.welcome

    const call = tool.execute({ file_path: 'res://fs/alpha/abs/home/zero/gone.txt' }, EXEC)
    await expect(call).rejects.toBeInstanceOf(FsError)
    await expect(call).rejects.toMatchObject({
      code: 'FS_NOT_FOUND',
      message: expect.stringContaining('does not exist on this node'),
    })
    // A failed removal observed nothing.
    expect(seen).toEqual([])
  })

  it('keeps a non-empty directory as the node’s own path_invalid', async () => {
    const { host, tool, seen } = await serve()
    const node = serveNode(host, (request) =>
      err(request, 'path_invalid', '/home/zero/tree is not empty; pass recursive', {
        reason: 'not_empty',
        path: '/home/zero/tree',
      }),
    )
    await node.welcome

    const failure = await tool
      .execute({ file_path: 'res://fs/alpha/abs/home/zero/tree' }, EXEC)
      .catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(HarnessError)
    expect(failure).toMatchObject({
      name: 'SigilError',
      code: 'path_invalid',
      data: { reason: 'not_empty' },
    })
    expect(seen).toEqual([])
  })

  it('keeps a tree over the node’s bound as the node’s own path_invalid', async () => {
    const { host, tool } = await serve()
    const node = serveNode(host, (request) =>
      err(request, 'path_invalid', '/home/zero/big holds more entries', {
        reason: 'too_many_entries',
        path: '/home/zero/big',
        limit: 10_000,
      }),
    )
    await node.welcome

    await expect(
      tool.execute({ file_path: 'res://fs/alpha/abs/home/zero/big', recursive: true }, EXEC),
    ).rejects.toMatchObject({
      code: 'path_invalid',
      data: { reason: 'too_many_entries' },
    })
  })

  it('turns a protected refusal into a change request, never a plain denial', async () => {
    const { host, tool, seen } = await serve()
    const node = serveNode(host, (request) =>
      err(request, 'path_denied', 'configuration that grants or approves execution is protected', {
        reason: 'protected_config',
        path: '/home/zero/proj/.weaved.toml',
        hint: 'ask the human to approve or edit this configuration',
      }),
    )
    await node.welcome

    const displayPath = 'res://fs/alpha/abs/home/zero/proj/.weaved.toml'
    // A protected target is a change request: the model must say why it is needed.
    const missing = await tool
      .execute({ file_path: displayPath }, EXEC)
      .catch((error: unknown) => error)
    expect(missing).toBeInstanceOf(HarnessError)
    expect(missing).toMatchObject({
      code: 'reason_required',
      data: { reason: 'reason_required', protected: displayPath, tool: 'delete' },
    })

    // With a reason and no approval service, the change is refused closed — the
    // node's raw protected refusal never reaches the model as a bare denial.
    const failure = await tool
      .execute({ file_path: displayPath, reason: 'remove the stale project config' }, EXEC)
      .catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(HarnessError)
    expect(failure).not.toBeInstanceOf(SigilError)
    expect(failure).toMatchObject({
      name: 'SigilError',
      code: 'path_denied',
      // The node named the canonical path it resolved, so that is the target
      // the refusal and the audit trail carry.
      data: { reason: 'approval_unavailable', target: '/home/zero/proj/.weaved.toml' },
    })
    expect((failure as { cause?: unknown }).cause).toBeInstanceOf(SigilError)
    expect(seen).toEqual([])
  })

  it('refuses a local path before any node hears about it', async () => {
    const { host, tool } = await serve()
    const node = serveNode(host, (request) => ok(request, {}))
    await node.welcome

    await expect(tool.execute({ file_path: '/home/zero/x' }, EXEC)).rejects.toMatchObject({
      code: 'path_invalid',
    })
    await expect(tool.execute({ file_path: '  ' }, EXEC)).rejects.toMatchObject({
      code: 'path_invalid',
    })
    expect(node.requests).toHaveLength(0)
  })

  it('reports an unknown node and a node that went offline', async () => {
    const { host, tool } = await serve()
    await expect(tool.execute({ file_path: 'res://fs/ghost/abs/x' }, EXEC)).rejects.toMatchObject({
      code: 'node_unknown',
    })

    const node = serveNode(host, (request) => ok(request, {}))
    await node.welcome
    node.close()
    await waitFor(() => host.logs.some((line) => line.message.includes('is offline')))

    await expect(tool.execute({ file_path: 'res://fs/alpha/abs/x' }, EXEC)).rejects.toMatchObject({
      code: 'node_offline',
    })
  })

  it('rejects a malformed answer as an upstream fault and never retries', async () => {
    const { host, tool } = await serve()
    const answers: unknown[] = [
      { path: '/home/zero/x', deleted: [], count: 0 },
      {
        path: '/home/zero/x',
        deleted: [{ path: '/home/zero/x', kind: 'socket' }],
        count: 1,
        failed: [],
      },
      {
        path: '/home/zero/x',
        deleted: [{ path: '/home/zero/x', kind: 'file', bytes: 1 }],
        count: 2,
        failed: [],
      },
      { path: '', deleted: [], count: 0, failed: [] },
    ]
    const node = serveNode(host, (request) => ok(request, answers.shift()))
    await node.welcome

    for (const expected of [
      'no failed list',
      'an invalid kind',
      'a count that does not match its entries',
      'no path',
    ]) {
      await expect(
        tool.execute({ file_path: 'res://fs/alpha/abs/home/zero/x' }, EXEC),
      ).rejects.toMatchObject({
        code: 'upstream_error',
        message: expect.stringContaining(expected),
      })
    }
    // Four calls, four requests: a rejected answer is reported, never re-sent.
    expect(node.requests).toHaveLength(4)
  })

  it('cancels a live delete and tells the node exactly once', async () => {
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
    await waitFor(() => node.cancels.length === 1)
    expect(node.cancels[0]).toMatchObject({ id: node.requests[0]?.id, reason: 'cancelled' })
  })
})

describe('remote delete inside a workspace', () => {
  it('sends the workspace with the relative path and keeps the card path', async () => {
    const { host, tool, seen } = await serve()
    const node = serveNode(host, (request) =>
      ok(request, {
        path: '/home/zero/proj/tmp/a.ts',
        deleted: [{ path: '/home/zero/proj/tmp/a.ts', kind: 'file', bytes: 12 }],
        count: 1,
        failed: [],
        workspace: 'proj',
      }),
    )
    await node.welcome

    const args = { file_path: 'res://fs/alpha/ws/proj/tmp/a.ts' }
    const value = (await tool.execute(args, EXEC)) as Record<string, unknown>

    // The relative path and the workspace name travel as themselves.
    expect(node.requests[0]?.params).toEqual({ path: 'tmp/a.ts', workspace: 'proj' })
    // The declared value stays the removal facts: the association is
    // presentation, not a second result.
    expect('workspace' in value).toBe(false)
    expect(value).toEqual({
      path: '/home/zero/proj/tmp/a.ts',
      count: 1,
      deleted: [{ path: '/home/zero/proj/tmp/a.ts', kind: 'file', bytes: 12 }],
      failed: [],
    })
    expect(JSON.stringify(metaOf(tool, args, value))).not.toContain('res://ws/')
    // Identity is the requested form, so a workspace removal cannot satisfy — or
    // be satisfied by — an absolute observation of whatever path it resolved to.
    expect(seen[0]?.target.targetKey).toBe('["node-1","ws","proj","tmp/a.ts"]')
    expect(seen[0]?.target.displayPath).toBe('res://fs/alpha/ws/proj/tmp/a.ts')
  })

  it('refuses a relative path that climbs out before the node hears anything', async () => {
    const { host, tool } = await serve()
    const node = serveNode(host, (request) => ok(request, {}))
    await node.welcome

    for (const file_path of [
      'res://fs/alpha/ws/proj/../escape.md',
      'res://fs/alpha/ws/proj//home/zero/x',
      'res://fs/alpha/ws/proj/C:/work/x',
      'res://fs/alpha/ws/Proj/x',
    ]) {
      await expect(tool.execute({ file_path }, EXEC), file_path).rejects.toMatchObject({
        code: 'path_invalid',
      })
    }
    expect(node.requests).toHaveLength(0)
  })
})
