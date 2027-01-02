import { CAPABILITY_SHELL_RESULT_RECOVERY } from 'sigil'
import { expect, vi } from 'vitest'

import { MemoryAgentAccessStore } from '#arcanist/domain/access'
import { isRecord } from '#arcanist/domain/json'
import { createArcanist } from '#arcanist/runtime/compose'

import { rpcFixture } from '../support/rpc.js'
import { unusedWait } from '../support/wait.js'

import type { Facts, McpResult, ResultReadResult } from 'sigil'

import type { Json } from '#arcanist/domain/errors'
import type { MemoryPort } from '#arcanist/ports/memory'
import type { HostMcpPort, HostResultPort, NodeRegistryPort } from '#arcanist/ports/types'
import type { ResultEntry, ResultIndexStore } from '#arcanist/runtime/result-index'
import type { Arcanist, RuntimePorts, ShellLink } from '#arcanist/runtime/types'
import type { Produced } from '#arcanist/tools/produced'
import type { CallContext } from '#arcanist/tools/spec'

const IDLE_MS = 60 * 60 * 1000
const LIFETIME_MS = 24 * IDLE_MS
const LOGICAL = /^[0-9a-f]{32}$/u

interface TestClock {
  now(): number
  advance(milliseconds: number): void
}

interface TestIndex extends ResultIndexStore {
  readonly entries: Map<string, readonly ResultEntry[]>
  fail: boolean
}

interface NodeRecord {
  online: boolean
  nodeId: string
  generation?: number
}

interface WorkspaceRow {
  name: string
  path: string
  registration: string
}

interface RecordedCall {
  node: string
  method: string
  params: Record<string, unknown>
  options: unknown
}

interface Retention {
  readonly store_id?: string
  readonly idle_ttl_ms: number
  readonly max_lifetime_ms: number
}

interface HarnessOptions {
  readonly access?: MemoryAgentAccessStore
  readonly store?: TestIndex | null
  readonly omitIndex?: boolean
  readonly clock?: TestClock
  readonly hostResults?: HostResultPort
  readonly hostMcp?: HostMcpPort
  readonly memory?: MemoryPort
  readonly checkMemorySnapshot?: NonNullable<CallContext['checkMemorySnapshot']>
  readonly retention?: (nodeId: string) => Retention | undefined
  readonly shellRecovery?: boolean
}

function testClock(): TestClock {
  let now = 1_700_000_000_000
  return {
    now: () => now,
    advance: (milliseconds) => {
      now += milliseconds
    },
  }
}

function testIndex(): TestIndex {
  const entries = new Map<string, readonly ResultEntry[]>()
  const index: TestIndex = {
    entries,
    fail: false,
    load: (agent) => entries.get(agent) ?? [],
    save: (agent, rows) => {
      if (index.fail) throw new Error('result index is read-only')
      entries.set(agent, rows)
    },
  }
  return index
}

function resultFacts(totalLines = 2): Facts {
  const bytes = Math.max(totalLines * 5, 1)
  return {
    bytes_seen: bytes,
    bytes_kept: bytes,
    total_lines: totalLines,
    head_dropped: false,
    partial_first_line: false,
    source_complete: true,
  }
}

function shellResult(id?: string, totalLines = 2) {
  return {
    resolved_as: 'bash',
    tail: { stdout: 'ok', stderr: '' },
    ...(id === undefined ? {} : { id }),
    facts: { ...resultFacts(totalLines), exit_code: 0 },
  }
}

function shellStarted(id: string) {
  return { resolved_as: 'bash', id, workdir: '/roots/alpha' }
}

function readPage(text: string, next?: readonly string[], closed = true): ResultReadResult {
  return {
    text,
    first_line: 1,
    last_line: 1,
    total_lines: 1,
    truncated: next !== undefined,
    ...(next === undefined ? {} : { next_selector: [...next] }),
    closed,
    facts: resultFacts(1),
  }
}

function hostOverflow(id: string): McpResult {
  return {
    id,
    value: {
      result: '1:host tail',
      bytes: 20,
      complete: true,
      parts: [{ index: 0, kind: 'text', bytes: 20, stored: true }],
    },
    facts: resultFacts(2),
  }
}

function makeAccess(): MemoryAgentAccessStore {
  const access = new MemoryAgentAccessStore()
  access.registerRoot('parent')
  return access
}

