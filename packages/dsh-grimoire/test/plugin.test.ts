/**
 * The plugin as the model meets it: configuration in, field-based tool results
 * out, over a real socket.
 *
 * The cordis side is the shared test host, because the surface is now Agent
 * scoped: every tool resolves an Agent's anchor, so a test observes what one
 * Agent can call. What stays plugin-level here is the configuration schema, the
 * trust list that must be refused before anything is served, the heartbeat the
 * node is told about, and the routing rules — an alias from configuration, the
 * registry's offline record, and a same-id takeover — which the `node` and
 * `workspace` tools report without any `res://` address in sight.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { WebUpgradeRoute } from '@deepseek-ai/dsh-host-webserver'
import type { ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Config, apply } from '#src/index'
import { RESULT_MAX_BYTES_PER_AGENT, RESULT_TTL_MS } from '#src/results/store'
import type { NodeMeta } from 'sigil'
import { HEARTBEAT_PING_INTERVAL_MS, HEARTBEAT_PONG_TIMEOUT_MS, SIGIL_WS_PATH } from 'sigil'
import {
  connectFakeNode,
  keypair,
  recordingLogger,
  waitFor,
  type FakeNode,
  type KeyMaterial,
} from 'sigil/testing'
import { startPlugin, type FakeAgent, type PluginHost } from './support/plugin.js'

/** The canonical outcome every adapter tool returns. */
interface Canonical<Value> {
  readonly value: Value
  readonly content: readonly { readonly type: 'text'; readonly text: string }[]
  readonly isError: boolean
}

/** One node row as the `node` tool reports it. */
interface NodeValue {
  readonly name: string
  readonly online: boolean
  readonly nodeId?: string
  readonly machine?: string
  readonly capabilities?: readonly string[]
}

/** Every tool execution in these tests is uncancelled and belongs to its Agent. */
function execFor(agent: FakeAgent): ToolRunContext {
  return {
    signal: new AbortController().signal,
    agent,
    token: Symbol('call'),
  } as unknown as ToolRunContext
}

const hosts: PluginHost[] = []
const nodes: FakeNode[] = []

afterEach(async () => {
  await Promise.all(hosts.splice(0).map(async (host) => host.close()))
  for (const node of nodes.splice(0)) node.close()
})

/** Start the plugin with one trusted alias and one Agent installed. */
async function serve(
  options: {
    readonly heartbeat?: Config['heartbeat']
    readonly name?: string
    readonly keys?: KeyMaterial
  } = {},
): Promise<{ host: PluginHost; agent: FakeAgent; keys: KeyMaterial }> {
  const keys = options.keys ?? keypair()
  const host = await startPlugin({
    trusted: [{ name: options.name ?? 'alpha', key: keys.publicKey }],
    heartbeat: options.heartbeat,
  })
  hosts.push(host)
  return { host, agent: host.createAgent('agent-1'), keys }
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
function connect(
  host: PluginHost,
  options: { readonly keys: KeyMaterial; readonly name?: string },
): FakeNode {
  const created = connectFakeNode({
    url: host.url,
    keys: options.keys,
    ...(options.name === undefined ? {} : { name: options.name }),
  })
  nodes.push(created)
  return created
}

function tool(host: PluginHost, agent: FakeAgent, name: string): ToolDefinition {
  const found = host.tool(agent.id, name)
  if (found === undefined) throw new Error(`${agent.id} cannot resolve ${name}`)
  return found
}

/** Call `node`, with or without a name. */
async function callNode(
  host: PluginHost,
  agent: FakeAgent,
  name?: string,
): Promise<Canonical<{ readonly nodes: readonly NodeMeta[] } & NodeValue>> {
  return (await tool(host, agent, 'node').execute(
    name === undefined ? {} : { name },
    execFor(agent),
  )) as Canonical<{ readonly nodes: readonly NodeMeta[] } & NodeValue>
}

/** List the workspaces of one node through the field tool. */
async function listWorkspaces(
  host: PluginHost,
  agent: FakeAgent,
  node: string,
): Promise<Canonical<{ readonly workspaces: readonly unknown[] }>> {
  return (await tool(host, agent, 'workspace').execute(
    { action: 'list', node },
    execFor(agent),
  )) as Canonical<{ readonly workspaces: readonly unknown[] }>
}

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
      // plugin must refuse the list itself, before the upgrade route or any
      // tool exists, so nothing is half-served.
      expect(() => apply(ctx, { trusted, heartbeat } as Config), String(detail)).toThrow(detail)
      expect(routes, String(detail)).toEqual([])
      expect(tools, String(detail)).toEqual([])
    }
  })
})

