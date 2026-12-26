import { CONTRACTS } from '#arcanist/contracts/catalog'
import { WorkspaceCatalog } from '#arcanist/runtime/bindings'
import { createArcanist } from '#arcanist/runtime/compose'

import { makeContext } from '../support/context.js'

import type { ToolContract } from '#arcanist/contracts/types'
import type { MemoryAgentAccessStore } from '#arcanist/domain/access'
import type { MemoryPort } from '#arcanist/ports/memory'
import type {
  GlobalStorePort,
  HostMcpPort,
  HostResultPort,
  NodeRegistryPort,
  RpcPort,
} from '#arcanist/ports/types'
import type { RuntimePorts } from '#arcanist/runtime/types'
import type { WaitSource } from '#arcanist/sources/types'
import type { Operation } from '#arcanist/tools/pipeline'
import type { CallContext, ToolContext } from '#arcanist/tools/spec'

export function contract(name: string): ToolContract {
  const found = CONTRACTS.find((candidate) => candidate.name === name)
  if (found === undefined) throw new Error(`missing contract ${name}`)
  return found
}

export const ok: Operation = async () => ({ value: { ok: true } })

export function catalogWithRepo(): WorkspaceCatalog {
  const catalog = new WorkspaceCatalog()
  catalog.upsert('dev', 'node-1', { name: 'repo', path: '/repo' })
  catalog.upsert('prod', 'node-2', { name: 'other', path: '/other' })
  return catalog
}

export interface ComposedRuntimeOptions {
  readonly read?: (node: string, agent?: string) => Promise<string>
  readonly hostResults?: HostResultPort
  readonly shellResultId?: string
  readonly memory?: MemoryPort
  readonly workspaceList?: (node: string) => readonly {
    name: string
    path: string
    registration?: string
  }[]
}

