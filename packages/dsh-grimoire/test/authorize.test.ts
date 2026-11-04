/**
 * The one dsh-stage authorization decision, and the drift it exists to prevent.
 *
 * Two things are checked here. First, that the decision is a pure composition of
 * the grant module: it answers with the same roots and capabilities `grant.ts`
 * resolves for a keyed, an inherited and a narrowed subagent grant, it keeps the
 * routing failures (`node_unknown`, `node_offline`) and the grant failures with
 * their own codes and structured `data`, and it never sends a frame. Second,
 * that the tools which used to spell the decision out themselves now reach the
 * same verdict for the same target: `read` and `write` on one `res://fs` address
 * must agree on the roots they send and on the refusal they produce when the
 * grant holds none.
 */
import { describe, expect, it, afterEach } from 'vitest'
import type { ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { FsObservation, FsTarget } from '@deepseek-ai/dsh-fs'
import type { NodeRegistry, Request, WeavedToSigil } from 'sigil'
import { connectFakeNode, keypair, type FakeNode } from 'sigil/testing'
import { authorizeCall } from '#src/authorize'
import {
  grantRootsFor,
  processCapabilitiesFor,
  type GrantSubject,
  type GrantTable,
} from '#src/grant'
import type { RemoteLink, RemoteNodeDeps } from '#src/tools/remote'
import { startPlugin, type PluginHost } from './support/plugin.js'

/** One admitted node, in the shape the decision's `findByName` reads. */
interface Entry {
  readonly name: string
  readonly nodeId: string
  readonly status: 'online' | 'offline'
}

const NAMED: readonly Entry[] = [
  { name: 'alpha', nodeId: 'node-a', status: 'online' },
  { name: 'sleepy', nodeId: 'node-s', status: 'offline' },
]

/** A link the decision must never touch: authorization sends no frame. */
const LINK: RemoteLink = {
  request: async () => {
    throw new Error('authorization must not send a request')
  },
}

/** A registry/links double holding exactly what `resolveRemoteNode` reads. */
function depsFor(grants?: GrantTable, entries: readonly Entry[] = NAMED): RemoteNodeDeps {
  const registry = {
    findByName: (name: string) => {
      const entry = entries.find((candidate) => candidate.name === name)
      return entry === undefined
        ? undefined
        : { name: entry.name, node_id: entry.nodeId, status: entry.status }
    },
  } as unknown as NodeRegistry
  return {
    registry,
    linkFor: (nodeId) =>
      entries.some((entry) => entry.nodeId === nodeId && entry.status === 'online')
        ? LINK
        : undefined,
    ...(grants === undefined ? {} : { grants }),
  }
}

/** One subject with no preset and no parent. */
function subject(id: string): GrantSubject {
  return { id }
}

const PARENT = subject('parent')
/** A subagent whose own table entry is narrowed against its parent's. */
const NARROWED: GrantSubject = { ...subject('child'), parentAgent: PARENT }
/** A subagent with no entry of its own, which inherits the parent's grant. */
const INHERITED: GrantSubject = { ...subject('inherited'), parentAgent: PARENT }

const TABLE: GrantTable = {
  parent: { nodes: [{ name: 'alpha', roots: ['/srv'], capabilities: ['shell', 'mcp'] }] },
  child: {
    nodes: [{ name: 'alpha', roots: ['/srv/proj', '/etc'], capabilities: ['mcp', 'lsp'] }],
  },
}

/** Answer one `fs.read` or `fs.write` with a well-formed result. */
function answer(request: Request): WeavedToSigil {
  const result: unknown =
    request.method === 'fs.read'
      ? {
          path: '/srv/proj/notes.md',
          offset: 1,
          lines: [{ number: 1, text: 'alpha' }],
          totalLines: 1,
          version: 'v1',
          resolved_as: 'literal',
        }
      : {
          path: '/srv/proj/notes.md',
          operation: 'updated',
          version: 'v2',
          before: 'alpha\n',
          after: 'alpha\n',
        }
  return { type: 'response', id: request.id, ok: true, result }
}

describe('authorizeCall routing', () => {
  it('keeps node_unknown for a name no registry entry holds', () => {
    expect(() => authorizeCall(depsFor(TABLE), { agent: PARENT }, 'ghost')).toThrow(
      expect.objectContaining({
        code: 'node_unknown',
        message: 'no node is registered as ghost',
      }),
    )
  })

  it('keeps node_offline for a node that is not connected', () => {
    expect(() => authorizeCall(depsFor(TABLE), { agent: PARENT }, 'sleepy')).toThrow(
      expect.objectContaining({ code: 'node_offline', message: 'node sleepy is offline' }),
    )
    const noLink = { ...depsFor(TABLE), linkFor: () => undefined }
    expect(() => authorizeCall(noLink, { agent: PARENT }, 'alpha')).toThrow(
      expect.objectContaining({ code: 'node_offline', message: 'node alpha has no live link' }),
    )
  })

  it('routes before it judges, so an ungranted caller still learns an unknown name', () => {
    expect(() => authorizeCall(depsFor({}), { agent: PARENT }, 'ghost')).toThrow(
      expect.objectContaining({ code: 'node_unknown' }),
    )
  })
})

describe('authorizeCall grant verdict', () => {
  it('matches the grant module for a keyed, an inherited and a narrowed grant', () => {
    for (const agent of [PARENT, INHERITED, NARROWED]) {
      const call = authorizeCall(depsFor(TABLE), { agent }, 'alpha')
      expect(call.grantRoots).toEqual(grantRootsFor(agent, TABLE, 'alpha'))
      expect(call.grantCapabilities).toEqual(processCapabilitiesFor(agent, TABLE, 'alpha'))
      expect(call.node).toEqual({ name: 'alpha', nodeId: 'node-a', link: LINK })
    }

    const keyed = authorizeCall(depsFor(TABLE), { agent: PARENT }, 'alpha')
    expect(keyed.grantRoots).toEqual(['/srv'])
    expect(keyed.grantCapabilities).toEqual(['shell', 'mcp'])

    const inherited = authorizeCall(depsFor(TABLE), { agent: INHERITED }, 'alpha')
    expect(inherited.grantRoots).toEqual(['/srv'])
    expect(inherited.grantCapabilities).toEqual(['shell', 'mcp'])

    // The child's own entry is intersected with its parent's: `/etc` and `lsp`
    // are its own, and neither survives because the parent never held them.
    const narrowed = authorizeCall(depsFor(TABLE), { agent: NARROWED }, 'alpha')
    expect(narrowed.grantRoots).toEqual(['/srv/proj'])
    expect(narrowed.grantCapabilities).toEqual(['mcp'])
  })

  it('refuses a node outside the grant and a caller with no grant at all', () => {
    const elsewhere: GrantTable = { default: { nodes: [{ name: 'other', roots: ['/'] }] } }
    expect(() => authorizeCall(depsFor(elsewhere), { agent: PARENT }, 'alpha')).toThrow(
      expect.objectContaining({
        code: 'grant_denied',
        data: { node: 'alpha', reason: 'node_not_granted' },
      }),
    )
    expect(() => authorizeCall(depsFor({}), { agent: PARENT }, 'alpha')).toThrow(
      expect.objectContaining({
        code: 'grant_denied',
        data: { node: 'alpha', reason: 'no_grant' },
      }),
    )
  })

  it('requires roots for a path call and nothing for a name-addressed one', () => {
    const rootless: GrantTable = { default: { nodes: [{ name: 'alpha', roots: [] }] } }
    expect(() => authorizeCall(depsFor(rootless), { agent: PARENT }, 'alpha')).toThrow(
      expect.objectContaining({
        code: 'grant_denied',
        data: { node: 'alpha', reason: 'node_not_granted' },
      }),
    )
    const named = authorizeCall(depsFor(rootless), { agent: PARENT }, 'alpha', { paths: false })
    expect(named.grantRoots).toEqual([])
    expect(named.node.nodeId).toBe('node-a')
  })

  it('asks for a process capability a path grant does not imply', () => {
    const pathsOnly: GrantTable = { default: { nodes: [{ name: 'alpha', roots: ['/'] }] } }
    expect(() =>
      authorizeCall(depsFor(pathsOnly), { agent: PARENT }, 'alpha', { require: ['mcp'] }),
    ).toThrow(
      expect.objectContaining({
        code: 'grant_denied',
        data: { node: 'alpha', reason: 'process_not_granted', capability: 'mcp' },
      }),
    )
    expect(
      authorizeCall(depsFor(TABLE), { agent: PARENT }, 'alpha', { require: ['shell'] }),
    ).toMatchObject({ grantRoots: ['/srv'], grantCapabilities: ['shell', 'mcp'] })
  })

  it('answers the grant alone when the caller pins its own node identity', () => {
    const grants = authorizeCall(depsFor(TABLE), { agent: PARENT }, 'alpha', { link: false })
    expect(grants).toEqual({ grantRoots: ['/srv'], grantCapabilities: ['shell', 'mcp'] })
    // A pinned call resolves nothing, so an unregistered name is a grant
    // verdict rather than a routing failure.
    expect(() =>
      authorizeCall(depsFor(TABLE), { agent: PARENT }, 'ghost', { link: false }),
    ).toThrow(expect.objectContaining({ code: 'grant_denied' }))
  })
})

describe('read and write agree on one target', () => {
  const keys = keypair()
  const TRUSTED = [{ name: 'alpha', key: keys.publicKey }]
  const EXEC = { signal: new AbortController().signal } as unknown as ToolRunContext
  const TARGET = 'res://fs/alpha/abs/srv/proj/notes.md'
  const hosts: PluginHost[] = []
  const nodes: FakeNode[] = []

  afterEach(async () => {
    await Promise.all(hosts.splice(0).map(async (host) => host.close()))
    for (const node of nodes.splice(0)) node.close()
  })

  /** One started plugin with both tools and one connected node. */
  async function serve(grants: GrantTable): Promise<{
    read: ToolDefinition
    write: ToolDefinition
    node: FakeNode
    seen: Array<{ readonly target: FsTarget; readonly observation: FsObservation }>
  }> {
    const host = await startPlugin({ trusted: TRUSTED, grants })
    hosts.push(host)
    const agent = host.createAgent('agent-1')
    const read = host.tool(agent.id, 'read')
    const write = host.tool(agent.id, 'write')
    if (read === undefined || write === undefined) {
      throw new Error('the agent scope has no remote read and write')
    }
    const seen: Array<{ target: FsTarget; observation: FsObservation }> = []
    host.events.on('fs/observed', (target: FsTarget, observation: FsObservation) => {
      seen.push({ target, observation })
    })
    const holder: { node?: FakeNode } = {}
    const node = connectFakeNode({
      url: host.url,
      keys,
      answer: (request: Request) => {
        const frame = answer(request)
        if (frame !== undefined) holder.node?.send(frame)
      },
    })
    holder.node = node
    nodes.push(node)
    await node.welcome
    return { read, write, node, seen }
  }

  it('sends the same roots and records the same target for one address', async () => {
    const grants: GrantTable = {
      default: { nodes: [{ name: 'alpha', roots: ['/srv/proj'], capabilities: ['shell'] }] },
    }
    const { read, write, node, seen } = await serve(grants)

    await read.execute({ file_path: TARGET }, EXEC)
    await write.execute({ file_path: TARGET, content: 'alpha\n' }, EXEC)

    expect(node.requests.map((request) => request.method)).toEqual(['fs.read', 'fs.write'])
    expect(node.requests.map((request) => request.grant_roots)).toEqual([
      ['/srv/proj'],
      ['/srv/proj'],
    ])
    // The identity the observation policy keys on is the target itself, so one
    // shared key is what makes a read satisfy the later write.
    expect(seen).toHaveLength(2)
    expect(new Set(seen.map((entry) => entry.target.targetKey)).size).toBe(1)
    expect(seen.map((entry) => entry.target.displayPath)).toEqual([TARGET, TARGET])
  })

  it('refuses the same address with the same denial and no frame', async () => {
    const grants: GrantTable = { default: { nodes: [{ name: 'alpha', roots: [] }] } }
    const { read, write, node } = await serve(grants)

    const readError = await read.execute({ file_path: TARGET }, EXEC).then(
      () => undefined,
      (error: unknown) => error,
    )
    const writeError = await write.execute({ file_path: TARGET, content: 'alpha\n' }, EXEC).then(
      () => undefined,
      (error: unknown) => error,
    )

    for (const error of [readError, writeError]) {
      expect(error).toMatchObject({
        code: 'grant_denied',
        data: { node: 'alpha', reason: 'node_not_granted' },
      })
    }
    // One decision means one message: the two tools cannot describe the same
    // refusal differently.
    const readMessage = readError instanceof Error ? readError.message : String(readError)
    const writeMessage = writeError instanceof Error ? writeError.message : String(writeError)
    expect(writeMessage).toBe(readMessage)
    expect(node.requests).toEqual([])
  })
})
