import { describe, expect, it } from 'vitest'

import { MemoryAgentAccessStore } from '#arcanist/domain/access'
import { createArcanist } from '#arcanist/runtime/compose'

import type {
  Clock,
  GlobalStorePort,
  ImagePort,
  Metrics,
  NodeRegistryPort,
  RpcPort,
} from '#arcanist/ports/types'
import type { AdviceProvider } from '#arcanist/runtime/advice'
import type { RuntimePorts } from '#arcanist/runtime/types'
import type { CallContext, ToolContext } from '#arcanist/tools/spec'

const ROOT = '/roots/dev/proj'
const FILE = 'src/a.ts'

/** What one node answered for a mutation, as the wire carries it. */
interface MutationAnswer {
  readonly path: string
  readonly workspace?: string
  readonly version: string
  readonly lsp?: readonly { readonly server: string; readonly version: number }[]
}

/** A registry with one node, so identity and alias are distinct facts. */
const registry: NodeRegistryPort = {
  list: async () => [],
  info: async () => undefined,
  nodeId: (name) => (name === 'dev' ? 'node-1' : undefined),
}

const global: GlobalStorePort = {
  list: async () => [],
  read: async () => ({ body: '', updatedAt: 0 }),
  write: async () => ({ updatedAt: 0 }),
  delete: async () => {},
}

const image: ImagePort = {
  read: async () => {
    throw new Error('this test reads no images')
  },
}

const clock: Clock = { now: () => 0 }
const metrics: Metrics = { observe: () => {} }
const wait: RuntimePorts['wait'] = {
  settle: async () => ({
    jobs: [],
    subagents: [],
    pendingJobs: [],
    pendingSubagents: [],
    outcome: 'ready',
  }),
}

function rootAccess() {
  const access = new MemoryAgentAccessStore()
  access.registerRoot('agent-1')
  return access
}

/** One core, with a transport that answers the method a test drives. */
function arcanistAnswering(
  answers: Readonly<Record<string, unknown>>,
  access = rootAccess(),
): {
  context: (call?: Partial<CallContext>) => ToolContext
} {
  const rpc: RpcPort = {
    async request<T>(_node: string, method: string): Promise<T> {
      const answer = answers[method]
      if (answer === undefined) throw new Error(`unexpected method ${method}`)
      return answer as T
    },
  }
  // The provider is mounted only so the seam exists: this test reads the facts
  // the core recorded, which is what the adapter hands the provider later.
  const advice: AdviceProvider = { collect: async () => [] }
  const ports: RuntimePorts = {
    access,
    rpc,
    registry,
    global,
    image,
    clock,
    metrics,
    advice,
    wait,
  }
  const arcanist = createArcanist(ports)
  return {
    context: (call: Partial<CallContext> = {}) =>
      arcanist.contextFor({
        agentId: 'agent-1',
        signal: new AbortController().signal,
        log: () => {},
        ...call,
      }),
  }
}

const scope = { node: 'dev', workspace: 'proj', root: ROOT } as const