/** One composed core whose transport and host ports record every call. */
export function composedRuntime(
  access: MemoryAgentAccessStore,
  options: ComposedRuntimeOptions = {},
) {
  const calls = {
    rpc: [] as string[],
    requests: [] as { node: string; method: string; params: unknown }[],
    global: 0,
    hostMcp: 0,
    hostResults: 0,
    wait: 0,
  }
  const rpc: RpcPort = {
    async request<T>(
      node: string,
      method: string,
      params: unknown,
      requestOptions?: { readonly agent?: string },
    ): Promise<T> {
      calls.rpc.push(`${node}:${method}`)
      calls.requests.push({ node, method, params })
      if (method === 'workspace.list') {
        return {
          workspaces: (
            options.workspaceList?.(node) ?? [
              { name: 'repo', path: '/roots/alpha/repo', registration: 'registration-1' },
            ]
          ).map((row) => ({ ...row, status: 'running', lsp: [], mcp: [] })),
        } as T
      }
      if (method === 'workspace.open' || method === 'workspace.status') {
        return {
          name: 'repo',
          path: '/roots/alpha/repo',
          status: 'running',
          lsp: [],
          mcp: [],
          registration: 'registration-1',
        } as T
      }
      if (method === 'mcp.start') return { servers: [] } as T
      if (method === 'workspace.close') {
        return {
          name: 'repo',
          path: '/roots/alpha/repo',
          status: 'stopped',
          lifecycle: 'closing',
          holder_count: 0,
          lsp: [],
          mcp: [],
          registration: 'registration-1',
        } as T
      }
      if (method === 'fs.stat') return { kind: 'file' } as T
      if (method === 'fs.read') {
        return {
          path: 'file.txt',
          text: options.read
            ? await options.read(node, requestOptions?.agent)
            : '1:hello from proj',
          first_line: 1,
          last_line: 1,
          total_lines: 1,
          truncated: false,
          version: 'v1',
          resolved_as: 'literal',
        } as T
      }
      if (method === 'shell.run') {
        return {
          resolved_as: 'bash',
          ...(options.shellResultId === undefined ? {} : { id: options.shellResultId }),
          tail: { stdout: 'ok', stderr: '' },
          facts: {
            bytes_seen: 2,
            bytes_kept: 2,
            total_lines: 1,
            head_dropped: false,
            partial_first_line: false,
            source_complete: true,
            exit_code: 0,
          },
        } as T
      }
      if (method === 'result.read') {
        return {
          text: '1:stored output',
          first_line: 1,
          last_line: 1,
          total_lines: 2,
          truncated: true,
          next_selector: ['2-2'],
          closed: true,
          facts: {
            bytes_seen: 14,
            bytes_kept: 14,
            total_lines: 2,
            head_dropped: false,
            partial_first_line: false,
            source_complete: true,
          },
        } as T
      }
      if (method === 'shell.start') {
        return { resolved_as: 'bash', id: '3-1k', workdir: '/roots/alpha' } as T
      }
      const requestedPath =
        typeof params === 'object' &&
        params !== null &&
        'path' in params &&
        typeof params.path === 'string'
          ? params.path
          : '/roots/alpha'
      if (method === 'search.glob') {
        return {
          path: requestedPath,
          matches: [],
          total: 0,
          page: { text: '', first_line: 1, last_line: 0, total_lines: 0, truncated: false },
        } as T
      }
      if (method === 'search.grep') {
        return {
          path: requestedPath,
          rows: { mode: 'content', matches: [] },
          total: 0,
          page: { text: '', first_line: 1, last_line: 0, total_lines: 0, truncated: false },
        } as T
      }
      throw new Error(`unexpected rpc ${node} ${method}`)
    },
  }
  const nodes = ['alpha', 'beta'] as const
  const registry: NodeRegistryPort = {
    async list() {
      return nodes.map((name) => ({ name, online: true, nodeId: `${name}-id` }))
    },
    async info(name) {
      return nodes.includes(name as (typeof nodes)[number])
        ? { name, online: true, nodeId: `${name}-id` }
        : undefined
    },
    aliases: () => nodes,
    nodeId: (name) => (nodes.includes(name as (typeof nodes)[number]) ? `${name}-id` : undefined),
    resultRetention: () => ({
      store_id: 'a'.repeat(32),
      idle_ttl_ms: 60_000,
      max_lifetime_ms: 120_000,
    }),
  }
  const global: GlobalStorePort = {
    async list() {
      calls.global += 1
      return []
    },
    async read() {
      calls.global += 1
      return { body: '', updatedAt: 0 }
    },
    async write() {
      calls.global += 1
      return { updatedAt: 0 }
    },
    async delete() {
      calls.global += 1
    },
  }
  const hostMcp: HostMcpPort = {
    async list() {
      calls.hostMcp += 1
      throw new Error('host MCP must not be reached')
    },
    async resources() {
      calls.hostMcp += 1
      throw new Error('host MCP must not be reached')
    },
    async resource() {
      calls.hostMcp += 1
      throw new Error('host MCP must not be reached')
    },
    async describe() {
      calls.hostMcp += 1
      throw new Error('host MCP must not be reached')
    },
    async reload() {
      calls.hostMcp += 1
      throw new Error('host MCP must not be reached')
    },
    async call() {
      calls.hostMcp += 1
      throw new Error('host MCP must not be reached')
    },
  }
  const defaultHostResults: HostResultPort = {
    async list() {
      calls.hostResults += 1
      throw new Error('host results must not be reached')
    },
    async read() {
      calls.hostResults += 1
      throw new Error('host results must not be reached')
    },
  }
  const hostResults = options.hostResults ?? defaultHostResults
  const wait: WaitSource = {
    async settle() {
      calls.wait += 1
      return {
        jobs: [],
        subagents: [],
        pendingJobs: [],
        pendingSubagents: [],
        outcome: 'ready',
      }
    },
  }
  const ports: RuntimePorts = {
    access,
    rpc,
    registry,
    global,
    memory: options.memory,
    hostMcp,
    hostResults,
    image: {
      async read() {
        throw new Error('image reads are not part of this runtime')
      },
    },
    wait,
    clock: { now: () => 0 },
    metrics: { observe: () => {} },
  }
  const arcanist = createArcanist(ports)
  const specs = new Map(arcanist.toolSpecs.map((spec) => [spec.name, spec]))
  const call = (
    name: string,
    args: object,
    agentId: string,
    overrides: Partial<Pick<CallContext, 'program' | 'signal'>> = {},
  ) => {
    const spec = specs.get(name)
    if (spec === undefined) throw new Error(`missing spec ${name}`)
    return spec.execute(
      args,
      arcanist.contextFor({
        agentId,
        signal: new AbortController().signal,
        log: () => {},
        ...overrides,
      }),
    )
  }
  return { call, calls, arcanist }
}

export function contextFor(store: MemoryAgentAccessStore, agentId = 'child'): ToolContext {
  return makeContext({
    agentId,
    access: store.get(agentId),
    setDefaultTarget: (target) => store.setDefaultTarget(agentId, target),
  })
}