function hostProvider(read: HostResultPort['read'], list?: HostResultPort['list']) {
  return {
    list:
      list ??
      vi.fn<HostResultPort['list']>(async () => {
        throw new Error('listing must not ask the provider')
      }),
    read: vi.fn<HostResultPort['read']>(read),
  }
}

async function unreachable(): Promise<never> {
  throw new Error('unexpected host MCP call')
}

function hostMcpOf(call: HostMcpPort['call']): HostMcpPort {
  return {
    list: unreachable,
    resources: unreachable,
    resource: unreachable,
    describe: unreachable,
    reload: unreachable,
    call,
  }
}

function makeHarness(options: HarnessOptions = {}): Harness {
  const access = options.access ?? makeAccess()
  const clock = options.clock ?? testClock()
  const index = options.store ?? testIndex()
  const nodes = new Map<string, NodeRecord>([
    ['alpha', { online: true, nodeId: 'alpha-id' }],
    ['beta', { online: true, nodeId: 'beta-id' }],
  ])
  const workspaces = new Map<string, WorkspaceRow[]>([
    ['alpha', [{ name: 'repo-a', path: '/roots/alpha/repo-a', registration: 'reg-alpha-1' }]],
    ['beta', [{ name: 'repo-b', path: '/roots/beta/repo-b', registration: 'reg-beta-1' }]],
  ])
  const rpcCalls: RecordedCall[] = []
  const routes: Record<string, RouteHandler> = {
    'workspace.list': (node) => ({
      workspaces: (workspaces.get(node) ?? []).map((row) => ({
        name: row.name,
        path: row.path,
        registration: row.registration,
        status: 'running',
        lifecycle: 'open',
        holder_count: 1,
        lsp: [],
        mcp: [],
      })),
    }),
    'shell.run': () => shellResult(),
    'shell.start': (_node, params) =>
      shellStarted(typeof params['command'] === 'string' ? params['command'] : 'job-1'),
    'result.read': () => readPage('1:page'),
  }
  const rpc = rpcFixture((node, method, params, requestOptions) => {
    const record: Record<string, unknown> = isRecord(params) ? { ...params } : {}
    rpcCalls.push({ node, method, params: record, options: requestOptions })
    const route = routes[method]
    if (route === undefined) throw new Error(`unexpected rpc ${node} ${method}`)
    return route(node, record, requestOptions)
  })
  const retention =
    options.retention ??
    (() => ({
      store_id: 'a'.repeat(32),
      idle_ttl_ms: IDLE_MS,
      max_lifetime_ms: LIFETIME_MS,
    }))
  function onlineGeneration(nodeId: string): number | undefined {
    for (const node of nodes.values()) {
      if (node.online && node.nodeId === nodeId) return node.generation ?? 1
    }
    return undefined
  }
  const registry: NodeRegistryPort = {
    async list() {
      return [...nodes.entries()]
        .filter(([, record]) => record.online)
        .map(([name, record]) => ({ name, online: record.online, nodeId: record.nodeId }))
    },
    async info(name) {
      const record = nodes.get(name)
      return record === undefined
        ? undefined
        : { name, online: record.online, nodeId: record.nodeId }
    },
    nodeId: (name) => nodes.get(name)?.nodeId,
    onlineGeneration,
    resultRetention: (nodeId) =>
      onlineGeneration(nodeId) === undefined ? undefined : retention(nodeId),
  }
  const links = new Map<string, ShellLink>()
  const shellLink: NonNullable<RuntimePorts['shellLink']> = (nodeId) => {
    const generation = onlineGeneration(nodeId)
    if (generation === undefined) return undefined
    const existing = links.get(nodeId)
    if (existing?.generation === generation) return existing
    const alias = [...nodes].find(([, record]) => record.nodeId === nodeId)?.[0]
    if (alias === undefined) return undefined
    const link: ShellLink = {
      generation,
      lifetime: new AbortController().signal,
      supports: (capability) => capability === CAPABILITY_SHELL_RESULT_RECOVERY,
      request: (method, params, { agent, binding, deadlineMs, signal }) =>
        rpc.request(alias, method, params, { agent, binding, deadlineMs, signal }),
    }
    links.set(nodeId, link)
    return link
  }
  const ports: RuntimePorts = {
    access,
    rpc,
    registry,
    ...(options.shellRecovery ? { shellLink } : {}),
    global: {
      async list() {
        return []
      },
      async read() {
        return { body: '', updatedAt: 0 }
      },
      async write() {
        return { updatedAt: 1 }
      },
      async delete() {},
    },
    ...(options.hostResults === undefined ? {} : { hostResults: options.hostResults }),
    ...(options.hostMcp === undefined ? {} : { hostMcp: options.hostMcp }),
    ...(options.omitIndex ? {} : { resultIndex: options.store === null ? null : index }),
    image: {
      async read() {
        throw new Error('image reads are not part of this harness')
      },
    },
    wait: unusedWait,
    clock: { now: () => clock.now() },
    metrics: { observe: () => {} },
    ...(options.memory === undefined ? {} : { memory: options.memory }),
  }
  const arcanist = createArcanist(ports)
  const specs = new Map(arcanist.toolSpecs.map((spec) => [spec.name, spec]))
  const instances = new Map<string, object>()
  const retireShellOwner = (agentId: string) => {
    const instance = instances.get(agentId)
    if (instance !== undefined) arcanist.releaseShellAgent(agentId, instance)
    instances.delete(agentId)
  }
  const call: Harness['call'] = (name, args, agentId = 'parent', program) => {
    const instance = options.shellRecovery ? (instances.get(agentId) ?? {}) : undefined
    if (instance !== undefined && !instances.has(agentId)) {
      instances.set(agentId, instance)
      arcanist.claimShellAgent(agentId, instance)
    }
    const spec = specs.get(name)
    if (spec === undefined) throw new Error(`missing spec ${name}`)
    return spec.execute(
      args,
      arcanist.contextFor({
        agentId,
        signal: new AbortController().signal,
        log: () => {},
        ...(instance === undefined ? {} : { agentInstance: instance }),
        ...(program === undefined ? {} : { program }),
        ...(options.checkMemorySnapshot === undefined
          ? {}
          : { checkMemorySnapshot: options.checkMemorySnapshot }),
      }),
    )
  }
  const listWorkspaces = async (agentId = 'parent'): Promise<void> => {
    await call('ws_ls', {}, agentId)
  }
  return {
    access,
    arcanist,
    call,
    clock,
    index,
    listWorkspaces,
    nodes,
    retireShellOwner,
    rpcCalls,
    routes,
    workspaces,
  }
}

