/**
 * The remote `write` as the model meets it, over a real socket.
 *
 * Every assertion here is about something that actually crossed the wire: which
 * method was called, which target-native path and which exact content travelled,
 * and whether a guard was sent. The result side is checked against the native
 * value shape — `operation` spelled `create`/`update`, whole `before`/`after`
 * texts, no version in the value — and against the native card: the `Created` /
 * `Updated` envelope and one result-time hunk per applied change.
 *
 * The failures matter as much as the successes. A guarded write that lost its
 * no-clobber race must reach the model as `FS_NOT_OBSERVED`, a stale guard as
 * `FS_STALE_VERSION`, and a wire failure with no native counterpart must stay
 * the node's own code rather than being folded into one of those. A path that is
 * not a `res://fs` resource is refused before the node hears anything, and no
 * failure is ever retried: a write whose answer was lost may have landed.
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

/** One started plugin with one created agent and its remote `write`. */
async function serve(): Promise<{
  host: PluginHost
  tool: ToolDefinition
  agent: string
  seen: Seen[]
}> {
  const host = await startPlugin({ trusted: TRUSTED })
  hosts.push(host)
  const agent = host.createAgent('agent-1')
  const tool = host.tool(agent.id, 'write')
  if (tool === undefined) throw new Error('the agent scope has no write tool')
  return { host, tool, agent: agent.id, seen: observe(host) }
}

