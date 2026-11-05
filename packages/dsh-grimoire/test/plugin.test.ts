/**
 * The plugin as the model meets it: configuration in, canonical `res` resources
 * out, over a real socket.
 *
 * The cordis side is a stub because what matters here is the plugin's own
 * choices — which heartbeat it advertises, which path grammar it accepts, and
 * which link a node id resolves to after a takeover. The transport, the
 * handshake, and the heartbeat are the real ones.
 */
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { Context } from '@deepseek-ai/cordis'
import { HarnessError } from '@deepseek-ai/dsh-llm'
import type { WebUpgradeRoute } from '@deepseek-ai/dsh-host-webserver'
import type { ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Config, apply } from '#src/index'
import { RESULT_MAX_BYTES_PER_AGENT, RESULT_TTL_MS } from '#src/results/store'
import {
  HEARTBEAT_PING_INTERVAL_MS,
  HEARTBEAT_PONG_TIMEOUT_MS,
  SIGIL_WS_PATH,
  type NodeMeta,
} from 'sigil'
import {
  connectFakeNode,
  keypair,
  recordingLogger,
  waitFor,
  type FakeNode,
  type FakeNodeOptions,
  type LogLine,
} from 'sigil/testing'

/** The `list` result the tool's JSON schema declares. */
interface NodeListResult {
  readonly action: string
  readonly path: string
  readonly total: number
  readonly nodes: NodeMeta[]
}

/** The `status` result the tool's JSON schema declares. */
interface NodeStatusResult {
  readonly action: string
  readonly path: string
  readonly node: NodeMeta
}

/** Every tool execution in these tests is uncancelled. */
const EXEC = { signal: new AbortController().signal } as unknown as ToolRunContext

/** A running plugin: its socket endpoint, its registered tool, and its log. */
interface PluginHost {
  readonly url: string
  readonly tool: ToolDefinition
  readonly logs: LogLine[]
  close(): Promise<void>
}

const hosts: PluginHost[] = []
const nodes: FakeNode[] = []

/** Start the plugin against a stub context and a real HTTP server. */
async function servePlugin(config: Config): Promise<PluginHost> {
  const logs: LogLine[] = []
  const routes: WebUpgradeRoute[] = []
  const tools: ToolDefinition[] = []
  const disposers: Array<() => unknown> = []
  const ctx = {
    logger: () => recordingLogger(logs),
    effect: (callback: () => () => unknown) => {
      disposers.push(callback())
    },
    webServer: {
      registerUpgrade: (route: WebUpgradeRoute) => {
        routes.push(route)
        return () => {
          const index = routes.indexOf(route)
          if (index >= 0) routes.splice(index, 1)
        }
      },
    },
    tools: {
      register: (tool: ToolDefinition) => {
        tools.push(tool)
      },
    },
    // No agents exist in this test; the remote `read` is installed per agent,
    // so the global surface here is the `res` tool alone.
    agents: { list: () => [] },
    on: () => () => {},
    // No storage facility is mounted here, so a fiber waiting for one stays
    // pending and its callback — the global-layer open — never runs.
    inject: () => undefined,
  } as unknown as Context

  apply(ctx, config)
  expect(routes.map((route) => route.path)).toEqual([SIGIL_WS_PATH])
  expect(tools).toHaveLength(1)

  const server = createServer()
  server.on('upgrade', (req, socket, head) => {
    void routes[0].handler(req, socket, head)
  })
  const listening = Promise.withResolvers<void>()
  server.listen(0, '127.0.0.1', listening.resolve)
  await listening.promise
  const address = server.address() as AddressInfo
  const host: PluginHost = {
    url: `ws://127.0.0.1:${address.port}${SIGIL_WS_PATH}`,
    tool: tools[0],
    logs,
    async close() {
      for (const dispose of disposers) await dispose()
      const closed = Promise.withResolvers<void>()
      server.close(() => {
        closed.resolve()
      })
      await closed.promise
    },
  }
  hosts.push(host)
  return host
}