describe('mutation advice offers', () => {
  it('carries the receipts a write queued, with the workspace and path', async () => {
    const answer: MutationAnswer = {
      path: `${ROOT}/${FILE}`,
      workspace: 'proj',
      version: 'v2',
      // The node's own answer: which servers received this document, and at which
      // version. Nothing here re-reads the file or asks for a newer version.
      lsp: [
        { server: 'ts', version: 7 },
        { server: 'biome', version: 3 },
      ],
    }
    const { context } = arcanistAnswering({ 'fs.write': answer })
    const ctx = context()

    await ctx.fs.write(scope, FILE, 'export const a = 1\n')

    expect(ctx.advice?.offers).toEqual([
      {
        tool: 'write',
        node: 'dev',
        nodeId: 'node-1',
        workspace: 'proj',
        path: `${ROOT}/${FILE}`,
        workspacePath: FILE,
        trigger: 'mutation',
        lsp: [
          { server: 'ts', version: 7 },
          { server: 'biome', version: 3 },
        ],
      },
    ])
  })

  it('carries the receipts an edit queued, and nothing it did not', async () => {
    const answer: MutationAnswer = {
      path: `${ROOT}/${FILE}`,
      version: 'v3',
      // A mutation the node did not associate with a workspace is addressed by
      // the scope, which is a workspace here.
      lsp: [
        { server: 'ts', version: 8 },
        { server: 'ts', version: Number.NaN },
      ],
    }
    const { context } = arcanistAnswering({ 'fs.edit': answer })
    const ctx = context()

    await ctx.fs.edit(scope, FILE, { oldString: 'a', newString: 'b', replaceAll: false })

    expect(ctx.advice?.offers).toEqual([
      {
        tool: 'edit',
        node: 'dev',
        nodeId: 'node-1',
        workspace: 'proj',
        path: `${ROOT}/${FILE}`,
        workspacePath: FILE,
        trigger: 'mutation',
        // The unusable receipt is dropped, not carried as a version to ask about.
        lsp: [{ server: 'ts', version: 8 }],
      },
    ])
  })

  it('records no receipts when the node matched no server', async () => {
    const { context } = arcanistAnswering({
      'fs.write': { path: `${ROOT}/${FILE}`, version: 'v4', lsp: [] } satisfies MutationAnswer,
    })
    const ctx = context()

    await ctx.fs.write(scope, FILE, 'x')

    expect(ctx.advice?.offers).toEqual([
      {
        tool: 'write',
        node: 'dev',
        nodeId: 'node-1',
        workspace: 'proj',
        path: `${ROOT}/${FILE}`,
        workspacePath: FILE,
        trigger: 'mutation',
      },
    ])
    expect(ctx.advice?.offers[0]?.lsp).toBeUndefined()
  })

  it('does not offer LSP hints on a workspace denied to the opening Agent', async () => {
    const access = new MemoryAgentAccessStore()
    await access.registerManaged('agent-1', {
      permissions: { deny: [{ kind: 'workspace', workspace: 'secret' }] },
    })
    const open = { name: 'secret', status: 'open', path: ROOT, mcp: [], lsp: [] }
    const { context } = arcanistAnswering({ 'workspace.open': open }, access)
    const denied = context()
    await denied.workspace.open('dev', ROOT)
    expect(denied.advice?.offers).toEqual([])
    access.registerRoot('root')
    const allowed = context({ agentId: 'root' })
    await allowed.workspace.open('dev', ROOT)
    expect(allowed.advice?.offers).toMatchObject([{ workspace: 'secret', trigger: 'open' }])
  })

  it('uses the workspace the node named for an absolute-path mutation', async () => {
    const { context } = arcanistAnswering({
      'workspace.status': {
        name: 'outer',
        path: '/repo',
        status: 'open',
        mcp: [],
        lsp: [],
        page: {
          text: '3:| outer | /repo | stopped | open | 1 |',
          first_line: 3,
          last_line: 3,
          total_lines: 3,
          truncated: false,
        },
      },
      'fs.write': {
        path: '/repo/sub/a.rs',
        workspace: 'outer',
        version: 'v5',
        lsp: [{ server: 'ra', version: 9 }],
      } satisfies MutationAnswer,
    })
    const ctx = context()

    // Populate the same mirror the production RPC maintains. Even if a nested
    // `/repo/sub` binding also exists, this offer stays bound to `outer`.
    await ctx.workspace.status('dev', 'outer')
    await ctx.fs.write({ node: 'dev' }, '/repo/sub/a.rs', 'x')

    expect(ctx.advice?.offers).toEqual([
      {
        tool: 'write',
        node: 'dev',
        nodeId: 'node-1',
        workspace: 'outer',
        path: '/repo/sub/a.rs',
        workspacePath: 'sub/a.rs',
        trigger: 'mutation',
        lsp: [{ server: 'ra', version: 9 }],
      },
    ])
  })

  it('preserves a POSIX backslash in a workspace-attributed absolute path', async () => {
    const path = '/repo/sub\\name.ts'
    const { context } = arcanistAnswering({
      'workspace.status': {
        name: 'outer',
        path: '/repo',
        status: 'open',
        mcp: [],
        lsp: [],
        page: {
          text: '3:| outer | /repo | stopped | open | 1 |',
          first_line: 3,
          last_line: 3,
          total_lines: 3,
          truncated: false,
        },
      },
      'fs.write': {
        path,
        workspace: 'outer',
        version: 'v6',
        lsp: [{ server: 'ts', version: 10 }],
      } satisfies MutationAnswer,
    })
    const ctx = context()

    await ctx.workspace.status('dev', 'outer')
    await ctx.fs.write({ node: 'dev' }, path, 'x')

    expect(ctx.advice?.offers[0]).toMatchObject({
      workspace: 'outer',
      path,
      workspacePath: 'sub\\name.ts',
    })
  })

  it('records nothing for a mutation that resolved to no workspace', async () => {
    const { context } = arcanistAnswering({
      'fs.write': {
        path: '/etc/hosts',
        version: 'v5',
        lsp: [{ server: 'ts', version: 9 }],
      } satisfies MutationAnswer,
    })
    const ctx = context()

    // A node-scope call with an absolute path outside any workspace: the node
    // named no workspace, so there is no document to diagnose and no advisory.
    await ctx.fs.write({ node: 'dev' }, '/etc/hosts', 'x')

    expect(ctx.advice?.offers).toEqual([])
  })

  it('never offers diagnostics for a delete', async () => {
    const { context } = arcanistAnswering({
      'fs.delete': { path: FILE, count: 1, deleted: [{ path: FILE, kind: 'file' }], failed: [] },
    })
    const ctx = context()

    await ctx.fs.delete(scope, FILE, false)

    expect(ctx.advice?.offers).toEqual([])
  })

  it('records nothing at all when the deployment mounted no provider', async () => {
    const rpc: RpcPort = {
      request: async () =>
        ({ path: `${ROOT}/${FILE}`, version: 'v6', lsp: [{ server: 'ts', version: 1 }] }) as never,
    }
    const ports: RuntimePorts = {
      access: rootAccess(),
      rpc,
      registry,
      global,
      image,
      clock,
      metrics,
      wait,
    }
    const ctx = createArcanist(ports).contextFor({
      agentId: 'agent-1',
      signal: new AbortController().signal,
      log: () => {},
    })

    await ctx.fs.write(scope, FILE, 'x')

    expect(ctx.advice).toBeUndefined()
  })
})