/**
 * Connect one node and answer each `fs.write` with what `reply` returns.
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
    throw new Error('the write tool declares no result metadata')
  }
  return tool.output.presentationMeta(args, value as never)
}

afterEach(async () => {
  await Promise.all(hosts.splice(0).map(async (host) => host.close()))
  for (const node of nodes.splice(0)) node.close()
})

describe('remote write over the wire', () => {
  it('sends one fs.write with the exact content and reports the native value', async () => {
    const { host, tool, seen } = await serve()
    const content = 'h\u00e9llo\nworld\n'
    const node = serveNode(host, (request) =>
      ok(request, {
        path: '/home/zero/new.md',
        operation: 'created',
        version: 'v1-12-99-1-1',
        before: null,
        after: content,
      }),
    )
    await node.welcome

    const args = { file_path: 'res://fs/alpha/abs/home/zero/new.md', content }
    const value = await tool.execute(args, EXEC)

    expect(node.requests).toHaveLength(1)
    const [request] = node.requests
    expect(request.method).toBe('fs.write')
    // No policy listener is installed on this host, so no precondition travels:
    // the node's own create-or-overwrite behavior is preserved, not invented.
    expect(request.params).toEqual({ path: '/home/zero/new.md', content })
    expect(request.deadline_ms).toBe(30_000)
    expect(value).toEqual({
      path: '/home/zero/new.md',
      operation: 'create',
      before: null,
      after: content,
    })
    expect(render(tool, args, value)).toBe(
      [
        '<path>/home/zero/new.md</path>',
        '<type>file</type>',
        '<content>',
        'Created file',
        '</content>',
      ].join('\n'),
    )
    // A create has no before-image, so the card carries no hunk — and the
    // operation field is what distinguishes that from an unchanged overwrite.
    expect(metaOf(tool, args, value)).toEqual({
      operation: 'create',
      path: '/home/zero/new.md',
      diffs: [],
    })
    // The produced version becomes the authoritative observation.
    expect(seen).toHaveLength(1)
    expect(seen[0]?.observation).toEqual({ kind: 'present', version: 'v1-12-99-1-1' })
    expect(seen[0]?.target.displayPath).toBe('res://fs/alpha/abs/home/zero/new.md')
    expect(seen[0]?.target.targetKey).toBe('["node-1","/home/zero/new.md"]')
  })

  it('reports an overwrite as update with a whole-before contextual hunk', async () => {
    const { host, tool } = await serve()
    const lines = ['one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten']
    const before = lines.join('\n')
    const after = lines.map((line) => (line === 'five' ? 'FIVE' : line)).join('\n')
    const node = serveNode(host, (request) =>
      ok(request, {
        path: '/home/zero/doc.md',
        operation: 'updated',
        version: 'v2',
        before,
        after,
      }),
    )
    await node.welcome

    const args = { file_path: 'res://fs/alpha/abs/home/zero/doc.md', content: after }
    const value = (await tool.execute(args, EXEC)) as { operation: string; before: string }
    expect(value.operation).toBe('update')
    expect(value.before).toBe(before)
    expect(render(tool, args, value)).toContain('Updated file')

    const meta = metaOf(tool, args, value) as {
      operation: string
      diffs: Array<{ path: string; oldText: string | null; newText: string }>
    }
    expect(meta.operation).toBe('update')
    // Three context lines on each side of the applied hunk, the native shape.
    expect(meta.diffs).toEqual([
      {
        path: '/home/zero/doc.md',
        oldText: ['two', 'three', 'four', 'five', 'six', 'seven', 'eight'].join('\n'),
        newText: ['two', 'three', 'four', 'FIVE', 'six', 'seven', 'eight'].join('\n'),
      },
    ])
  })

  it('sends CRLF content byte-for-byte', async () => {
    const { host, tool } = await serve()
    const content = 'a\r\nb\r\n'
    const node = serveNode(host, (request) =>
      ok(request, {
        path: '/home/zero/crlf.txt',
        operation: 'created',
        version: 'v1',
        before: null,
        after: content,
      }),
    )
    await node.welcome

    await tool.execute({ file_path: 'res://fs/alpha/abs/home/zero/crlf.txt', content }, EXEC)
    // No newline normalization on the way out: the node owns the bytes.
    expect(node.requests[0]?.params).toEqual({ path: '/home/zero/crlf.txt', content })
  })

  it('writes an empty content string instead of refusing it', async () => {
    const { host, tool } = await serve()
    const node = serveNode(host, (request) =>
      ok(request, {
        path: '/home/zero/empty.txt',
        operation: 'created',
        version: 'v1',
        before: null,
        after: '',
      }),
    )
    await node.welcome

    const value = (await tool.execute(
      { file_path: 'res://fs/alpha/abs/home/zero/empty.txt', content: '' },
      EXEC,
    )) as { after: string }
    expect(node.requests[0]?.params).toEqual({ path: '/home/zero/empty.txt', content: '' })
    expect(value.after).toBe('')
  })
})

describe('remote write failures', () => {
  it('maps a lost no-clobber race to FS_NOT_OBSERVED', async () => {
    const { host, tool, seen } = await serve()
    const node = serveNode(host, (request) =>
      err(request, 'precondition_failed', 'target exists', {
        reason: 'already_exists',
        path: '/home/zero/doc.md',
      }),
    )
    await node.welcome

    const call = tool.execute(
      { file_path: 'res://fs/alpha/abs/home/zero/doc.md', content: 'x' },
      EXEC,
    )
    await expect(call).rejects.toBeInstanceOf(FsError)
    await expect(call).rejects.toMatchObject({
      code: 'FS_NOT_OBSERVED',
      message: expect.stringContaining('read the file, then retry'),
    })
    // A failed write observed nothing.
    expect(seen).toEqual([])
  })

  it('maps a stale guard to FS_STALE_VERSION', async () => {
    const { host, tool, seen } = await serve()
    const node = serveNode(host, (request) =>
      err(request, 'precondition_failed', 'cannot write: file changed since it was read', {
        reason: 'stale_version',
        path: '/home/zero/doc.md',
        expected_version: 'v1',
        observed_version: 'v2',
      }),
    )
    await node.welcome

    const call = tool.execute(
      { file_path: 'res://fs/alpha/abs/home/zero/doc.md', content: 'x' },
      EXEC,
    )
    await expect(call).rejects.toBeInstanceOf(FsError)
    await expect(call).rejects.toMatchObject({
      code: 'FS_STALE_VERSION',
      message: expect.stringContaining('re-read the file, then retry'),
    })
    expect(seen).toEqual([])
  })

  it('keeps a wire failure that has no native counterpart unchanged', async () => {
    const { host, tool, seen } = await serve()
    const node = serveNode(host, (request) =>
      err(request, 'path_invalid', '/srv is outside deny_roots', { reason: 'deny_root' }),
    )
    await node.welcome

    // The Agent boundary retags the SDK failure as a dsh `HarnessError` without
    // losing what the node said, and keeps the SDK error as the cause.
    const failure = await tool
      .execute({ file_path: 'res://fs/alpha/abs/srv/x', content: 'x' }, EXEC)
      .catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(HarnessError)
    expect(failure).not.toBeInstanceOf(SigilError)
    expect(failure).toMatchObject({
      name: 'SigilError',
      code: 'path_invalid',
      data: { reason: 'deny_root' },
    })
    expect((failure as HarnessError).message).toBe('path_invalid: /srv is outside deny_roots')
    expect((failure as { cause?: unknown }).cause).toBeInstanceOf(SigilError)
    // A path refusal says nothing about presence, so nothing is observed.
    expect(seen).toEqual([])
  })

  it('keeps a missing parent directory as the node’s own path_invalid', async () => {
    const { host, tool } = await serve()
    const node = serveNode(host, (request) =>
      err(request, 'path_invalid', 'no such file on this node: /nope/x', {
        reason: 'not_found',
        path: '/nope/x',
      }),
    )
    await node.welcome

    await expect(
      tool.execute({ file_path: 'res://fs/alpha/abs/nope/x', content: 'x' }, EXEC),
    ).rejects.toMatchObject({ code: 'path_invalid' })
  })

  it('refuses a local path before any node hears about it', async () => {
    const { host, tool } = await serve()
    const node = serveNode(host, (request) => ok(request, {}))
    await node.welcome

    await expect(
      tool.execute({ file_path: '/home/zero/x', content: 'x' }, EXEC),
    ).rejects.toMatchObject({ code: 'path_invalid' })
    await expect(tool.execute({ file_path: '  ', content: 'x' }, EXEC)).rejects.toMatchObject({
      code: 'path_invalid',
    })
    expect(node.requests).toHaveLength(0)
  })

  it('reports an unknown node and a node that went offline', async () => {
    const { host, tool } = await serve()
    await expect(
      tool.execute({ file_path: 'res://fs/ghost/abs/x', content: 'x' }, EXEC),
    ).rejects.toMatchObject({ code: 'node_unknown' })

    const node = serveNode(host, (request) => ok(request, {}))
    await node.welcome
    node.close()
    await waitFor(() => host.logs.some((line) => line.message.includes('is offline')))

    await expect(
      tool.execute({ file_path: 'res://fs/alpha/abs/x', content: 'x' }, EXEC),
    ).rejects.toMatchObject({ code: 'node_offline' })
  })

  it('rejects a malformed answer as an upstream fault and never retries', async () => {
    const { host, tool } = await serve()
    const answers: unknown[] = [
      { path: '/home/zero/x', operation: 'wrote', version: 'v1', before: null, after: '' },
      { path: '/home/zero/x', operation: 'created', version: '', before: null, after: '' },
      { path: '/home/zero/x', operation: 'created', version: 'v1', before: 7, after: '' },
      { path: '/home/zero/x', operation: 'created', version: 'v1', before: null },
    ]
    const node = serveNode(host, (request) => ok(request, answers.shift()))
    await node.welcome

    for (const expected of [
      'an invalid operation',
      'no version',
      'an invalid before',
      'no after',
    ]) {
      await expect(
        tool.execute({ file_path: 'res://fs/alpha/abs/home/zero/x', content: 'x' }, EXEC),
      ).rejects.toMatchObject({
        code: 'upstream_error',
        message: expect.stringContaining(expected),
      })
    }
    // Four calls, four requests: a rejected answer is reported, never re-sent.
    expect(node.requests).toHaveLength(4)
  })

  it('cancels a live write and tells the node exactly once', async () => {
    const { host, tool } = await serve()
    const node = serveNode(host, () => undefined)
    await node.welcome

    const controller = new AbortController()
    const call = tool.execute({ file_path: 'res://fs/alpha/abs/home/zero/slow.md', content: 'x' }, {
      signal: controller.signal,
    } as ToolRunContext)
    await waitFor(() => node.requests.length === 1)
    controller.abort()

    await expect(call).rejects.toMatchObject({ code: 'cancelled' })
    await waitFor(() => node.cancels.length === 1)
    expect(node.cancels[0]).toMatchObject({ id: node.requests[0]?.id, reason: 'cancelled' })
  })

  it('carries the agent label for audit without changing the node’s behavior', async () => {
    const { host, tool, agent } = await serve()
    const node = serveNode(host, (request) =>
      ok(request, {
        path: '/home/zero/x',
        operation: 'created',
        version: 'v1',
        before: null,
        after: '',
      }),
    )
    await node.welcome

    await tool.execute({ file_path: 'res://fs/alpha/abs/home/zero/x', content: '' }, {
      signal: new AbortController().signal,
      agent: { id: agent },
    } as unknown as ToolRunContext)
    expect(node.requests[0]?.agent).toBe(agent)
  })
})

describe('remote write inside a workspace', () => {
  it('sends the workspace with the relative path and keeps the native card path', async () => {
    const { host, tool, seen } = await serve()
    const content = 'alpha\n'
    const node = serveNode(host, (request) =>
      ok(request, {
        path: '/home/zero/proj/src/a.ts',
        operation: 'updated',
        version: 'v2',
        before: 'old\n',
        after: content,
        workspace: 'proj',
      }),
    )
    await node.welcome

    const args = { file_path: 'res://fs/alpha/ws/proj/src/a.ts', content }
    const value = (await tool.execute(args, EXEC)) as Record<string, unknown>

    // The relative path and the workspace name travel as themselves.
    expect(node.requests[0]?.params).toEqual({ path: 'src/a.ts', workspace: 'proj', content })
    // The declared value stays the native four fields: the node's association is
    // presentation, not a second result.
    expect('workspace' in value).toBe(false)
    expect(value).toEqual({
      path: '/home/zero/proj/src/a.ts',
      operation: 'update',
      before: 'old\n',
      after: content,
    })
    // The diff card names the file the node touched, never the ws address.
    const meta = metaOf(tool, args, value)
    expect(meta).toMatchObject({ path: '/home/zero/proj/src/a.ts' })
    expect(JSON.stringify(meta)).not.toContain('res://ws/')
    // Identity is the requested form, so a workspace write cannot satisfy — or be
    // satisfied by — an absolute read of whatever path it resolved to.
    expect(seen[0]?.target.targetKey).toBe('["node-1","ws","proj","src/a.ts"]')
    expect(seen[0]?.target.displayPath).toBe('res://fs/alpha/ws/proj/src/a.ts')
  })

  it('refuses a relative path that climbs out before the node hears anything', async () => {
    const { host, tool } = await serve()
    const node = serveNode(host, (request) =>
      ok(request, {
        path: '/home/zero/x',
        operation: 'created',
        version: 'v1',
        before: null,
        after: 'x',
      }),
    )
    await node.welcome

    for (const file_path of [
      'res://fs/alpha/ws/proj/../escape.md',
      'res://fs/alpha/ws/proj//home/zero/x',
      'res://fs/alpha/ws/proj/C:/work/x',
      'res://fs/alpha/ws/Proj/x',
    ]) {
      await expect(
        tool.execute({ file_path, content: 'x' }, EXEC),
        file_path,
      ).rejects.toMatchObject({ code: 'path_invalid' })
    }
    expect(node.requests).toHaveLength(0)
  })
})