/** The broad per-test grant the socket scenarios need to address their nodes. */
function broadGrants(trusted: Config['trusted']): Config['grants'] {
  return {
    default: {
      nodes: trusted.map((entry) => ({
        name: entry.name,
        roots: ['/'],
        capabilities: ['shell', 'lsp', 'mcp'] as const,
      })),
    },
  }
}

/** Start the plugin with one trust list, validated the way the loader would. */
async function serveTrusted(trusted: Config['trusted']): Promise<PluginHost> {
  return servePlugin(Config({ trusted, grants: broadGrants(trusted) }))
}

/** A stub context that only records what the plugin registers on it. */
function stubContext(): {
  readonly ctx: Context
  readonly routes: WebUpgradeRoute[]
  readonly tools: ToolDefinition[]
} {
  const routes: WebUpgradeRoute[] = []
  const tools: ToolDefinition[] = []
  const ctx = {
    logger: () => recordingLogger([]),
    effect: () => () => {},
    webServer: {
      registerUpgrade: (route: WebUpgradeRoute) => {
        routes.push(route)
        return () => {}
      },
    },
    tools: {
      register: (tool: ToolDefinition) => {
        tools.push(tool)
      },
    },
    agents: { list: () => [] },
    on: () => () => {},
    // No storage facility is mounted here, so a fiber waiting for one stays
    // pending and its callback — the global-layer open — never runs.
    inject: () => undefined,
  } as unknown as Context
  return { ctx, routes, tools }
}

/** Connect one fake node and track it for teardown. */
function connect(host: PluginHost, options: Omit<FakeNodeOptions, 'url'>): FakeNode {
  const created = connectFakeNode({ ...options, url: host.url })
  nodes.push(created)
  return created
}

/** Call `list` and hand back its declared shape. */
async function callList(host: PluginHost, path: string): Promise<NodeListResult> {
  return (await host.tool.execute({ action: 'list', path }, EXEC)) as NodeListResult
}

/** Call `status` and hand back its declared shape. */
async function callStatus(host: PluginHost, path: string): Promise<NodeStatusResult> {
  return (await host.tool.execute({ action: 'status', path }, EXEC)) as NodeStatusResult
}

afterEach(async () => {
  await Promise.all(hosts.splice(0).map(async (host) => host.close()))
  for (const node of nodes.splice(0)) node.close()
})

