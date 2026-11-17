import { createTools } from 'arcanist'
import { connectFakeNode, keypair, waitFor } from 'sigil/testing'
import { afterEach, describe, expect, it } from 'vitest'

import { toDshParameters } from '#dsh-grimoire/adapter/schema'

import { startPlugin } from '../support/plugin.js'

import type { ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import type { Request, WeavedToSigil } from 'sigil'
import type { FakeNode } from 'sigil/testing'

import type { FakeAgent, PluginHost } from '../support/plugin.js'

const hosts: PluginHost[] = []
const nodes: FakeNode[] = []
const keys = keypair()

afterEach(async () => {
  await Promise.all(hosts.splice(0).map(async (host) => host.close()))
  for (const node of nodes.splice(0)) node.close()
})

/** Every name the installed surface declares, in registration order. */
const SURFACE = [...createTools().map((spec) => spec.name), 'subagent']

function execFor(agent: FakeAgent): ToolRunContext {
  return {
    signal: new AbortController().signal,
    agent,
    token: Symbol('call'),
  } as unknown as ToolRunContext
}

function tool(host: PluginHost, agent: FakeAgent, name: string): ToolDefinition {
  const found = host.tool(agent.id, name)
  if (found === undefined) throw new Error(`${agent.id} cannot resolve ${name}`)
  return found
}

/**
 * What every adapter tool returns: the canonical outcome `toCanonical` builds.
 *
 * dsh's `execute` is typed as its own union of canonical values, so this named
 * view is the one cast in the file, and it is the adapter's documented output
 * shape rather than a guess about an unknown payload.
 */
interface Canonical<Value> {
  readonly value: Value
  readonly content: readonly { readonly type: 'text'; readonly text: string }[]
  readonly isError: boolean
}

async function call<Value>(
  definition: ToolDefinition,
  args: object,
  exec: ToolRunContext,
): Promise<Canonical<Value>> {
  return (await definition.execute(args, exec)) as Canonical<Value>
}

/** Start a plugin with one trusted alias and one Agent already installed. */
async function serve(): Promise<{ host: PluginHost; agent: FakeAgent }> {
  const host = await startPlugin({ trusted: [{ name: 'alpha', key: keys.publicKey }] })
  hosts.push(host)
  return { host, agent: host.createAgent('agent-1') }
}

/** Connect a node that answers each request through `reply`. */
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

function ok(request: Request, result: unknown): WeavedToSigil {
  return { type: 'response', id: request.id, ok: true, result }
}

/**
 * The field-based surface as this plugin actually registers it.
 *
 * Four properties are load-bearing and none of them is visible from the core's
 * own tests: the parameter dialect survives dsh's compiler, the whole surface
 * lands in each Agent scope with nothing global, an Agent's anchor is inherited
 * from the Agent that created it and forgotten when it goes, and one call still
 * reaches a real link. The first three are checked against the plugin host; the
 * fourth connects a fake node over the real transport.
 */
describe('parameter conversion', () => {
  it('carries a numeric bound as text instead of an unsupported keyword', () => {
    const read = createTools().find((spec) => spec.name === 'read')
    expect(read).toBeDefined()
    const parameters = toDshParameters(read!.parameters)
    expect(parameters.path).toMatchObject({ type: 'string', required: true })
    expect(parameters.selector).toMatchObject({ type: 'array' })
    // dsh's value-schema DSL has no `minimum`; the bound must survive as prose.
    expect(parameters.max_bytes).toMatchObject({
      type: 'integer',
      description: expect.stringContaining('at least 1'),
    })
    expect(JSON.stringify(parameters)).not.toContain('minimum')
    // The window fields are gone from the model surface, not merely unused.
    expect(parameters.offset).toBeUndefined()
    expect(parameters.limit).toBeUndefined()
  })
})

describe('surface registration', () => {
  it('registers exactly the field-based tools, per Agent and never globally', async () => {
    const { host, agent } = await serve()
    expect([...host.registry.global.keys()]).toEqual([])
    expect(host.registry.own(agent.id)).toEqual([...SURFACE].sort())
    expect(host.tool(agent.id, 'res')).toBeUndefined()
    // Masking still covers the inherited local tools the surface replaces.
    for (const name of ['read', 'write', 'edit', 'glob', 'grep', 'lsp']) {
      expect(host.tool(agent.id, name)?.name).toBe(name)
    }
  })
})

describe('anchor lifetime', () => {
  it('inherits the creator anchor, keeps it independent, and forgets it', async () => {
    const { host, agent } = await serve()
    const anchor = tool(host, agent, 'anchor')
    await anchor.execute({ node: 'alpha', workspace: 'proj' }, execFor(agent))

    const child = host.createAgent('agent-2', { owner: agent.id })
    // The inherited scope is what turns a missing node into a routed request:
    // without an anchor the call fails locally instead.
    await expect(
      tool(host, child, 'read').execute({ path: 'file.txt' }, execFor(child)),
    ).rejects.toMatchObject({ code: 'node_unknown', message: expect.stringContaining('alpha') })

    // Moving the creator later does not move the delegate.
    await anchor.execute({ node: 'beta' }, execFor(agent))
    await expect(
      tool(host, child, 'read').execute({ path: 'file.txt' }, execFor(child)),
    ).rejects.toMatchObject({ code: 'node_unknown', message: expect.stringContaining('alpha') })

    const orphan = host.createAgent('agent-3')
    await expect(
      tool(host, orphan, 'read').execute({ path: 'file.txt' }, execFor(orphan)),
    ).rejects.toMatchObject({ code: 'node_required' })

    host.disposeAgent(child.id)
    const reused = host.createAgent(child.id)
    await expect(
      tool(host, reused, 'read').execute({ path: 'file.txt' }, execFor(reused)),
    ).rejects.toMatchObject({ code: 'node_required' })
  })
})

describe('one call over a real link', () => {
  it('lists a node, lists its workspaces, and reads a file through the anchor', async () => {
    const { host, agent } = await serve()
    serveNode(host, (request) => {
      if (request.method === 'workspace.list') {
        return ok(request, {
          workspaces: [
            { name: 'proj', path: '/home/zero/proj', status: 'running', lsp: [], mcp: [] },
          ],
        })
      }
      if (request.method === 'fs.stat') return ok(request, { path: 'file.txt', kind: 'file' })
      if (request.method === 'fs.read') {
        return ok(request, {
          path: 'file.txt',
          text: '1:hello',
          first_line: 1,
          last_line: 1,
          total_lines: 1,
          truncated: false,
          version: 'v1',
          resolved_as: 'literal',
        })
      }
      return undefined
    })
    await waitFor(() => host.logs.some((line) => line.message.includes('is online')))

    const listed = await call<{ nodes: readonly Record<string, unknown>[] }>(
      tool(host, agent, 'node'),
      {},
      execFor(agent),
    )
    expect(listed.value.nodes[0]).toMatchObject({ name: 'alpha', online: true })

    const workspaces = await call<{ workspaces: readonly unknown[] }>(
      tool(host, agent, 'workspace'),
      { action: 'list', node: 'alpha' },
      execFor(agent),
    )
    expect(workspaces.value.workspaces).toEqual([
      {
        node: 'alpha',
        name: 'proj',
        path: '/home/zero/proj',
        status: 'running',
        lifecycle: 'open',
        holder_count: 0,
        mcp: [],
        lsp: [],
      },
    ])

    await tool(host, agent, 'anchor').execute({ node: 'alpha', workspace: 'proj' }, execFor(agent))
    const read = await call(tool(host, agent, 'read'), { path: 'file.txt' }, execFor(agent))
    expect(read.content.map((part) => part.text).join('\n')).toBe('1:hello')
  })
})

describe('cross-deployment discovery', () => {
  /** One workspace descriptor as the node reports it. */
  function workspace(name: string): Record<string, unknown> {
    return { name, path: `/home/zero/${name}`, status: 'running', lsp: [], mcp: [] }
  }

  function failed(request: Request, message: string): WeavedToSigil {
    return {
      type: 'response',
      id: request.id,
      ok: false,
      error: { code: 'upstream_error', message },
    }
  }

  function paramsOf(request: Request): Record<string, unknown> {
    const params = request.params
    return typeof params === 'object' && params !== null ? (params as Record<string, unknown>) : {}
  }

  /**
   * One node with two workspaces: `proj` answers, `other` fails.
   *
   * The failing workspace is the point — a deployment listing must survive one
   * broken workspace and report it as a row, because the model's next call is
   * built from the rows that did answer.
   */
  function serveTwo(host: PluginHost): FakeNode {
    return serveNode(host, (request) => {
      const params = paramsOf(request)
      if (request.method === 'workspace.list') {
        return ok(request, { workspaces: [workspace('proj'), workspace('other')] })
      }
      if (params['workspace'] === 'other' || params['name'] === 'other') {
        return failed(request, 'the node cannot read this workspace')
      }
      if (request.method === 'mcp.list') {
        return ok(request, {
          workspace: 'proj',
          servers: [{ server: 'docs', tools: [{ name: 'search' }, { name: 'fetch' }] }],
        })
      }
      if (request.method === 'mcp.call') {
        return ok(request, { value: { content: [{ type: 'text', text: 'searched' }] } })
      }
      if (request.method === 'workspace.status') {
        return ok(request, {
          ...workspace('proj'),
          lsp: [{ server: 'rust-analyzer', status: 'running' }],
        })
      }
      return undefined
    })
  }

  it('fans mcp discovery out over every workspace and reports the broken one', async () => {
    const { host, agent } = await serve()
    serveTwo(host)
    await waitFor(() => host.logs.some((line) => line.message.includes('is online')))

    const listed = await call<{
      servers: readonly Record<string, unknown>[]
      errors: readonly Record<string, unknown>[]
      total: number
      truncated: boolean
    }>(tool(host, agent, 'mcp'), {}, execFor(agent))

    expect(listed.isError).toBe(false)
    expect(listed.value.total).toBe(2)
    expect(listed.value.truncated).toBe(false)
    expect(listed.value.servers).toEqual([
      { node: 'alpha', workspace: 'proj', server: 'docs', tools: ['search', 'fetch'] },
    ])
    expect(listed.value.errors).toEqual([
      { node: 'alpha', workspace: 'other', error: expect.stringContaining('cannot read') },
    ])
  })

  it('fans lsp discovery out over every workspace', async () => {
    const { host, agent } = await serve()
    serveTwo(host)
    await waitFor(() => host.logs.some((line) => line.message.includes('is online')))

    const listed = await call<{
      servers: readonly Record<string, unknown>[]
      errors: readonly Record<string, unknown>[]
    }>(tool(host, agent, 'lsp'), {}, execFor(agent))

    expect(listed.isError).toBe(false)
    expect(listed.value.servers).toEqual([
      { node: 'alpha', workspace: 'proj', server: 'rust-analyzer', status: 'running' },
    ])
    expect(listed.value.errors).toHaveLength(1)
    expect(listed.value.errors[0]).toMatchObject({ workspace: 'other' })
  })

  it('keeps target_required for the calls that act inside one workspace', async () => {
    const { host, agent } = await serve()
    serveTwo(host)
    await waitFor(() => host.logs.some((line) => line.message.includes('is online')))

    await tool(host, agent, 'anchor').execute({ node: 'alpha' }, execFor(agent))
    await expect(
      call(
        tool(host, agent, 'mcp'),
        { action: 'call', server: 'docs', tool: 'search' },
        execFor(agent),
      ),
    ).rejects.toMatchObject({ code: 'target_required' })
    await expect(
      call(
        tool(host, agent, 'lsp'),
        { action: 'hover', path: 'x.rs', line: 1, column: 1 },
        execFor(agent),
      ),
    ).rejects.toMatchObject({ code: 'target_required' })
  })
})

describe('one image read over a real link', () => {
  /** One 2x2 PNG: real bytes for a real store contract, cheap enough to inline. */
  const PNG = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAFElEQVR42mP4z8DwHwyBNBAw/AcAR8oI+FuapL4AAAAASUVORK5CYII=',
    'base64',
  )

  /** The image policy and save record one deployment store owes. */
  function imageStore() {
    const saved: Array<{ data: Uint8Array; mediaType: string; name?: string }> = []
    return {
      saved,
      store: {
        imageLimits: {
          maxImageBytes: 8 * 1024 * 1024,
          maxMessageImageBytes: 8 * 1024 * 1024,
          maxImageDimension: 8192,
          maxImagePixels: 16_777_216,
          mediaTypes: ['image/png', 'image/jpeg', 'image/webp', 'image/gif'],
        },
        async saveImage(input: { data: Uint8Array; mediaType: string; name?: string }) {
          saved.push(input)
          return {
            attachmentId: 'att-9',
            mediaType: input.mediaType,
            bytes: input.data.length,
            width: 2,
            height: 2,
          }
        },
      },
    }
  }

  /** Start a plugin that mounts an attachment store, plus one Agent. */
  async function serveWithStore(): Promise<{
    host: PluginHost
    agent: FakeAgent
    saved: Array<{ data: Uint8Array; mediaType: string; name?: string }>
  }> {
    const { store, saved } = imageStore()
    const host = await startPlugin({
      trusted: [{ name: 'alpha', key: keys.publicKey }],
      services: { attachments: store },
    })
    hosts.push(host)
    return { host, agent: host.createAgent('agent-1'), saved }
  }

  /** A node that streams one image, then answers with its metadata. */
  function serveImageNode(host: PluginHost, data: Uint8Array): FakeNode {
    const node = connectFakeNode({
      url: host.url,
      keys,
      answer: (request) => {
        if (request.method !== 'fs.image') return
        node.send({
          type: 'event',
          id: request.id,
          stream: 'image',
          seq: 0,
          data: Buffer.from(data).toString('base64'),
        })
        node.send(
          ok(request, {
            path: '/home/zero/pic.png',
            media_type: 'image/png',
            bytes: data.length,
            chunks: 1,
            version: 'v1',
          }),
        )
      },
    })
    nodes.push(node)
    return node
  }

  it('returns a text envelope and a real image block for bytes the store saved', async () => {
    const { host, agent, saved } = await serveWithStore()
    serveImageNode(host, PNG)
    await waitFor(() => host.logs.some((line) => line.message.includes('is online')))
    await tool(host, agent, 'anchor').execute({ node: 'alpha', workspace: 'proj' }, execFor(agent))

    const read = await call<{ path: string; image: Record<string, unknown> }>(
      tool(host, agent, 'read'),
      { path: 'pic.png', mode: 'img' },
      execFor(agent),
    )

    expect(read.value).toEqual({
      path: '/home/zero/pic.png',
      image: {
        attachmentId: 'att-9',
        mediaType: 'image/png',
        bytes: PNG.length,
        width: 2,
        height: 2,
      },
    })
    expect(saved).toHaveLength(1)
    expect(saved[0]?.mediaType).toBe('image/png')
    expect(saved[0]?.name).toBe('pic.png')
    expect(Buffer.from(saved[0]?.data ?? []).equals(PNG)).toBe(true)

    // The projection is what the model reads: an envelope plus an image block,
    // never a text placeholder standing in for the picture.
    const blocks = tool(host, agent, 'read').output?.render(
      { path: 'pic.png', mode: 'img' },
      read as unknown as JsonValue,
    )
    expect(blocks).toEqual([
      { type: 'text', text: expect.stringContaining('<path>/home/zero/pic.png</path>') },
      {
        type: 'image',
        attachment: {
          attachmentId: 'att-9',
          mediaType: 'image/png',
          bytes: PNG.length,
          width: 2,
          height: 2,
        },
      },
    ])
  })

  it('refuses locally when no attachment service is mounted, without asking the node', async () => {
    const { host, agent } = await serve()
    const node = serveImageNode(host, PNG)
    await waitFor(() => host.logs.some((line) => line.message.includes('is online')))
    await tool(host, agent, 'anchor').execute({ node: 'alpha', workspace: 'proj' }, execFor(agent))

    await expect(
      tool(host, agent, 'read').execute({ path: 'pic.png', mode: 'img' }, execFor(agent)),
    ).rejects.toMatchObject({
      code: 'path_invalid',
      data: { reason: 'attachments_unavailable' },
    })
    expect(node.requests.map((request) => request.method)).toEqual([])
  })
})