describe('plugin over a real socket', () => {
  it('addresses a node by its configured alias, not its self-reported name', async () => {
    const { host, agent, keys } = await serve({ name: 'workstation' })
    // The node calls itself `alpha`; the alias in configuration is the address.
    connect(host, { keys, name: 'alpha' })
    await waitFor(() => host.logs.some((line) => line.message.includes('is online')))

    const listed = await callNode(host, agent)
    const rows = listed.value.nodes as unknown as readonly NodeValue[]
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ name: 'workstation', online: true })

    const info = await callNode(host, agent, 'workstation')
    expect(info.value).toMatchObject({ name: 'workstation', online: true })

    // The self-reported name is not an address: no record answers to it.
    await expect(callNode(host, agent, 'alpha')).rejects.toMatchObject({ code: 'node_unknown' })
  })

  it('advertises the configured heartbeat in welcome', async () => {
    const { host, keys } = await serve({
      heartbeat: { pingIntervalMs: 40, pongTimeoutMs: 90 },
    })
    const node = connect(host, { keys })
    expect((await node.welcome).heartbeat).toEqual({
      ping_interval_ms: 40,
      pong_timeout_ms: 90,
    })
  })

  it('reports one node identity and its capabilities through the node tool', async () => {
    const { host, agent, keys } = await serve()
    const node = connect(host, { keys })
    await node.welcome
    await waitFor(() => host.logs.some((line) => line.message.includes('is online')))

    const info = await callNode(host, agent, 'alpha')
    expect(info.value).toMatchObject({
      nodeId: 'node-1',
      name: 'alpha',
      online: true,
      capabilities: ['node.ping'],
    })
    // A registry read answers from this process, so the node hears nothing.
    expect(node.requests).toHaveLength(0)

    await expect(callNode(host, agent, 'ghost')).rejects.toMatchObject({ code: 'node_unknown' })
  })

  it('keeps the record addressable and reports it offline once its socket is gone', async () => {
    const { host, agent, keys } = await serve()
    const node = connect(host, { keys })
    await node.welcome
    await waitFor(() => host.logs.some((line) => line.message.includes('is online')))

    expect((await callNode(host, agent, 'alpha')).value).toMatchObject({ online: true })

    node.close()
    await vi.waitFor(async () => {
      const info = await callNode(host, agent, 'alpha')
      expect(info.value).toMatchObject({ online: false, nodeId: 'node-1' })
    })
  })

  it('routes requests to the replacement after a same-id takeover', async () => {
    const { host, agent, keys } = await serve()
    const first = connect(host, { keys, name: 'alpha' })
    await first.welcome
    const second = connect(host, { keys, name: 'alpha' })
    await second.welcome
    expect((await first.closed).code).toBe(4003)

    // Anything that reaches the node goes through the live link, so a request is
    // the observable half of "the replacement owns the alias".
    const listed = await listWorkspaces(host, agent, 'alpha')
    expect(listed.value.workspaces).toEqual([])
    expect(second.requests.map((request) => request.method)).toEqual(['workspace.list'])
    expect(first.requests).toHaveLength(0)
    expect(SIGIL_WS_PATH).toBe('/sigil')
  })
})
