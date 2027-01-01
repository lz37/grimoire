import { CONTRACTS, OPERATIONS, createContractTools } from 'arcanist'
import { connectFakeNode, keypair, waitFor } from 'sigil/testing'
import { afterEach, describe, expect, it } from 'vitest'

import { toDshParameters } from '#dsh-grimoire/adapter/schema'

import { executeTool, startPlugin, toolExecution } from '../support/plugin.js'

import type { ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import type { Request, WeavedToSigil } from 'sigil'
import type { FakeNode } from 'sigil/testing'

import type { FakeAgent, PluginHost, ToolResult } from '../support/plugin.js'

const hosts: PluginHost[] = []
const nodes: FakeNode[] = []
const keys = keypair()

afterEach(async () => {
  await Promise.all(hosts.splice(0).map(async (host) => host.close()))
  for (const node of nodes.splice(0)) node.close()
})

/** Every name the installed surface declares, in registration order. */
const SURFACE = [
  'apply_patch',
  'code_mode',
  'delete',
  'edit',
  'forget',
  'get_default_target',
  'glob',
  'grep',
  'job_kill',
  'job_ls',
  'lsp_capabilities',
  'lsp_code_actions',
  'lsp_definition',
  'lsp_diagnostics',
  'lsp_hover',
  'lsp_implementation',
  'lsp_ls',
  'lsp_references',
  'lsp_rename',
  'lsp_rename_file',
  'lsp_request',
  'lsp_stat',
  'lsp_symbols',
  'lsp_type_definition',
  'mcp_ls',
  'mcp_res',
  'mcp_res_ls',
  'mcp_tool_call',
  'mcp_tool_describe',
  'memory_delete',
  'memory_edit',
  'node_info',
  'node_ls',
  'present',
  'read',
  'recall',
  'reload',
  'reload_reply',
  'retain',
  'set_default_target',
  'shell',
  'subagent',
  'subagent_fork',
  'transfer',
  'wait',
  'write',
  'ws_close',
  'ws_ls',
  'ws_open',
  'ws_stat',
]

/**
 * The catalog the mode plane installs, composed exactly as production does.
 *
 * The stages here are pass-through: this file checks the declarations and the
 * host's registration, while every call that does run is one of the plugin's
 * own tools, on the real arcanist runtime the plugin built.
 */
const SPECS = createContractTools(
  CONTRACTS.filter((contract) => !contract.adapter.startsWith('subagent.')),
  { resolveTarget: () => undefined, authorizeTarget: () => undefined },
  OPERATIONS,
)

function execFor(agent: FakeAgent): ToolRunContext {
  return toolExecution(agent)
}

function tool(host: PluginHost, agent: FakeAgent, name: string): ToolDefinition {
  const found = host.tool(agent.id, name)
  if (found === undefined) throw new Error(`${agent.id} cannot resolve ${name}`)
  return found
}

async function call<Value>(
  definition: ToolDefinition,
  args: object,
  exec: ToolRunContext,
): Promise<ToolResult<Value>> {
  return executeTool<Value>(definition, args, exec)
}

/** What every failed contract call carries in `value`. */
interface Failure {
  readonly code: string
  readonly message: string
  readonly data?: Record<string, unknown>
}

/**
 * Run one call that must fail and return its coded body.
 *
 * A contract failure is a value, not a throw: the pipeline projects `CoreError`
 * (and the node's coded answer) into `{ isError: true, value: { code, … } }`, so
 * every refusal below is read from the outcome.
 */
async function failure(
  definition: ToolDefinition,
  args: object,
  exec: ToolRunContext,
): Promise<Failure> {
  const outcome = await call<Failure>(definition, args, exec)
  expect(outcome.isError).toBe(true)
  return outcome.value
}

/** Start a plugin with one trusted alias and one Agent already installed. */
async function serve(codeMode = false): Promise<{ host: PluginHost; agent: FakeAgent }> {
  const host = await startPlugin({
    trusted: [{ name: 'alpha', key: keys.publicKey }],
    codeMode: { enabled: codeMode },
  })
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
    resultRetention: {
      idle_ttl_ms: 60_000,
      max_lifetime_ms: 120_000,
      store_id: '0123456789abcdef'.repeat(2),
    },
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

/** Render input from a canonical outcome; adapter outputs are lossless JSON by contract. */
function jsonValue(value: unknown): JsonValue {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- canonical tool outcomes are JSON values by contract
  return value as JsonValue
}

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

/** List the aliases first: a `ws:` target is authorized from the host mirror. */
async function mirror(host: PluginHost, agent: FakeAgent): Promise<void> {
  await call(tool(host, agent, 'ws_ls'), { target: 'node:alpha' }, execFor(agent))
}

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

/**
 * The field-based surface as this plugin actually registers it.
 *
 * Four properties are load-bearing and none of them is visible from the core's
 * own tests: the parameter dialect survives dsh's compiler, the whole surface
 * lands in each Agent scope with nothing global, an Agent's default target is
 * per-Agent and forgotten when it goes, and one call still
 * reaches a real link. The first three are checked against the plugin host; the
 * fourth connects a fake node over the real transport.
 */
describe('parameter conversion', () => {
  it('carries a numeric bound as text and leaves defaulted timeouts optional', () => {
    const hover = CONTRACTS.find((contract) => contract.name === 'lsp_hover')
    expect(hover).toBeDefined()
    const parameters = toDshParameters(hover!.parameters)
    expect(parameters.target).toMatchObject({ type: 'string' })
    expect(parameters.line).toMatchObject({ type: 'integer', required: true })
    // dsh's value-schema DSL has no `minimum`; the bound must survive as prose.
    expect(parameters.timeout_ms).toMatchObject({
      type: 'integer',
      // oxlint-disable-next-line typescript/no-unsafe-assignment -- Vitest asymmetric matchers are untyped
      description: expect.stringContaining('between 5000 and 300000'),
    })
    expect(parameters.timeout_ms).not.toHaveProperty('required')
    expect(JSON.stringify(parameters)).not.toContain('minimum')

    const shell = CONTRACTS.find((contract) => contract.name === 'shell')
    expect(shell).toBeDefined()
    const shellParameters = toDshParameters(shell!.parameters)
    expect(shellParameters.command).toMatchObject({ type: 'string', required: true })
    expect(shellParameters.workdir).toMatchObject({ type: 'string' })
    expect(shellParameters.timeout_ms).toMatchObject({ type: 'integer' })
    expect(shellParameters.workdir).not.toHaveProperty('required')
    expect(shellParameters.timeout_ms).not.toHaveProperty('required')
  })

  it('declares the flat read and its result target with a required path', () => {
    const read = CONTRACTS.find((contract) => contract.name === 'read')
    expect(read).toBeDefined()
    const parameters = toDshParameters(read!.parameters)
    expect(parameters.target).toMatchObject({ type: 'string' })
    expect(parameters.target).not.toHaveProperty('required')
    expect(parameters.path).toMatchObject({ type: 'string', required: true })
    expect(parameters.selector).toMatchObject({ type: 'array' })
    expect(parameters.selector).not.toHaveProperty('required')
    expect(parameters.max_bytes).toBeUndefined()
    expect(parameters.offset).toBeUndefined()
    expect(parameters.limit).toBeUndefined()
    expect(JSON.stringify(parameters)).not.toContain('minimum')
  })
})

describe('surface registration', () => {
  it.each([true, false])('registers only enabled Agent tools (Code Mode: %s)', async (enabled) => {
    const { host, agent } = await serve(enabled)
    const contractNames = CONTRACTS.map(({ name }) => name)
    contractNames.sort()
    expect(contractNames).toEqual([...SURFACE].sort())
    expect(SPECS.map((spec) => spec.name)).toEqual(
      SURFACE.filter((name) => name !== 'subagent' && name !== 'subagent_fork'),
    )
    expect([...host.registry.global.keys()]).toEqual([])
    const installed = SURFACE.filter(
      (name) => name !== 'present' && (enabled || name !== 'code_mode'),
    )
    installed.sort()
    expect(host.registry.own(agent.id)).toEqual(installed)
    // No grouped tool survives the switch: every one of these was a single
    // model-facing name in the previous surface.
    for (const name of ['node', 'workspace', 'anchor', 'lsp', 'mcp', 'result', 'global', 'job']) {
      expect(host.tool(agent.id, name), `${name} must not be registered`).toBeUndefined()
    }
    // The flat names that shadow an inherited dsh built-in resolve to this scope.
    for (const name of ['read', 'write', 'edit', 'glob', 'grep']) {
      expect(host.tool(agent.id, name)?.name).toBe(name)
    }
  })
})

function textOf(outcome: ToolResult<unknown>): string {
  return outcome.content.map((part) => part.text).join('\n')
}

describe('default target lifetime', () => {
  const ABS = '/home/zero/proj/file.txt'

  it('stores one default per agent, lets a call override it, and forgets it on disposal', async () => {
    const { host, agent } = await serve()
    const setDefault = tool(host, agent, 'set_default_target')
    const readDefault = tool(host, agent, 'get_default_target')

    const initial = await call<{ target: string | null }>(readDefault, {}, execFor(agent))
    expect(initial.isError).toBe(false)
    expect(initial.value).toEqual({ target: null })
    expect(textOf(initial)).toBe('default target not set')

    // No default and no explicit target: the call never reaches the registry.
    expect(await failure(tool(host, agent, 'read'), { path: ABS }, execFor(agent))).toMatchObject({
      code: 'target_invalid',
      data: { reason: 'target_missing' },
    })

    await setDefault.execute({ target: 'node:alpha' }, execFor(agent))
    const alpha = await call<{ target: string | null }>(readDefault, {}, execFor(agent))
    expect(alpha.value).toEqual({ target: 'node:alpha' })
    expect(textOf(alpha)).toBe('default target: node:alpha')
    // The stored target is what an omitted one resolves to, and the registry's
    // own answer names the alias, which proves the call was routed there.
    expect(await failure(tool(host, agent, 'read'), { path: ABS }, execFor(agent))).toMatchObject({
      code: 'node_unknown',
      // oxlint-disable-next-line typescript/no-unsafe-assignment -- Vitest asymmetric matchers are untyped
      message: expect.stringContaining('alpha'),
    })

    // A default belongs to one Agent: a sibling root inherits nothing, and
    // moving the first Agent's default moves nobody else.
    const sibling = host.createAgent('agent-2')
    expect(
      await call<{ target: string | null }>(
        tool(host, sibling, 'get_default_target'),
        {},
        execFor(sibling),
      ),
    ).toMatchObject({ value: { target: null } })
    expect(
      await failure(tool(host, sibling, 'read'), { path: ABS }, execFor(sibling)),
    ).toMatchObject({ code: 'target_invalid', data: { reason: 'target_missing' } })

    await setDefault.execute({ target: 'node:beta' }, execFor(agent))
    const beta = await call<{ target: string | null }>(readDefault, {}, execFor(agent))
    expect(beta.value).toEqual({ target: 'node:beta' })
    expect(
      await call<{ target: string | null }>(
        tool(host, sibling, 'get_default_target'),
        {},
        execFor(sibling),
      ),
    ).toMatchObject({ value: { target: null } })
    expect(
      await failure(tool(host, sibling, 'read'), { path: ABS }, execFor(sibling)),
    ).toMatchObject({ code: 'target_invalid', data: { reason: 'target_missing' } })

    // A per-call target always wins over the stored default, and reading the
    // default afterwards still reports the stored value.
    expect(
      await failure(tool(host, agent, 'read'), { target: 'node:gamma', path: ABS }, execFor(agent)),
      // oxlint-disable-next-line typescript/no-unsafe-assignment -- Vitest asymmetric matchers are untyped
    ).toMatchObject({ code: 'node_unknown', message: expect.stringContaining('gamma') })
    expect((await call<{ target: string | null }>(readDefault, {}, execFor(agent))).value).toEqual({
      target: 'node:beta',
    })

    // Omission clears the default rather than keeping the previous one.
    await setDefault.execute({}, execFor(agent))
    const cleared = await call<{ target: string | null }>(readDefault, {}, execFor(agent))
    expect(cleared.value).toEqual({ target: null })
    expect(textOf(cleared)).toBe('default target not set')
    expect(await failure(tool(host, agent, 'read'), { path: ABS }, execFor(agent))).toMatchObject({
      code: 'target_invalid',
      data: { reason: 'target_missing' },
    })

    // Disposal forgets the Agent, so a later Agent under the same id starts bare.
    await setDefault.execute({ target: 'node:alpha' }, execFor(agent))
    host.disposeAgent(agent.id)
    const reused = host.createAgent(agent.id)
    expect(
      await call<{ target: string | null }>(
        tool(host, reused, 'get_default_target'),
        {},
        execFor(reused),
      ),
    ).toMatchObject({ value: { target: null } })
    expect(await failure(tool(host, reused, 'read'), { path: ABS }, execFor(reused))).toMatchObject(
      { code: 'target_invalid', data: { reason: 'target_missing' } },
    )
  })

  it('rejects a missing child record and reads saved targets while offline without asking a node', async () => {
    const { host, agent } = await serve()
    const child = host.createAgent('child', { origin: 'subagent' })
    const getDefault = tool(host, agent, 'get_default_target')
    const setDefault = tool(host, agent, 'set_default_target')

    expect(
      await failure(tool(host, child, 'get_default_target'), {}, execFor(child)),
    ).toMatchObject({
      code: 'target_denied',
      data: { reason: 'agent_record_missing' },
    })

    const node = serveNode(host, () => undefined)
    await waitFor(() => host.logs.some((line) => line.message.includes('is online')))
    await call(setDefault, { target: 'node:alpha' }, execFor(agent))
    expect((await call<{ target: string | null }>(getDefault, {}, execFor(agent))).value).toEqual({
      target: 'node:alpha',
    })
    node.close()
    expect((await call<{ target: string | null }>(getDefault, {}, execFor(agent))).value).toEqual({
      target: 'node:alpha',
    })
    await call(setDefault, { target: 'node:offline' }, execFor(agent))
    expect((await call<{ target: string | null }>(getDefault, {}, execFor(agent))).value).toEqual({
      target: 'node:offline',
    })
    expect(node.requests).toEqual([])
  })
})

describe('one call over a real link', () => {
  it('lists a node and a workspace, reports its services, and reads through a default target', async () => {
    const { host, agent } = await serve()
    serveNode(host, (request) => {
      if (request.method === 'workspace.list') {
        return ok(request, {
          workspaces: [
            { name: 'proj', path: '/home/zero/proj', status: 'running', lsp: [], mcp: [] },
          ],
        })
      }
      if (request.method === 'workspace.status') {
        return ok(request, {
          name: 'proj',
          path: '/home/zero/proj',
          status: 'running',
          lsp: [{ server: 'rust-analyzer', status: 'running' }],
          mcp: [],
          page: {
            text: [
              '1:| Workspace | Root | Status | Lifecycle | Holders |',
              '2:| --- | --- | --- | --- | --- |',
              '3:| proj | /home/zero/proj | running | open | 0 |',
              '4:',
              '5:| Kind | Server | Status |',
              '6:| --- | --- | --- |',
              '7:| lsp | rust-analyzer | running |',
            ].join('\n'),
            first_line: 1,
            last_line: 7,
            total_lines: 7,
            truncated: false,
          },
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
      tool(host, agent, 'node_ls'),
      {},
      execFor(agent),
    )
    expect(listed.value.nodes[0]).toMatchObject({
      name: 'alpha',
      target: 'node:alpha',
      online: true,
    })

    const workspaces = await call<{ workspaces: readonly unknown[] }>(
      tool(host, agent, 'ws_ls'),
      { target: 'node:alpha' },
      execFor(agent),
    )
    expect(workspaces.value.workspaces).toEqual([
      {
        node: 'alpha',
        target: 'ws:proj',
        name: 'proj',
        path: '/home/zero/proj',
        status: 'running',
        lifecycle: 'open',
        holder_count: 0,
        mcp: [],
        lsp: [],
      },
    ])

    // The listing mirrored the alias, so a workspace target addresses it.
    const status = await call<{
      node: string
      name: string
      lsp: readonly Record<string, unknown>[]
    }>(tool(host, agent, 'ws_stat'), { target: 'ws:proj' }, execFor(agent))
    expect(status.value).toMatchObject({
      node: 'alpha',
      name: 'proj',
      lsp: [{ server: 'rust-analyzer', status: 'running' }],
    })
    expect(status.content.map((part) => part.text).join('\n')).toContain(
      '7:| lsp | rust-analyzer | running |',
    )

    // A stored default is what an omitted target resolves to, and a workspace
    // default makes the path relative to that workspace's own root.
    await tool(host, agent, 'set_default_target').execute({ target: 'ws:proj' }, execFor(agent))
    const read = await call(tool(host, agent, 'read'), { path: 'file.txt' }, execFor(agent))
    expect(read.content.map((part) => part.text).join('\n')).toBe('1:hello')
  })
})

describe('cross-deployment discovery', () => {
  const catalogPage = {
    text: [
      '1:| Server | Tool | Description |',
      '2:| --- | --- | --- |',
      '3:| docs | fetch |  |',
      '4:| docs | search |  |',
    ].join('\n'),
    first_line: 1,
    last_line: 4,
    total_lines: 4,
    truncated: false,
  }

  /**
   * One node with two workspaces: `proj` answers, `other` fails.
   *
   * The flat contract addresses one target per call, so the failing workspace is
   * the second case: what it must not do is take the healthy answer down with it.
   */
  function serveTwo(host: PluginHost): FakeNode {
    return serveNode(host, (request) => {
      const { params } = request
      if (request.method === 'workspace.list') {
        return ok(request, { workspaces: [workspace('proj'), workspace('other')] })
      }
      if (
        typeof params === 'object' &&
        params !== null &&
        (('workspace' in params && params.workspace === 'other') ||
          ('name' in params && params.name === 'other'))
      ) {
        return failed(request, 'the node cannot read this workspace')
      }
      if (request.method === 'mcp.list') {
        return ok(request, {
          workspace: 'proj',
          servers: [{ server: 'docs', tools: [{ name: 'fetch' }, { name: 'search' }], total: 2 }],
          page: catalogPage,
        })
      }
      if (request.method === 'mcp.call') {
        return ok(request, { value: { content: [{ type: 'text', text: 'searched' }] } })
      }
      if (request.method === 'workspace.status') {
        return ok(request, {
          ...workspace('proj'),
          lsp: [{ server: 'rust-analyzer', status: 'running' }],
          page: {
            text: '1:| Server | Status |\n2:| --- | --- |\n3:| rust-analyzer | running |',
            first_line: 1,
            last_line: 3,
            total_lines: 3,
            truncated: false,
          },
        })
      }
      return undefined
    })
  }

  it('lists the MCP catalog of one workspace and leaves the broken one alone', async () => {
    const { host, agent } = await serve()
    serveTwo(host)
    await waitFor(() => host.logs.some((line) => line.message.includes('is online')))
    await mirror(host, agent)

    const listed = await call<{
      workspace: string
      servers: readonly Record<string, unknown>[]
    }>(tool(host, agent, 'mcp_ls'), { target: 'ws:proj' }, execFor(agent))

    expect(listed.isError).toBe(false)
    expect(listed.value).toEqual({
      workspace: 'proj',
      servers: [{ server: 'docs', tools: [{ name: 'fetch' }, { name: 'search' }], total: 2 }],
      page: catalogPage,
    })
    expect(listed.content.map((part) => part.text).join('\n')).toBe(catalogPage.text)

    // The healthy call did not touch the broken workspace.
    expect(
      await failure(tool(host, agent, 'mcp_ls'), { target: 'ws:other' }, execFor(agent)),
      // oxlint-disable-next-line typescript/no-unsafe-assignment -- Vitest asymmetric matchers are untyped
    ).toMatchObject({ code: 'upstream_error', message: expect.stringContaining('cannot read') })
  })

  it('lists one workspace’s language servers', async () => {
    const { host, agent } = await serve()
    serveTwo(host)
    await waitFor(() => host.logs.some((line) => line.message.includes('is online')))
    await mirror(host, agent)

    const listed = await call<{ lsp: readonly Record<string, unknown>[] }>(
      tool(host, agent, 'lsp_ls'),
      { target: 'ws:proj' },
      execFor(agent),
    )

    expect(listed.isError).toBe(false)
    expect(listed.value.lsp).toEqual([{ server: 'rust-analyzer', status: 'running' }])
    expect(listed.content.map((part) => part.text).join('\n')).toContain(
      '3:| rust-analyzer | running |',
    )
  })

  it('refuses an LSP call whose resolved target is not a workspace', async () => {
    const { host, agent } = await serve()
    serveTwo(host)
    await waitFor(() => host.logs.some((line) => line.message.includes('is online')))

    // A node-only default is a legal target generally, but LSP lives in a
    // workspace; the catalog declaration refuses the kind before any request.
    await tool(host, agent, 'set_default_target').execute({ target: 'node:alpha' }, execFor(agent))
    expect(await failure(tool(host, agent, 'lsp_ls'), {}, execFor(agent))).toMatchObject({
      code: 'target_invalid',
      data: { reason: 'kind_not_allowed', kind: 'node', allowed: ['workspace'] },
    })
    expect(
      await failure(
        tool(host, agent, 'lsp_hover'),
        { path: 'x.rs', line: 1, column: 1 },
        execFor(agent),
      ),
    ).toMatchObject({
      code: 'target_invalid',
      data: { reason: 'kind_not_allowed', kind: 'node', allowed: ['workspace'] },
    })
  })

  it('refuses a per-call MCP listing that carries no target at all', async () => {
    const { host, agent } = await serve()
    serveTwo(host)
    await waitFor(() => host.logs.some((line) => line.message.includes('is online')))

    expect(await failure(tool(host, agent, 'mcp_ls'), {}, execFor(agent))).toMatchObject({
      code: 'target_invalid',
      data: { reason: 'target_missing' },
    })
  })
})

describe('one image read over a real link', () => {
  /** One 2x2 PNG: real bytes for a real store contract, cheap enough to inline. */
  const PNG = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAFElEQVR42mP4z8DwHwyBNBAw/AcAR8oI+FuapL4AAAAASUVORK5CYII=',
    'base64',
  )

  it('returns a text envelope and a real image block for bytes the store saved', async () => {
    const { host, agent, saved } = await serveWithStore()
    serveImageNode(host, PNG)
    await waitFor(() => host.logs.some((line) => line.message.includes('is online')))

    const args = { target: 'node:alpha', path: '/home/zero/pic.png', selector: ['img'] }
    const read = await call<{ path: string; image: Record<string, unknown> }>(
      tool(host, agent, 'read'),
      args,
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
    const blocks = tool(host, agent, 'read').output?.render(args, jsonValue(read))
    expect(blocks).toEqual([
      {
        type: 'text',
        // oxlint-disable-next-line typescript/no-unsafe-assignment -- Vitest asymmetric matchers are untyped
        text: expect.stringContaining('<path>/home/zero/pic.png</path>'),
      },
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

    expect(
      await failure(
        tool(host, agent, 'read'),
        { target: 'node:alpha', path: '/home/zero/pic.png', selector: ['img'] },
        execFor(agent),
      ),
    ).toMatchObject({ code: 'path_invalid', data: { reason: 'attachments_unavailable' } })
    expect(node.requests.map((request) => request.method)).toEqual([])
  })
})

// This peer supplies colliding *business* keys at the top level of the MCP
// value. They must neither authorize a read nor trip Grimoire's page invariant.
describe('MCP result provenance over the plugin link', () => {
  const facts = {
    bytes_seen: 0,
    bytes_kept: 0,
    total_lines: 0,
    head_dropped: false,
    partial_first_line: false,
    source_complete: true,
  }
  it('preserves exact dynamic names and arguments while rejecting extra routing fields before dispatch', async () => {
    const { host, agent } = await serve()
    const upstream = {
      content: [{ type: 'text', text: '' }],
      result_id: 'forged',
      next_selector: ['-9'],
      target: 'global',
      error: 'not an execution error',
      _meta: { example: 'private' },
    }
    const node = serveNode(host, (request) => ok(request, { value: upstream, facts }))
    await waitFor(() => host.logs.some((line) => line.message.includes('is online')))
    const definition = tool(host, agent, 'mcp_tool_call')
    const route = { target: 'node:alpha', server: 'self' }
    const business = {
      target: 'ws:other',
      selector: ['a.b', '汉字'],
      result_id: null,
      cursor: 0,
      nested: [false, null, 0, {}, [], { value: ' \t"\\\n世界 ' }],
    }
    const names = ['a-b', 'a_b', 'a.b', '1name', '方法', 'shell']
    for (const name of names) {
      // oxlint-disable-next-line no-await-in-loop -- wire requests must arrive in this order
      const outcome = await call(
        definition,
        { ...route, tool: name, arguments: business },
        execFor(agent),
      )
      expect(outcome.isError).toBe(false)
      expect(outcome.value).toEqual(upstream)
      expect(outcome.execution).toEqual({
        target: route.target,
        server: route.server,
        tool: name,
        facts,
      })
      expect(definition.output?.render({}, jsonValue(outcome))).toEqual([
        { type: 'text', text: '' },
      ])
    }
    for (const optional of [{}, { arguments: {} }]) {
      // oxlint-disable-next-line no-await-in-loop -- each call must settle before the next request
      await call(definition, { ...route, tool: 'empty', ...optional }, execFor(agent))
    }
    expect(
      await failure(definition, { ...route, tool: 'stop', selector: ['raw'] }, execFor(agent)),
    ).toMatchObject({ code: 'bad_frame', data: { reason: 'invalid_arguments' } })
    for (const args of [null, []]) {
      // oxlint-disable-next-line no-await-in-loop -- each invalid call is asserted separately
      await expect(
        call(definition, { ...route, tool: 'stop', arguments: args }, execFor(agent)),
      ).rejects.toMatchObject({ name: 'ToolArgsError' })
    }
    expect(node.requests.map(({ method, params }) => ({ method, params }))).toMatchObject([
      ...names.map((name) => ({
        method: 'mcp.call',
        params: { server: 'self', tool: name, arguments: business },
      })),
      ...[0, 1].map(() => ({ method: 'mcp.call', params: { tool: 'empty', arguments: {} } })),
    ])
    for (const { params } of node.requests.slice(-2)) {
      expect(
        params && typeof params === 'object' && 'arguments' in params && params.arguments,
      ).toEqual({})
    }
  })

  it('uses only the trusted stored address after changing the default, without replaying a rejected call', async () => {
    const { host, agent } = await serve()
    const retained = {
      ...facts,
      bytes_seen: 80000,
      bytes_kept: 72000,
      total_lines: 3200,
      head_dropped: true,
    }
    const summary = { isError: true, result: 'rejected', parts: [], bytes: 80000, complete: false }
    const node = serveNode(host, (request) => {
      if (request.method === 'mcp.call')
        return ok(request, { id: '7-1k', facts: retained, value: summary })
      if (node.requests.length === 2) {
        return ok(request, {
          text: '3001:chunk',
          first_line: 3001,
          last_line: 3001,
          next_selector: ['3002-'],
          facts: retained,
          truncated: true,
        })
      }
      return ok(request, {
        text: '3200:end',
        first_line: 3200,
        last_line: 3200,
        facts: retained,
        truncated: false,
      })
    })
    await waitFor(() => host.logs.some((line) => line.message.includes('is online')))
    const outcome = await call(
      tool(host, agent, 'mcp_tool_call'),
      {
        target: 'node:alpha',
        server: 'self',
        tool: 'large',
      },
      execFor(agent),
    )
    expect(outcome.isError).toBe(true)
    expect(outcome.value).toEqual(summary)
    expect(outcome.execution).toEqual({
      target: 'node:alpha',
      server: 'self',
      tool: 'large',
      facts: retained,
      stored: {
        target: 'result',
        // oxlint-disable-next-line typescript/no-unsafe-assignment -- Vitest asymmetric matchers are untyped
        path: expect.stringMatching(/^[0-9a-f]{32}$/u),
        selector: ['-200'],
      },
    })
    const { stored } = outcome.execution!
    expect(stored).not.toHaveProperty('id')
    expect(JSON.stringify(outcome.content)).toContain('through logical line 3200')
    expect(outcome.content).toHaveLength(1)
    expect(JSON.parse(outcome.content[0].text)).toEqual({
      isError: true,
      // oxlint-disable-next-line typescript/no-unsafe-assignment -- Vitest asymmetric matchers are untyped
      content: expect.stringContaining(
        `read with read { target: "result", path: "${stored!.path}", selector: ["-200"] }`,
      ),
    })
    await call(tool(host, agent, 'set_default_target'), { target: 'global' }, execFor(agent))
    const read = tool(host, agent, 'read')
    const first = await call<{ next_selector: string[] }>(
      read,
      { target: 'result', path: stored!.path, selector: stored!.selector },
      execFor(agent),
    )
    expect(first.value).toMatchObject({ text: '3001:chunk', facts: retained, truncated: true })
    const last = await call(
      read,
      { target: 'result', path: stored!.path, selector: first.value.next_selector },
      execFor(agent),
    )
    expect(last.value).toMatchObject({ text: '3200:end', facts: retained, truncated: false })
    expect(last.value).not.toHaveProperty('next_selector')
    expect(node.requests.map(({ method }) => method)).toEqual([
      'mcp.call',
      'result.read',
      'result.read',
    ])
    expect(node.requests.slice(1).map(({ params }) => params)).toEqual([
      { id: '7-1k', selector: ['-200'] },
      { id: '7-1k', selector: ['3002-'] },
    ])
  })
})
