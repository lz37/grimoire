/**
 * The remote `edit` as the model meets it, over a real socket.
 *
 * The arguments are the native ones — a literal `old_string`, its replacement,
 * and an optional `replace_all` — and every assertion is about what that became
 * on the wire: the frozen `fs.edit` shape always carries `replace_all`
 * materialized (the node has no default for it), the literal texts travel
 * unchanged, and no guard is invented when no policy asked for one.
 *
 * The result side is native again: `path`, whole `before`, whole `after`, no
 * version and no replacement count in the value, the native confirmation
 * sentence, and one result-time hunk per applied change. Failures keep the
 * native taxonomy where it exists — `FS_EDIT_NOT_FOUND`, `FS_AMBIGUOUS_EDIT`,
 * `FS_STALE_VERSION`, `FS_NOT_FOUND` — and stay the node's own code where it
 * does not, because inventing a native code would hide what happened.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { FsError, type FsObservation, type FsTarget } from '@deepseek-ai/dsh-fs'
import type { ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import type { ErrorCode, Request, WeavedToSigil } from '#src/protocol.gen'
import { connectFakeNode, keypair, waitFor, type FakeNode } from '../../support/harness.js'
import { startPlugin, type PluginHost } from '../../support/plugin.js'

const keys = keypair()
const hosts: PluginHost[] = []
const nodes: FakeNode[] = []

/** Every call in these tests is uncancelled unless a test says otherwise. */
const EXEC = { signal: new AbortController().signal } as unknown as ToolRunContext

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

/** One started plugin with one created agent and its remote `edit`. */
async function serve(): Promise<{
  host: PluginHost
  tool: ToolDefinition
  agent: string
  seen: Seen[]
}> {
  const host = await startPlugin({ trusted: [{ name: 'alpha', key: keys.publicKey }] })
  hosts.push(host)
  const agent = host.createAgent('agent-1')
  const tool = host.tool(agent.id, 'edit')
  if (tool === undefined) throw new Error('the agent scope has no edit tool')
  return { host, tool, agent: agent.id, seen: observe(host) }
}

