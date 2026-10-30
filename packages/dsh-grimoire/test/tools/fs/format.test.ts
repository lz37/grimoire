/**
 * Format-on-write as the model and the node meet it.
 *
 * The contract has two halves and both are asserted here. With the option off, the
 * mutation is exactly the request it always was — no `format` field on the wire, no
 * formatting field in the value — so a deployment that never asked for this keeps
 * byte-identical behaviour. With it on, the request asks, the node answers with the
 * final bytes and one report, and the model reads a short line saying what happened.
 *
 * The failure case is the load-bearing one: a formatter that failed leaves the bytes
 * the model wrote on disk, so the result must still show `after` as those bytes and
 * must say they were written without formatting. Nothing in this path may turn a
 * successful write into a failed one.
 */
import { afterEach, describe, expect, it } from 'vitest'
import type { ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { Request, WeavedToSigil } from '#src/protocol.gen'
import { connectFakeNode, keypair, type FakeNode } from '../../support/harness.js'
import { startPlugin, type PluginHost } from '../../support/plugin.js'

const keys = keypair()
const hosts: PluginHost[] = []
const nodes: FakeNode[] = []
const EXEC = { signal: new AbortController().signal } as unknown as ToolRunContext
const TRUSTED = [{ name: 'alpha', key: keys.publicKey }]

/**
 * One started plugin with one created agent and one remote mutation tool.
 * @param name - `write` or `edit`.
 * @param formatOnWrite - whether this deployment asks for formatting.
 * @returns the host, the resolved tool, and its agent id.
 */
async function serve(
  name: 'write' | 'edit',
  formatOnWrite?: boolean,
): Promise<{ host: PluginHost; tool: ToolDefinition; agent: string }> {
  const host = await startPlugin({
    trusted: TRUSTED,
    ...(formatOnWrite === undefined ? {} : { lsp: { formatOnWrite } }),
  })
  hosts.push(host)
  const agent = host.createAgent('agent-1')
  const tool = host.tool(agent.id, name)
  if (tool === undefined) throw new Error(`the agent scope has no ${name} tool`)
  return { host, tool, agent: agent.id }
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

const WRITE_ARGS = { file_path: 'res://fs/alpha/abs/home/zero/a.ts', content: 'let x=1\n' }
const EDIT_ARGS = {
  file_path: 'res://fs/alpha/abs/home/zero/a.ts',
  old_string: 'let x=1',
  new_string: 'let x=2',
}

describe('format-on-write is off unless the deployment turns it on', () => {
  it('sends no format field and reports none for a write', async () => {
    const { host, tool } = await serve('write')
    const node = serveNode(host, (request) =>
      ok(request, {
        path: '/home/zero/a.ts',
        operation: 'created',
        version: 'v1',
        before: null,
        after: WRITE_ARGS.content,
      }),
    )
    await node.welcome

    const value = await tool.execute(WRITE_ARGS, EXEC)
    expect(node.requests[0]?.params).toEqual({
      path: '/home/zero/a.ts',
      content: WRITE_ARGS.content,
    })
    expect(value).not.toHaveProperty('format')
    expect(render(tool, WRITE_ARGS, value)).not.toContain('Formatting:')
  })

  it('sends no format field and reports none for an edit', async () => {
    const { host, tool } = await serve('edit')
    const node = serveNode(host, (request) =>
      ok(request, {
        path: '/home/zero/a.ts',
        version: 'v2',
        replacements: 1,
        before: 'let x=1\n',
        after: 'let x=2\n',
      }),
    )
    await node.welcome

    const value = await tool.execute(EDIT_ARGS, EXEC)
    expect(node.requests[0]?.params).toEqual({
      path: '/home/zero/a.ts',
      old_string: 'let x=1',
      new_string: 'let x=2',
      replace_all: false,
    })
    expect(value).not.toHaveProperty('format')
  })
})

describe('format-on-write asks, and reports what came back', () => {
  it('reports the formatted bytes and names the server on a create', async () => {
    const { host, tool } = await serve('write', true)
    const formatted = 'let x = 1;\n'
    const node = serveNode(host, (request) =>
      ok(request, {
        path: '/home/zero/a.ts',
        operation: 'created',
        version: 'v2',
        before: null,
        after: formatted,
        format: { server: 'typescript-language-server', status: 'formatted' },
      }),
    )
    await node.welcome

    const value = (await tool.execute(WRITE_ARGS, EXEC)) as {
      after: string
      format?: string
    }
    expect(node.requests[0]?.params).toEqual({
      path: '/home/zero/a.ts',
      content: WRITE_ARGS.content,
      format: true,
    })
    // The node's `after` is the final file, so the model never sees the pre-format
    // bytes as the result of its write.
    expect(value.after).toBe(formatted)
    expect(value.format).toBe(
      'Formatting: typescript-language-server formatted this file before it was saved.',
    )
    const text = render(tool, WRITE_ARGS, value)
    expect(text).toContain('Created file')
    expect(text).toContain('Formatting: typescript-language-server formatted this file')
  })

  it('reports an unchanged pass without touching the bytes', async () => {
    const { host, tool } = await serve('edit', true)
    const node = serveNode(host, (request) =>
      ok(request, {
        path: '/home/zero/a.ts',
        version: 'v2',
        replacements: 1,
        before: 'let x=1\n',
        after: 'let x=2\n',
        format: { server: 'rust-analyzer', status: 'unchanged' },
      }),
    )
    await node.welcome

    const value = (await tool.execute(EDIT_ARGS, EXEC)) as { after: string; format?: string }
    expect(node.requests[0]?.params).toEqual({
      path: '/home/zero/a.ts',
      old_string: 'let x=1',
      new_string: 'let x=2',
      replace_all: false,
      format: true,
    })
    expect(value.after).toBe('let x=2\n')
    expect(value.format).toBe('Formatting: rust-analyzer left this file unchanged.')
    expect(render(tool, EDIT_ARGS, value)).toContain('left this file unchanged')
  })

  it('keeps the written bytes and says so when the formatter failed', async () => {
    const { host, tool } = await serve('write', true)
    const node = serveNode(host, (request) =>
      ok(request, {
        path: '/home/zero/a.ts',
        operation: 'updated',
        version: 'v2',
        before: null,
        after: WRITE_ARGS.content,
        format: {
          server: 'rust-analyzer',
          status: 'failed',
          error: { code: 'upstream_error', message: 'the formatter crashed' },
        },
      }),
    )
    await node.welcome

    const value = (await tool.execute(WRITE_ARGS, EXEC)) as { after: string; format?: string }
    // The write succeeded: its own bytes are the result, not the formatter's absence.
    expect(value.after).toBe(WRITE_ARGS.content)
    expect(value.format).toBe(
      'Formatting: rust-analyzer could not format this file (upstream_error: the formatter crashed). The file was written as provided, without formatting.',
    )
    expect(render(tool, WRITE_ARGS, value)).toContain('without formatting')
  })

  it('drops a malformed report instead of refusing the successful mutation', async () => {
    const { host, tool } = await serve('write', true)
    const node = serveNode(host, (request) =>
      ok(request, {
        path: '/home/zero/a.ts',
        operation: 'created',
        version: 'v1',
        before: null,
        after: WRITE_ARGS.content,
        // No server name and an unknown status: not a report this side can read.
        format: { status: 'formatted' },
      }),
    )
    await node.welcome

    const value = (await tool.execute(WRITE_ARGS, EXEC)) as Record<string, unknown>
    expect(value).not.toHaveProperty('format')
    expect(value.after).toBe(WRITE_ARGS.content)
  })

  it('omits the field when the node found no formatter', async () => {
    const { host, tool } = await serve('write', true)
    const node = serveNode(host, (request) =>
      ok(request, {
        path: '/home/zero/a.ts',
        operation: 'created',
        version: 'v1',
        before: null,
        after: WRITE_ARGS.content,
      }),
    )
    await node.welcome

    const value = (await tool.execute(WRITE_ARGS, EXEC)) as Record<string, unknown>
    expect(value).not.toHaveProperty('format')
    expect(render(tool, WRITE_ARGS, value)).not.toContain('Formatting:')
  })
})