function storedPath(produced: Produced): string {
  const stored = produced.execution?.stored
  if (stored === undefined) throw new Error('expected a registered result receipt')
  expect(stored.target).toBe('result')
  expect(stored.path).toMatch(LOGICAL)
  expect(stored).not.toHaveProperty('id')
  return stored.path
}

interface Harness {
  readonly access: MemoryAgentAccessStore
  readonly arcanist: Arcanist
  readonly call: (
    name: string,
    args: object,
    agentId?: string,
    program?: CallContext['program'],
  ) => Promise<Produced>
  readonly clock: TestClock
  readonly index: TestIndex
  readonly listWorkspaces: (agentId?: string) => Promise<void>
  readonly nodes: Map<string, NodeRecord>
  readonly retireShellOwner: (agentId: string) => void
  readonly rpcCalls: RecordedCall[]
  readonly routes: Record<string, RouteHandler>
  readonly workspaces: Map<string, WorkspaceRow[]>
}

type RouteHandler = (
  node: string,
  params: Record<string, unknown>,
  requestOptions: unknown,
) => unknown

function failureOf(produced: Produced): Json {
  expect(produced.isError).toBe(true)
  return produced.value
}

async function storedShell(
  harness: Harness,
  target: string,
  id: string,
  agentId = 'parent',
): Promise<{ path: string; produced: Produced }> {
  harness.routes['shell.run'] = () => shellResult(id)
  const produced = await harness.call(
    'shell',
    { target, command: 'echo ok', timeout_ms: 20_000 },
    agentId,
  )
  return { path: storedPath(produced), produced }
}

export {
  IDLE_MS,
  LIFETIME_MS,
  failureOf,
  hostMcpOf,
  hostOverflow,
  hostProvider,
  makeAccess,
  makeHarness,
  readPage,
  resultFacts,
  shellResult,
  shellStarted,
  storedPath,
  storedShell,
  testClock,
  testIndex,
}
export type {
  Harness,
  HarnessOptions,
  NodeRecord,
  RecordedCall,
  Retention,
  RouteHandler,
  TestClock,
  TestIndex,
  WorkspaceRow,
}