/**
 * Connect one node and answer each `fs.edit` with what `reply` returns.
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
    throw new Error('the edit tool declares no result metadata')
  }
  return tool.output.presentationMeta(args, value as never)
}

afterEach(async () => {
  await Promise.all(hosts.splice(0).map(async (host) => host.close()))
  for (const node of nodes.splice(0)) node.close()
})

describe('remote edit over the wire', () => {
  it('materializes replace_all and reports the native value', async () => {
    const { host, tool, seen } = await serve()
    const before = 'alpha\nbeta\n'
    const after = 'alpha\nBETA\n'
    const node = serveNode(host, (request) =>
      ok(request, { path: '/home/zero/doc.md', version: 'v2', replacements: 1, before, after }),
    )
    await node.welcome

    const args = {
      file_path: 'res://fs/alpha/abs/home/zero/doc.md',
      old_string: 'beta',
      new_string: 'BETA',
    }
    const value = await tool.execute(args, EXEC)

    expect(node.requests).toHaveLength(1)
    const [request] = node.requests
    expect(request.method).toBe('fs.edit')
    // The node has no default for `replace_all`, so the native default is
    // materialized here rather than left out of the request.
    expect(request.params).toEqual({
      path: '/home/zero/doc.md',
      old_string: 'beta',
      new_string: 'BETA',
      replace_all: false,
    })
    expect(request.deadline_ms).toBe(30_000)
    // The version and the replacement count are wire facts, not native value.
    expect(value).toEqual({ path: '/home/zero/doc.md', before, after })
    expect(render(tool, args, value)).toBe(
      'The file /home/zero/doc.md has been updated successfully.',
    )
    const meta = metaOf(tool, args, value) as {
      path: string
      diffs: Array<{ oldText: string | null; newText: string }>
    }
    expect(meta.path).toBe('/home/zero/doc.md')
    // A two-line file is entirely context, so the hunk is the whole diff.
    expect(meta.diffs).toEqual([
      { path: '/home/zero/doc.md', oldText: 'alpha\nbeta', newText: 'alpha\nBETA' },
    ])
    expect(seen).toHaveLength(1)
    expect(seen[0]?.observation).toEqual({ kind: 'present', version: 'v2' })
    expect(seen[0]?.target.displayPath).toBe('res://fs/alpha/abs/home/zero/doc.md')
    expect(seen[0]?.target.targetKey).toBe('["node-1","/home/zero/doc.md"]')
  })

  it('passes replace_all through and reports the all-occurrences wording', async () => {
    const { host, tool } = await serve()
    const before = 'x x x'
    const after = 'y y y'
    const node = serveNode(host, (request) =>
      ok(request, { path: '/home/zero/many.md', version: 'v9', replacements: 3, before, after }),
    )
    await node.welcome

    const args = {
      file_path: 'res://fs/alpha/abs/home/zero/many.md',
      old_string: 'x',
      new_string: 'y',
      replace_all: true,
    }
    const value = await tool.execute(args, EXEC)
    expect(node.requests[0]?.params).toEqual({
      path: '/home/zero/many.md',
      old_string: 'x',
      new_string: 'y',
      replace_all: true,
    })
    expect(render(tool, args, value)).toBe(
      'The file /home/zero/many.md has been updated. All occurrences were successfully replaced.',
    )
  })

  it('sends the literal texts byte-for-byte, CRLF and unicode included', async () => {
    const { host, tool } = await serve()
    const before = 'a\r\n\u00e9\r\n'
    const node = serveNode(host, (request) =>
      ok(request, {
        path: '/home/zero/crlf.txt',
        version: 'v1',
        replacements: 1,
        before,
        after: 'a\r\n\u00c9\r\n',
      }),
    )
    await node.welcome

    await tool.execute(
      {
        file_path: 'res://fs/alpha/abs/home/zero/crlf.txt',
        old_string: '\u00e9\r\n',
        new_string: '\u00c9\r\n',
      },
      EXEC,
    )
    // No newline normalization and no fuzzy matching on the way out.
    expect(node.requests[0]?.params).toEqual({
      path: '/home/zero/crlf.txt',
      old_string: '\u00e9\r\n',
      new_string: '\u00c9\r\n',
      replace_all: false,
    })
  })

  it('refuses an impossible literal before any node hears about it', async () => {
    const { host, tool, seen } = await serve()
    const node = serveNode(host, (request) => ok(request, {}))
    await node.welcome

    const path = 'res://fs/alpha/abs/home/zero/doc.md'
    await expect(
      tool.execute({ file_path: path, old_string: '', new_string: 'x' }, EXEC),
    ).rejects.toMatchObject({ code: 'bad_frame', message: expect.stringContaining('old_string') })
    await expect(
      tool.execute({ file_path: path, old_string: 'same', new_string: 'same' }, EXEC),
    ).rejects.toMatchObject({ code: 'bad_frame', message: expect.stringContaining('must differ') })
    await expect(
      tool.execute({ file_path: '  ', old_string: 'a', new_string: 'b' }, EXEC),
    ).rejects.toMatchObject({ code: 'path_invalid' })
    expect(node.requests).toHaveLength(0)
    expect(seen).toEqual([])
  })
})

describe('remote edit failures', () => {
  it('maps a zero-match literal to FS_EDIT_NOT_FOUND', async () => {
    const { host, tool, seen } = await serve()
    const node = serveNode(host, (request) =>
      err(request, 'edit_no_match', 'old_string was not found in "/home/zero/doc.md"', {
        reason: 'edit_no_match',
        path: '/home/zero/doc.md',
        old_string_bytes: 4,
      }),
    )
    await node.welcome

    const call = tool.execute(
      { file_path: 'res://fs/alpha/abs/home/zero/doc.md', old_string: 'beta', new_string: 'x' },
      EXEC,
    )
    await expect(call).rejects.toBeInstanceOf(FsError)
    await expect(call).rejects.toMatchObject({
      code: 'FS_EDIT_NOT_FOUND',
      message: expect.stringContaining('not found'),
    })
    expect(seen).toEqual([])
  })

  it('maps multiple matches to FS_AMBIGUOUS_EDIT', async () => {
    const { host, tool } = await serve()
    const node = serveNode(host, (request) =>
      err(
        request,
        'edit_ambiguous',
        'old_string matched 3 times in "/home/zero/doc.md"; provide a more specific old_string or set replace_all to true',
        { reason: 'edit_ambiguous', path: '/home/zero/doc.md', matches: 3, old_string_bytes: 1 },
      ),
    )
    await node.welcome

    await expect(
      tool.execute(
        { file_path: 'res://fs/alpha/abs/home/zero/doc.md', old_string: 'x', new_string: 'y' },
        EXEC,
      ),
    ).rejects.toMatchObject({ code: 'FS_AMBIGUOUS_EDIT' })
  })

  it('maps a stale guard to FS_STALE_VERSION', async () => {
    const { host, tool } = await serve()
    const node = serveNode(host, (request) =>
      err(
        request,
        'precondition_failed',
        'cannot edit "/home/zero/doc.md": file changed since it was read',
        {
          reason: 'stale_version',
          path: '/home/zero/doc.md',
          expected_version: 'v1',
          observed_version: 'v2',
        },
      ),
    )
    await node.welcome

    const call = tool.execute(
      { file_path: 'res://fs/alpha/abs/home/zero/doc.md', old_string: 'a', new_string: 'b' },
      EXEC,
    )
    await expect(call).rejects.toBeInstanceOf(FsError)
    await expect(call).rejects.toMatchObject({
      code: 'FS_STALE_VERSION',
      message: expect.stringContaining('re-read the file, then retry'),
    })
  })

  it('maps an unguarded missing file to FS_NOT_FOUND', async () => {
    const { host, tool, seen } = await serve()
    const node = serveNode(host, (request) =>
      err(request, 'path_invalid', 'no such file on this node: /home/zero/ghost.md', {
        reason: 'not_found',
        path: '/home/zero/ghost.md',
        attempted: ['/home/zero/ghost.md'],
      }),
    )
    await node.welcome

    const call = tool.execute(
      { file_path: 'res://fs/alpha/abs/home/zero/ghost.md', old_string: 'a', new_string: 'b' },
      EXEC,
    )
    await expect(call).rejects.toBeInstanceOf(FsError)
    await expect(call).rejects.toMatchObject({ code: 'FS_NOT_FOUND' })
    // An edit that never ran observed nothing about the file's contents.
    expect(seen).toEqual([])
  })

  it('does not mistake a non-UTF-8 refusal for a missing file', async () => {
    const { host, tool } = await serve()
    const node = serveNode(host, (request) =>
      err(request, 'path_invalid', 'cannot read "/home/zero/bin": not valid UTF-8', {
        reason: 'illegal_on_target',
        detail: 'not_utf8',
        path: '/home/zero/bin',
      }),
    )
    await node.welcome

    // The discriminator is `data.reason`, so another `path_invalid` reason keeps
    // the node's own code instead of becoming a missing-file error.
    await expect(
      tool.execute(
        { file_path: 'res://fs/alpha/abs/home/zero/bin', old_string: 'a', new_string: 'b' },
        EXEC,
      ),
    ).rejects.toMatchObject({ code: 'path_invalid' })
  })

  it('refuses a local path and reports an unknown node', async () => {
    const { host, tool } = await serve()
    const node = serveNode(host, (request) => ok(request, {}))
    await node.welcome

    await expect(
      tool.execute({ file_path: '/home/zero/doc.md', old_string: 'a', new_string: 'b' }, EXEC),
    ).rejects.toMatchObject({ code: 'path_invalid' })
    await expect(
      tool.execute(
        { file_path: 'res://fs/ghost/abs/doc.md', old_string: 'a', new_string: 'b' },
        EXEC,
      ),
    ).rejects.toMatchObject({ code: 'node_unknown' })
    expect(node.requests).toHaveLength(0)
  })

  it('reports a node that went offline', async () => {
    const { host, tool } = await serve()
    const node = serveNode(host, (request) => ok(request, {}))
    await node.welcome
    node.close()
    await waitFor(() => host.logs.some((line) => line.message.includes('is offline')))

    await expect(
      tool.execute(
        { file_path: 'res://fs/alpha/abs/doc.md', old_string: 'a', new_string: 'b' },
        EXEC,
      ),
    ).rejects.toMatchObject({ code: 'node_offline' })
  })

  it('rejects a malformed answer as an upstream fault and never retries', async () => {
    const { host, tool } = await serve()
    const answers: unknown[] = [
      { path: '/home/zero/doc.md', version: 'v1', replacements: 0, before: 'a', after: 'b' },
      { path: '/home/zero/doc.md', version: 'v1', replacements: '2', before: 'a', after: 'b' },
      { path: '/home/zero/doc.md', version: 'v1', replacements: 1, after: 'b' },
    ]
    const node = serveNode(host, (request) => ok(request, answers.shift()))
    await node.welcome

    for (const expected of [
      'an invalid replacements count',
      'an invalid replacements count',
      'no before',
    ]) {
      await expect(
        tool.execute(
          { file_path: 'res://fs/alpha/abs/home/zero/doc.md', old_string: 'a', new_string: 'b' },
          EXEC,
        ),
      ).rejects.toMatchObject({
        code: 'upstream_error',
        message: expect.stringContaining(expected),
      })
    }
    expect(node.requests).toHaveLength(3)
  })
})

describe('remote edit inside a workspace', () => {
  it('sends the workspace with the relative path and keeps the native diff path', async () => {
    const { host, tool, seen } = await serve()
    const node = serveNode(host, (request) =>
      ok(request, {
        path: '/home/zero/proj/src/doc.md',
        version: 'v2',
        replacements: 1,
        before: 'alpha',
        after: 'beta',
        workspace: 'proj',
      }),
    )
    await node.welcome

    const args = {
      file_path: 'res://fs/alpha/ws/proj/src/doc.md',
      old_string: 'alpha',
      new_string: 'beta',
    }
    const value = (await tool.execute(args, EXEC)) as Record<string, unknown>

    expect(node.requests[0]?.params).toEqual({
      path: 'src/doc.md',
      workspace: 'proj',
      old_string: 'alpha',
      new_string: 'beta',
      replace_all: false,
    })
    // The declared value stays the native three fields; the association is what
    // the node said about the path, not part of the edit result.
    expect('workspace' in value).toBe(false)
    expect(value).toEqual({
      path: '/home/zero/proj/src/doc.md',
      before: 'alpha',
      after: 'beta',
    })
    // The hunk names the file the node rewrote, never the ws address.
    const meta = tool.output.presentationMeta?.(args, value as never)
    expect(JSON.stringify(meta)).toContain('/home/zero/proj/src/doc.md')
    expect(JSON.stringify(meta)).not.toContain('res://ws/')
    // Identity is the requested form, so this edit is its own observation.
    expect(seen[0]?.target.targetKey).toBe('["node-1","ws","proj","src/doc.md"]')
    expect(seen[0]?.target.displayPath).toBe('res://fs/alpha/ws/proj/src/doc.md')
  })

  it('refuses a relative path that climbs out before the node hears anything', async () => {
    const { host, tool } = await serve()
    const node = serveNode(host, (request) =>
      ok(request, {
        path: '/home/zero/x',
        version: 'v1',
        replacements: 1,
        before: 'a',
        after: 'b',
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
        tool.execute({ file_path, old_string: 'a', new_string: 'b' }, EXEC),
        file_path,
      ).rejects.toMatchObject({ code: 'path_invalid' })
    }
    expect(node.requests).toHaveLength(0)
  })
})
