import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  HEARTBEAT_PING_INTERVAL_MS,
  HEARTBEAT_PONG_TIMEOUT_MS,
  NOTIFY_CONFIG_CHANGED,
  SIGIL_WS_PATH,
} from 'sigil'
import { connectFakeNode, keypair, recordingLogger, waitFor } from 'sigil/testing'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { Config, apply } from '#dsh-grimoire/index'

import { executeTool, startPlugin, toolExecution } from './support/plugin.js'

import type { Context } from '@deepseek-ai/cordis'
import type { WebUpgradeRoute } from '@deepseek-ai/dsh-host-webserver'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import type { ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { FakeNode, KeyMaterial } from 'sigil/testing'

import type { FakeAgent, PluginHost } from './support/plugin.js'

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

/** One node listing row. */
interface NodeListing {
  readonly nodes: readonly NodeValue[]
  readonly total: number
}

/** Every tool execution in these tests is uncancelled and belongs to its Agent. */
function execFor(agent: FakeAgent): ToolRunContext {
  return toolExecution(agent)
}

function messageText(content: UserMessage['content'] | undefined): string {
  return (content ?? []).map((block) => (block.type === 'text' ? block.text : '')).join('\n')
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
    /** Host-plane MCP servers this deployment configures. */
    readonly mcp?: Config['mcp']
    /** Host result directory; `false` keeps the plugin's own default. */
    readonly results?: Config['results'] | false
  } = {},
): Promise<{ host: PluginHost; agent: FakeAgent; keys: KeyMaterial }> {
  const keys = options.keys ?? keypair()
  const host = await startPlugin({
    trusted: [{ name: options.name ?? 'alpha', key: keys.publicKey }],
    heartbeat: options.heartbeat,
    ...(options.mcp === undefined ? {} : { mcp: options.mcp }),
    ...(options.results === undefined ? {} : { results: options.results }),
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
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the stub implements only the Cordis surface these plugin configuration tests read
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
      register: (definition: ToolDefinition) => {
        tools.push(definition)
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

/** Call `node_ls`, the flat listing. */
async function callNode(host: PluginHost, agent: FakeAgent): Promise<Canonical<NodeListing>> {
  return await executeTool<NodeListing>(tool(host, agent, 'node_ls'), {}, execFor(agent))
}

/** Read one node's identity through `node_info`, addressed as a node target. */
async function nodeInfo(
  host: PluginHost,
  agent: FakeAgent,
  name: string,
): Promise<Canonical<NodeValue>> {
  return await executeTool<NodeValue>(
    tool(host, agent, 'node_info'),
    { target: `node:${name}` },
    execFor(agent),
  )
}

/** What one failed flat call carries in `value`. */
interface Failure {
  readonly code: string
  readonly message: string
  readonly data?: Record<string, unknown>
}

/** Run one call that must fail and return its coded body. */
async function failure(
  definition: ToolDefinition,
  args: object,
  exec: ToolRunContext,
): Promise<Failure> {
  const outcome = await executeTool<Failure>(definition, args, exec)
  expect(outcome.isError).toBe(true)
  return outcome.value
}

/**
 * Whether a notice or tool result carries a raw control or direction character
 * (the ordinary newline separators aside).
 */
function hasRawControl(value: string): boolean {
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0
    if (
      (code <= 0x1f && code !== 0x0a) ||
      (code >= 0x7f && code <= 0x9f) ||
      code === 0x2028 ||
      code === 0x2029 ||
      (code >= 0x202a && code <= 0x202e) ||
      (code >= 0x2066 && code <= 0x2069)
    ) {
      return true
    }
  }
  return false
}

/** List the workspaces of one node through `ws_ls`. */
async function listWorkspaces(
  host: PluginHost,
  agent: FakeAgent,
  node: string,
): Promise<Canonical<{ readonly workspaces: readonly unknown[] }>> {
  return await executeTool<{ readonly workspaces: readonly unknown[] }>(
    tool(host, agent, 'ws_ls'),
    { target: `node:${node}` },
    execFor(agent),
  )
}

/**
 * The plugin as the model meets it: configuration in, field-based tool results
 * out, over a real socket.
 *
 * The cordis side is the shared test host, because the surface is now Agent
 * scoped: every tool resolves the Agent's default target, so a test observes what one
 * Agent can call. What stays plugin-level here is the configuration schema, the
 * trust list that must be refused before anything is served, the heartbeat the
 * node is told about, and the routing rules — an alias from configuration, the
 * registry's offline record, and a same-id takeover — which the `node` and
 * `workspace` tools report without any virtual address in sight.
 */
describe('plugin configuration', () => {
  it('fills the protocol defaults', () => {
    // The host validates raw patch data with this schema; `as Config` stands in
    // for the untyped row the loader hands over.
    const config = Config({})
    expect(config.heartbeat).toEqual({
      pingIntervalMs: HEARTBEAT_PING_INTERVAL_MS,
      pongTimeoutMs: HEARTBEAT_PONG_TIMEOUT_MS,
    })
    // A trust list is opt-in, but the handshake path must never read through a
    // missing array: an absent section defaults to "trust nobody".
    expect(config.trusted).toEqual([])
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

  it('rejects an invalid Code Mode selection instead of enabling the executor', () => {
    expect(() => Config({ codeMode: { enabled: 'yes' } })).toThrow()
  })

  it('refuses a required executor before exposing a service when isolation is missing', () => {
    const { ctx, routes } = stubContext()
    const missing = mkdtempSync(join(tmpdir(), 'grimoire-kernel-missing-'))
    vi.stubEnv('PATH', '')
    vi.stubEnv('DSH_HOME', missing)
    if (process.platform === 'win32') vi.stubEnv('CARGO_TARGET_DIR', missing)
    try {
      expect(() => apply(ctx, Config({ codeMode: { enabled: true } }))).toThrow(
        process.platform === 'win32'
          ? /Code Mode required but unavailable: familiar-kernel\.exe is missing/u
          : /Code Mode required but unavailable: .*(?:flock|Linux)/u,
      )
      expect(routes).toEqual([])
    } finally {
      vi.unstubAllEnvs()
      rmSync(missing, { recursive: true, force: true })
    }
  })

  it('hides an unavailable executor by default but keeps the node service usable', async () => {
    const warning = vi.spyOn(process.stderr, 'write').mockReturnValue(true)
    const missing = mkdtempSync(join(tmpdir(), 'grimoire-kernel-missing-'))
    vi.stubEnv('PATH', '')
    if (process.platform === 'win32') vi.stubEnv('CARGO_TARGET_DIR', missing)
    try {
      const { host, agent, keys } = await serve()
      expect(host.tool(agent.id, 'code_mode')).toBeUndefined()
      expect(warning).toHaveBeenCalledWith(
        expect.stringMatching(
          process.platform === 'win32'
            ? /Code Mode disabled .*auto.*familiar-kernel\.exe is missing/u
            : /Code Mode disabled .*auto.*(?:flock|Linux)/u,
        ),
      )
      connect(host, { keys })
      await waitFor(() => host.logs.some((line) => line.message.includes('is online')))
      expect((await callNode(host, agent)).value.nodes).toMatchObject([{ name: 'alpha' }])
    } finally {
      warning.mockRestore()
      vi.unstubAllEnvs()
      rmSync(missing, { recursive: true, force: true })
    }
  })

  it('does not advertise a Kernel that cannot fit in the configured pool', async () => {
    const host = await startPlugin({ trusted: [], codeMode: { memoryMiB: 64, totalMiB: 32 } })
    hosts.push(host)
    const agent = host.createAgent('limited')
    expect(host.tool(agent.id, 'code_mode')).toBeUndefined()
    expect(() =>
      apply(
        stubContext().ctx,
        Config({ codeMode: { enabled: true, memoryMiB: 64, totalMiB: 32 } }),
      ),
    ).toThrow(/codeMode.totalMiB/u)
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
    const heartbeat = {
      pingIntervalMs: HEARTBEAT_PING_INTERVAL_MS,
      pongTimeoutMs: HEARTBEAT_PONG_TIMEOUT_MS,
    }
    const cases: readonly [readonly unknown[], RegExp][] = [
      [[{ key: publicKey }], /name is required/],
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
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- apply receives a schema-invalid row directly, as a broken loader would
      expect(() => apply(ctx, { trusted, heartbeat } as unknown as Config), String(detail)).toThrow(
        detail,
      )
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
    const rows = listed.value.nodes
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ name: 'workstation', online: true })

    const info = await nodeInfo(host, agent, 'workstation')
    expect(info.value).toMatchObject({ name: 'workstation', online: true })

    // The self-reported name is not an address: no record answers to it.
    expect(
      await failure(tool(host, agent, 'node_info'), { target: 'node:alpha' }, execFor(agent)),
    ).toMatchObject({ code: 'node_unknown' })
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

    const info = await nodeInfo(host, agent, 'alpha')
    expect(info.value).toMatchObject({
      nodeId: 'node-1',
      name: 'alpha',
      online: true,
      capabilities: ['node.ping'],
    })
    // A registry read answers from this process, so the node hears nothing.
    expect(node.requests).toHaveLength(0)

    expect(
      await failure(tool(host, agent, 'node_info'), { target: 'node:ghost' }, execFor(agent)),
    ).toMatchObject({ code: 'node_unknown' })
  })

  it('keeps the record addressable and reports it offline once its socket is gone', async () => {
    const { host, agent, keys } = await serve()
    const node = connect(host, { keys })
    await node.welcome
    await waitFor(() => host.logs.some((line) => line.message.includes('is online')))

    expect((await nodeInfo(host, agent, 'alpha')).value).toMatchObject({ online: true })

    node.close()
    await vi.waitFor(async () => {
      const info = await nodeInfo(host, agent, 'alpha')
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

/**
 * The host plane as this plugin mounts it: trusted MCP configuration, the host's
 * own result directory, and the `global` target of the MCP tools.
 *
 * Nothing here reaches a node. A `global` call either answers from the servers
 * this process connected to or refuses with the reason it cannot — never by borrowing
 * a node the caller did not name.
 */
describe('host plane', () => {
  it('keeps the configured MCP map and result directory through the schema', () => {
    const config = Config({
      mcp: {
        alpha: {
          type: 'http',
          url: 'https://example.test/mcp',
          headers: { Authorization: 'Bearer ${TOKEN}' },
        },
      },
      results: { path: '/var/tmp/grimoire-results' },
    })
    expect(config.mcp).toEqual({
      alpha: {
        type: 'http',
        url: 'https://example.test/mcp',
        headers: { Authorization: 'Bearer ${TOKEN}' },
      },
    })
    expect(config.results).toEqual({ path: '/var/tmp/grimoire-results' })
    // A profile that spells neither section keeps no host servers and lets the
    // plugin resolve its own result directory.
    expect(Config({}).mcp).toEqual({})
    expect(Config({}).results).toEqual({})
  })

  it.each([{}, { type: 'stdio' }, { type: 'http', url: 'http://127.0.0.1:1/mcp' }])(
    'rejects a command at startup and on trusted updates without running it: %j',
    async (entry) => {
      const root = await mkdtemp(join(tmpdir(), 'grimoire-mcp-'))
      const marker = join(root, 'started')
      try {
        const { mcp } = Config({
          mcp: {
            spawned: {
              ...entry,
              command: process.execPath,
              args: [
                '-e',
                `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'started')`,
              ],
            },
          },
        })
        const start = await serve({ mcp })
        await vi.waitFor(() =>
          expect(
            start.host.logs.some(
              (line) =>
                line.level === 'warn' &&
                /host MCP runtime did not start: .*spawned/u.test(line.message),
            ),
          ).toBe(true),
        )
        expect(JSON.stringify(start.host.logs)).not.toContain(marker)
        const refused = await failure(
          tool(start.host, start.agent, 'reload'),
          {
            target: 'global',
            component: 'mcp',
            server: 'spawned',
            timeout_ms: 5000,
          },
          execFor(start.agent),
        )
        expect(refused.message).toContain('spawned')
        const recover = vi.fn()
        await start.host.events.waterfall(
          start.host.events.fiber,
          'internal/update',
          Config({
            trusted: [{ name: 'alpha', key: start.keys.publicKey }],
            lsp: { configHints: false },
          }),
          recover,
        )
        expect(recover).not.toHaveBeenCalled()
        const recovered = await executeTool<unknown>(
          tool(start.host, start.agent, 'mcp_ls'),
          { target: 'global' },
          execFor(start.agent),
        )
        expect(recovered.isError).toBe(false)
        expect(recovered.content[0]?.text).not.toContain('[config changed]')
        await start.host.close()

        const { host, agent, keys } = await serve()
        const restart = vi.fn()
        await host.events.waterfall(
          host.events.fiber,
          'internal/update',
          Config({
            trusted: [{ name: 'alpha', key: keys.publicKey }],
            lsp: { configHints: false },
            mcp,
          }),
          restart,
        )
        expect(restart).not.toHaveBeenCalled()
        const error = await failure(
          tool(host, agent, 'reload'),
          {
            target: 'global',
            component: 'mcp',
            server: 'spawned',
            timeout_ms: 5000,
          },
          execFor(agent),
        )
        expect(error.message).toContain('spawned')
        expect(JSON.stringify(error)).not.toContain(marker)
        await host.close()
        expect(existsSync(marker)).toBe(false)
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    },
  )

  it('coalesces trusted MCP updates, exposes pending status but does not publish tools or wake agents', async () => {
    const { host, agent, keys } = await serve()
    const child = host.createAgent('child', { origin: 'subagent' })
    const restart = vi.fn()
    const update = async (mcp: unknown) =>
      host.events.waterfall(
        host.events.fiber,
        'internal/update',
        Config({
          trusted: [{ name: 'alpha', key: keys.publicKey }],
          lsp: { configHints: false },
          mcp,
        }),
        restart,
      )
    const entry = { type: 'http', url: 'http://127.0.0.1:1/never-include-this-path' }
    await update({ transient: entry })
    await update({ books: entry })
    await waitFor(() => agent.injected.length > 0)
    expect(restart).not.toHaveBeenCalled()
    expect(child.injected).toEqual([])
    expect(agent.wakes).toEqual([])
    expect(agent.injected).toHaveLength(1)
    const content = agent.injected[0]?.content
    expect(content).toHaveLength(1)
    expect(content?.[0]?.type).toBe('text')
    expect(messageText(content)).toMatch(
      /\[config changed\] target=global\nmcp added: books .*reload .*"component":"mcp"/,
    )
    expect(JSON.stringify(content)).not.toMatch(/transient|127\.0\.0\.1|never-include/)
    const list = async () =>
      await executeTool<unknown>(tool(host, agent, 'mcp_ls'), { target: 'global' }, execFor(agent))
    const pending = await list()
    expect(pending.value).toMatchObject({ servers: [] })
    expect(pending.content[0]?.text).toContain('mcp added: books')
    await update({})
    expect((await list()).content[0]?.text).not.toContain('[config changed]')
    await host.events.waterfall(
      host.events.fiber,
      'internal/update',
      Config({ trusted: [] }),
      restart,
    )
    expect(restart).toHaveBeenCalledTimes(1)
  })

  it('addresses node changes by authenticated alias, dropping unbound workspaces and agents without access', async () => {
    const { host, agent, keys } = await serve()
    const child = host.createAgent('child', { origin: 'subagent' })
    const node = connectFakeNode({ url: host.url, keys, nodeId: 'node-1', name: 'untrusted' })
    nodes.push(node)
    await node.welcome
    const changes = [{ family: 'mcp', kind: 'removed', server: 'docs', url: 'do-not-forward' }]
    for (const workspace of ['unknown', null, 'proj\nspoofed']) {
      node.send({ type: 'notify', kind: NOTIFY_CONFIG_CHANGED, data: { workspace, changes } })
    }
    node.send({ type: 'notify', kind: NOTIFY_CONFIG_CHANGED, data: { node: 'spoofed', changes } })
    await waitFor(() => agent.injected.length > 0)
    expect(agent.injected).toHaveLength(1)
    const noticeContent = agent.injected[0]?.content
    expect(noticeContent).toHaveLength(1)
    expect(noticeContent?.[0]?.type).toBe('text')
    expect(messageText(noticeContent)).toContain('target=node:alpha\nmcp removed: docs')
    expect(JSON.stringify(agent.injected)).not.toMatch(/spoofed|untrusted|do-not-forward/)
    expect(child.injected).toEqual([])
    expect(node.requests).toEqual([])
  })

  it('delivers LSP notices and pending status for workspace-only server names', async () => {
    const { host, agent, keys } = await serve()
    const mixed = 'TypeScript Language Server'
    const unsafe = 'evil\nlsp added: spoofed\r\u0007'
    const changes = [
      { family: 'lsp', kind: 'added', server: mixed },
      { family: 'lsp', kind: 'modified', server: unsafe },
    ]
    const page = {
      text: '| Server | Status |\n| --- | --- |',
      first_line: 1,
      last_line: 2,
      total_lines: 2,
      truncated: false,
    }
    const info = {
      name: 'proj',
      path: '/roots/alpha/proj',
      status: 'running',
      lifecycle: 'open',
      holder_count: 1,
      lsp: [],
      mcp: [],
    }
    let node: FakeNode
    node = connectFakeNode({
      url: host.url,
      keys,
      nodeId: 'node-1',
      name: 'alpha',
      answer: (request) => {
        if (request.method === 'workspace.list') {
          node.send({ type: 'response', id: request.id, ok: true, result: { workspaces: [info] } })
          return
        }
        if (request.method === 'lsp.status') {
          node.send({
            type: 'response',
            id: request.id,
            ok: true,
            result: { workspace: 'proj', page, pending_config: changes },
          })
          return
        }
        if (request.method === 'workspace.status') {
          node.send({
            type: 'response',
            id: request.id,
            ok: true,
            result: { ...info, pending_config: changes, page },
          })
          return
        }
        node.send({ type: 'response', id: request.id, ok: true, result: {} })
      },
    })
    nodes.push(node)
    await node.welcome

    const listed = await listWorkspaces(host, agent, 'alpha')
    expect(listed.isError).toBe(false)

    node.send({
      type: 'notify',
      kind: NOTIFY_CONFIG_CHANGED,
      data: { workspace: 'proj', changes },
    })
    await waitFor(() => agent.injected.length > 0)
    expect(agent.injected).toHaveLength(1)
    const notice = agent.injected[0]?.content
    expect(notice).toHaveLength(1)
    expect(notice?.[0]?.type).toBe('text')
    expect(messageText(notice)).toContain(
      'lsp added: TypeScript Language Server (not applied). To apply: reload {"target":"ws:proj","component":"lsp","server":"TypeScript Language Server","timeout_ms":60000}',
    )
    const unsafeReload = `reload ${JSON.stringify({ target: 'ws:proj', component: 'lsp', server: unsafe, timeout_ms: 60000 })}`
    const noticeText = messageText(notice)
    expect(noticeText).toContain(`lsp modified: ${JSON.stringify(unsafe)}`)
    expect(noticeText).toContain(unsafeReload)
    expect(noticeText.split('\n')).toHaveLength(3)
    expect(hasRawControl(noticeText)).toBe(false)

    const lsp = await executeTool<unknown>(
      tool(host, agent, 'lsp_stat'),
      { target: 'ws:proj', timeout_ms: 10000 },
      execFor(agent),
    )
    expect(lsp.isError).toBe(false)
    const lspText = lsp.content[0]?.text ?? ''
    expect(lspText).toContain('[config changed] target=ws:proj')
    expect(lspText).toContain('lsp added: TypeScript Language Server')
    expect(lspText).toContain(unsafeReload)
    expect(hasRawControl(lspText)).toBe(false)

    const workspace = await executeTool<unknown>(
      tool(host, agent, 'ws_stat'),
      { target: 'ws:proj' },
      execFor(agent),
    )
    expect(workspace.isError).toBe(false)
    const workspaceText = workspace.content[0]?.text ?? ''
    expect(workspaceText).toContain('[config changed] target=ws:proj')
    expect(workspaceText).toContain('lsp added: TypeScript Language Server')
    expect(workspaceText).toContain(unsafeReload)
    expect(hasRawControl(workspaceText)).toBe(false)
  })

  it('opens the default result directory under the harness home', async () => {
    const home = await mkdtemp(join(tmpdir(), 'grimoire-dsh-home-'))
    const previous = process.env['DSH_HOME']
    process.env['DSH_HOME'] = home
    try {
      const { host } = await serve({ results: false })
      try {
        // `grimoire/results` under the Harness home, not the global files
        // domain and not a node path.
        const info = await stat(join(home, 'grimoire', 'results'))
        expect(info.isDirectory()).toBe(true)
        if (process.platform !== 'win32') expect(info.mode & 0o777).toBe(0o700)
      } finally {
        await host.close()
      }
    } finally {
      if (previous === undefined) delete process.env['DSH_HOME']
      else process.env['DSH_HOME'] = previous
      await rm(home, { recursive: true, force: true })
    }
  })

  it('keeps host results in the directory the configuration names', async () => {
    const root = await mkdtemp(join(tmpdir(), 'grimoire-results-'))
    try {
      const { host } = await serve({ results: { path: join(root, 'results') } })
      expect((await stat(join(root, 'results'))).isDirectory()).toBe(true)
      await host.close()
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})

describe('Agent disposal over live nodes', () => {
  it('releases the disposed Agent on every connected node with one finite wait', async () => {
    const { host, agent, keys } = await serve()
    const node = connect(host, { keys })
    await node.welcome

    host.disposeAgent(agent.id)

    await vi.waitFor(() => {
      expect(node.requests.some((request) => request.method === 'workspace.release')).toBe(true)
    })
    const release = node.requests.find((request) => request.method === 'workspace.release')
    expect(release?.params).toEqual({ agent: agent.id, timeout_ms: 30_000 })
    // The Agent label travels on the frame too, so the node's audit and its
    // lease identity name the same holder.
    expect(release?.agent).toBe(agent.id)
    expect(release?.deadline_ms).toBe(60_000)
  })

  it('logs a node that refuses the release and keeps disposing', async () => {
    const keys = keypair()
    const host = await startPlugin({
      trusted: [{ name: 'alpha', key: keys.publicKey }],
    })
    hosts.push(host)
    const agent = host.createAgent('agent-1')
    let node: FakeNode
    node = connectFakeNode({
      url: host.url,
      keys,
      answer: (request) => {
        if (request.method !== 'workspace.release') {
          node.send({ type: 'response', id: request.id, ok: true, result: {} })
          return
        }
        node.send({
          type: 'response',
          id: request.id,
          ok: false,
          error: { code: 'upstream_error', message: 'release refused' },
        })
      },
    })
    nodes.push(node)
    await node.welcome

    // Disposal has already committed in dsh: a node failure is a log line, not
    // an exception past the Agent's owner.
    expect(() => host.disposeAgent(agent.id)).not.toThrow()
    await vi.waitFor(() => {
      expect(
        host.logs.some(
          (line) => line.level === 'warn' && line.message.includes('workspace release for agent'),
        ),
      ).toBe(true)
    })
    expect(host.logs.some((line) => line.message.includes('release refused'))).toBe(true)
  })

  it('sends no release when only the plugin unloads', async () => {
    const { host, keys } = await serve()
    const node = connect(host, { keys })
    await node.welcome

    // A plugin reload keeps its Agents alive, so their leases must survive too:
    // unload closes the links without releasing anything.
    await host.close()
    hosts.splice(hosts.indexOf(host), 1)

    expect(node.requests.filter((request) => request.method === 'workspace.release')).toEqual([])
  })
})