describe('plugin configuration', () => {
  it('fills the protocol heartbeat and aggregate-search defaults', () => {
    // The host validates raw patch data with this schema; `as Config` stands in
    // for the untyped row the loader hands over.
    expect(Config({})).toEqual({
      trusted: [],
      heartbeat: {
        pingIntervalMs: HEARTBEAT_PING_INTERVAL_MS,
        pongTimeoutMs: HEARTBEAT_PONG_TIMEOUT_MS,
      },
      search: {
        maxMachines: 8,
        fraction: 0.5,
        maxRootsPerMachine: 4,
        concurrency: 4,
        deadlineMs: 30_000,
        maxResultsPerRoot: 50,
      },
      // Format-on-write is a deployment choice and starts off; Arcanist's
      // configuration hints start on, because a workspace with no servers is
      // otherwise silent about why `lsp` finds nothing.
      lsp: { formatOnWrite: false, configHints: true },
      // A protected change waits the frozen two minutes for a human answer.
      approval: { promptMs: 120_000 },
      grants: {},
      results: {
        ttlMs: RESULT_TTL_MS,
        maxBytesPerAgent: RESULT_MAX_BYTES_PER_AGENT,
      },
    })
  })

  it('enables format-on-write only when the configuration says so', () => {
    expect(Config({ lsp: { formatOnWrite: true } }).lsp.formatOnWrite).toBe(true)
    expect(Config({}).lsp.formatOnWrite).toBe(false)
    expect(() => Config({ lsp: { formatOnWrite: 'yes' } })).toThrow()
  })

  it('keeps configuration hints independent of format-on-write', () => {
    expect(Config({}).lsp.configHints).toBe(true)
    expect(Config({ lsp: { configHints: false } }).lsp.configHints).toBe(false)
    expect(Config({ lsp: { formatOnWrite: true } }).lsp.configHints).toBe(true)
    expect(() => Config({ lsp: { configHints: 'yes' } })).toThrow()
  })

  it('keeps an explicit heartbeat and refuses a zero interval', () => {
    const resolved = Config({
      trusted: [],
      heartbeat: { pingIntervalMs: 5, pongTimeoutMs: 25 },
    })
    expect(resolved.heartbeat).toEqual({ pingIntervalMs: 5, pongTimeoutMs: 25 })
    expect(() => Config({ heartbeat: { pingIntervalMs: 0 } })).toThrow()
  })

  it('preserves fraction null as the opt-out instead of replacing it with the default', () => {
    const resolved = Config({ search: { fraction: null } })
    expect(resolved.search.fraction).toBeNull()
    expect(Config({ search: { maxMachines: 3 } }).search.fraction).toBe(0.5)
  })

  it('requires an alias on every trusted row', () => {
    const { publicKey } = keypair()
    // No default and no fallback to the node's self-reported name: a row without
    // an alias is bad configuration, not a row to complete at runtime.
    expect(() => Config({ trusted: [{ key: publicKey }] })).toThrow()
  })

  it('refuses a broken trust list before anything is registered', () => {
    const { publicKey } = keypair()
    const other = keypair()
    const rowWithoutName = { key: publicKey } as unknown as Config['trusted'][number]
    const heartbeat = {
      pingIntervalMs: HEARTBEAT_PING_INTERVAL_MS,
      pongTimeoutMs: HEARTBEAT_PONG_TIMEOUT_MS,
    }
    const cases: readonly [Config['trusted'], RegExp][] = [
      [[rowWithoutName], /name is required/],
      [[{ name: 'Alpha', key: publicKey }], /must be lowercase letters/],
      [
        [
          { name: 'alpha', key: publicKey },
          { name: 'alpha', key: other.publicKey },
        ],
        /duplicate name/,
      ],
      [
        [
          { name: 'alpha', key: publicKey },
          { name: 'beta', key: publicKey },
        ],
        /duplicate public key/,
      ],
    ]
    for (const [trusted, detail] of cases) {
      const { ctx, routes, tools } = stubContext()
      // `apply` gets the row directly, as if a schema had let it through: the
      // plugin must refuse the list itself, before the upgrade route or the
      // `res` tool exists, so nothing is half-served.
      expect(() => apply(ctx, { trusted, heartbeat } as Config), String(detail)).toThrow(detail)
      expect(routes, String(detail)).toEqual([])
      expect(tools, String(detail)).toEqual([])
    }
  })
})

