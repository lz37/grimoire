import { connectFakeNode, keypair } from 'sigil/testing'
import { afterEach, describe, expect, it } from 'vitest'

import { startPlugin } from '../support/plugin.js'

import type { ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { Request, WeavedToSigil } from 'sigil'
import type { FakeNode } from 'sigil/testing'

import type { PluginHost } from '../support/plugin.js'

const keys = keypair()
const hosts: PluginHost[] = []
const nodes: FakeNode[] = []

const ROOT = '/home/zero/app'
const RULE = 'the rule from the node'

/** Answer one request with a successful result. */
function ok(request: Request, result: unknown): WeavedToSigil {
  return { type: 'response', id: request.id, ok: true, result }
}

/** The node's answers: one workspace, one rule, no skills. */
const reply = (request: Request): WeavedToSigil => {
  const params = request.params
  const readPath =
    typeof params === 'object' &&
    params !== null &&
    'path' in params &&
    typeof params.path === 'string'
      ? params.path
      : ''
  if (request.method === 'workspace.open') {
    return ok(request, { name: 'proj', path: ROOT, status: 'stopped', lsp: [], mcp: [] })
  }
  // The open reads the decorate projection after its start pass; this
  // workspace has no service to start.
  if (request.method === 'workspace.status') {
    return ok(request, { name: 'proj', path: ROOT, status: 'stopped', lsp: [], mcp: [] })
  }
  // An open starts the workspace's configured MCP servers; this node has none.
  if (request.method === 'mcp.start') {
    return ok(request, { workspace: 'proj', servers: [] })
  }
  if (request.method === 'fs.read') {
    return ok(request, {
      path: `${ROOT}/${readPath}`,
      text: RULE,
      first_line: 1,
      last_line: 1,
      total_lines: 1,
      truncated: false,
      version: 'v1',
      resolved_as: 'literal',
    })
  }
  // `search.glob` for the nested rules and the skills root: both directories
  // simply do not exist on this workspace.
  return {
    type: 'response',
    id: request.id,
    ok: false,
    error: {
      code: 'path_invalid',
      message: 'no such file on this node',
      data: { reason: 'not_found' },
    },
  }
}

afterEach(async () => {
  for (const node of nodes.splice(0)) node.close()
  for (const host of hosts.splice(0)) await host.close()
})

/** One started plugin, one agent, and the `ws_open` tool it resolves. */
async function serve(): Promise<{
  host: PluginHost
  agent: ReturnType<PluginHost['createAgent']>
  tool: ToolDefinition
  node: FakeNode
}> {
  const host = await startPlugin({ trusted: [{ name: 'alpha', key: keys.publicKey }] })
  hosts.push(host)
  const agent = host.createAgent('agent-1')
  const tool = host.tool(agent.id, 'ws_open')
  if (tool === undefined) throw new Error('the agent scope has no ws_open tool')
  const holder: { node?: FakeNode } = {}
  const node = connectFakeNode({
    url: host.url,
    keys,
    answer: (request) => holder.node?.send(reply(request)),
  })
  holder.node = node
  nodes.push(node)
  await node.welcome
  return { host, agent, tool, node }
}

/** The canonical outcome every adapter tool returns. */
interface Canonical {
  readonly value: unknown
  readonly content: readonly { readonly type: 'text'; readonly text: string }[]
  readonly isError: boolean
}

/**
 * One open, with the agent identity the push keys on, answering its push block.
 *
 * The block is the second content part: the first is the workspace summary the
 * tool always returns, and the push is appended after it only when this Agent
 * still needs to be told. An empty string therefore means "already delivered".
 */
async function open(tool: ToolDefinition): Promise<string> {
  const exec = {
    signal: new AbortController().signal,
    agent: { id: 'agent-1' },
  } as unknown as ToolRunContext
  const outcome = (await tool.execute({ target: 'node:alpha', path: ROOT }, exec)) as Canonical
  return outcome.content
    .slice(1)
    .map((part) => part.text)
    .join('\n')
}

/**
 * The push's wiring in the plugin: compaction re-enables it.
 *
 * The delivery class is tested on its own; this test exists for the seam the
 * class cannot see — `session/event` `compaction/end` reaching the push state
 * through the plugin's Agent subscriptions. A state that survives compaction is
 * not a duplicate bug, it is a permanent-silence bug: the model would never be
 * told the rules again because something claimed it already had been.
 *
 * The node is the harness's real protocol peer, so the push is exercised over the
 * same frames production uses.
 */
describe('context push and compaction', () => {
  it('pushes once, stays quiet, and pushes again after compaction ends', async () => {
    const { agent, tool } = await serve()

    const first = await open(tool)
    expect(first).toContain(RULE)

    const second = await open(tool)
    expect(second).toBe('')

    // The earlier messages are gone from the context the model can see, so the
    // delivery record must go with them.
    agent.emit('compaction/end')

    const third = await open(tool)
    expect(third).toContain(RULE)
  })

  it('does not let a later agent inherit what a disposed one was told', async () => {
    const { host, tool } = await serve()
    expect(await open(tool)).toContain(RULE)
    expect(await open(tool)).toBe('')

    // An agent that reuses the id must not inherit a decision it never made.
    host.disposeAgent('agent-1')
    host.createAgent('agent-1')

    expect(await open(tool)).toContain(RULE)
  })
})