describe('plugin over a real socket', () => {
  it('addresses a node by its configured alias, not its self-reported name', async () => {
    const keys = keypair()
    const host = await serveTrusted([{ name: 'workstation', key: keys.publicKey }])
    // The node calls itself `alpha`; the alias in configuration is the address.
    connect(host, { keys, name: 'alpha' })
    await waitFor(() => host.logs.some((line) => line.message.includes('is online')))

    const meta = await callList(host, 'res://node/workstation/meta')
    expect(meta.nodes[0]).toMatchObject({ node_id: 'node-1', name: 'workstation' })
    // `res` decides this one locally, so `fail()` already raised a dsh
    // `HarnessError`: the boundary must rethrow it unchanged instead of wrapping
    // it a second time.
    const unknown = await callList(host, 'res://node/alpha/meta').catch((error: unknown) => error)
    expect(unknown).toBeInstanceOf(HarnessError)
    expect(unknown).toMatchObject({ code: 'node_unknown' })
    expect((unknown as { cause?: unknown }).cause).toBeUndefined()
  })

  it('advertises the configured heartbeat in welcome', async () => {
    const keys = keypair()
    const host = await servePlugin(
      Config({
        trusted: [{ name: 'alpha', key: keys.publicKey }],
        heartbeat: { pingIntervalMs: 40, pongTimeoutMs: 90 },
      }),
    )
    const node = connect(host, { keys })
    expect((await node.welcome).heartbeat).toEqual({
      ping_interval_ms: 40,
      pong_timeout_ms: 90,
    })
  })

  it('lists the registry and one node meta through canonical resources', async () => {
    const keys = keypair()
    const host = await serveTrusted([{ name: 'alpha', key: keys.publicKey }])
    connect(host, { keys })
    await waitFor(() => host.logs.some((line) => line.message.includes('is online')))

    const all = await callList(host, 'res://node')
    expect(all).toMatchObject({ action: 'list', path: 'res://node', total: 1 })
    expect(all.nodes[0]).toMatchObject({
      node_id: 'node-1',
      name: 'alpha',
      // The listing carries the node's own OS and its full shell map, so a
      // caller can read why an omitted family resolves the way it does.
      os: 'linux',
      shells: { bash: { available: true, path: '/bin/bash' } },
      arch: 'x86_64',
      status: 'online',
      capabilities: ['node.ping'],
    })

    expect((await callList(host, 'res://node/al*')).total).toBe(1)
    expect(await callList(host, 'res://node/zzz*')).toMatchObject({ total: 0, nodes: [] })

    const meta = await callList(host, 'res://node/alpha/meta')
    expect(meta).toMatchObject({ action: 'list', total: 1 })
    expect(meta.nodes[0].node_id).toBe('node-1')

    await expect(callList(host, 'res://node/ghost/meta')).rejects.toMatchObject({
      code: 'node_unknown',
    })
    for (const path of ['res://node/alpha/status', 'res://node/alpha/meta/x', 'res://node']) {
      if (path === 'res://node') continue
      await expect(callList(host, path)).rejects.toMatchObject({ code: 'path_invalid' })
    }
  })

  it('proves liveness through the canonical status resource', async () => {
    const keys = keypair()
    const host = await serveTrusted([{ name: 'alpha', key: keys.publicKey }])
    const node = connect(host, { keys })
    await node.welcome

    const status = await callStatus(host, 'res://node/alpha/status')
    expect(status).toMatchObject({ action: 'status', path: 'res://node/alpha/status' })
    expect(status.node).toMatchObject({ node_id: 'node-1', status: 'online' })
    expect(node.requests.map((request) => request.method)).toEqual(['node.ping'])

    // The bare name is a glob, never an implicit status alias.
    await expect(callStatus(host, 'res://node/alpha')).rejects.toMatchObject({
      code: 'path_invalid',
    })
    await expect(callStatus(host, 'res://node/ghost/status')).rejects.toMatchObject({
      code: 'node_unknown',
    })
  })

  it('reports a node offline once its socket is gone', async () => {
    const keys = keypair()
    const host = await serveTrusted([{ name: 'alpha', key: keys.publicKey }])
    const node = connect(host, { keys })
    await node.welcome

    node.close()
    await vi.waitFor(async () => {
      const meta = await callList(host, 'res://node/alpha/meta')
      expect(meta.nodes[0].status).toBe('offline')
    })
    await expect(callStatus(host, 'res://node/alpha/status')).rejects.toMatchObject({
      code: 'node_offline',
    })
  })

  it('routes status to the replacement after a same-id takeover', async () => {
    const keys = keypair()
    const host = await serveTrusted([{ name: 'alpha', key: keys.publicKey }])
    const first = connect(host, { keys, answer: () => {} })
    await first.welcome
    const second = connect(host, { keys })
    await second.welcome
    expect((await first.closed).code).toBe(4003)

    const status = await callStatus(host, 'res://node/alpha/status')
    expect(status.node.status).toBe('online')
    expect(second.requests).toHaveLength(1)
    expect(first.requests).toHaveLength(0)
  })
})
