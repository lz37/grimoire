/**
 * Where the remote tool surface lives: one registration per Agent scope, over
 * the host's global `read`, `write`, `edit`, `lsp`, `shell`, `glob`, `grep`,
 * and the three job tools, with everything else left exactly as composed.
 *
 * These tests drive the plugin's real `apply` against a registry stand-in that
 * follows dsh's layer rules (own registrations shadow inherited ones; a
 * restriction masks inherited names for that scope only). They cover the two
 * paths an agent can arrive by — created after the plugin loaded, or already
 * live when it loads — plus the fail-closed case where the scoped registration
 * is refused, and both revocations: `agent/disposed` and plugin unload.
 *
 * The surface is one lifecycle, not twelve: the same installer denies whatever
 * the deployment composed and registers the whole remote set, so an agent either
 * gets remote read, shell, and search together or keeps none of them.
 */
import { afterEach, describe, expect, it } from 'vitest'
import type { ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { Request } from 'sigil'
import { RemoteToolInstaller } from '#src/tools/install'
import { SigilToolErrorBoundary } from '#src/tools/harness'
import { connectFakeNode, keypair, recordingLogger, type FakeNode } from 'sigil/testing'
import { FakeToolRegistry, startPlugin, type PluginHost } from '../support/plugin.js'

const keys = keypair()
const hosts: PluginHost[] = []
const nodes: FakeNode[] = []

/** Run one uncancelled tool call. */
const EXEC = { signal: new AbortController().signal } as unknown as ToolRunContext

/** The names one agent scope registers remotely, in registry order. */
const REMOTE_TOOLS = [
  'approvals',
  'delete',
  'edit',
  'glob',
  'grep',
  'job_kill',
  'job_list',
  'job_output',
  'lsp',
  'read',
  'shell',
  'write',
]

/**
 * dsh built-ins this surface hides: permanently excluded host-state tools
 * (including the two host shells the single remote `shell` replaces) and the
 * temporarily disabled ones whose unlock has not landed.
 */
const UNAVAILABLE_BUILT_INS = [
  'bash',
  'pwsh',
  'working_directory',
  'read_image',
  'skill',
  'workflow',
  'schedule_create',
  'schedule_list',
  'schedule_update',
  'schedule_delete',
  'str_replace_editor',
]

/** A host-composed tool double: the stand-in for dsh's local `read` and friends. */
function hostTool(name: string, calls: string[]): ToolDefinition {
  return {
    name,
    description: `${name} (host composition)`,
    parameters: {},
    output: { schema: { type: 'json' }, render: () => [] },
    async execute() {
      calls.push(name)
      throw new Error(`${name} must not run when a remote read is installed`)
    },
  } as unknown as ToolDefinition
}

/** One started plugin with the given pre-composed global tools and agents. */
async function serve(options: {
  tools?: readonly ToolDefinition[]
  agents?: readonly string[]
}): Promise<PluginHost> {
  const host = await startPlugin({
    trusted: [{ name: 'alpha', key: keys.publicKey }],
    ...(options.tools === undefined ? {} : { tools: options.tools }),
    ...(options.agents === undefined ? {} : { agents: options.agents }),
  })
  hosts.push(host)
  return host
}

/** Connect one node that answers every `fs.read` with a one-line window. */
async function answerReads(host: PluginHost): Promise<FakeNode> {
  const node = connectFakeNode({
    url: host.url,
    keys,
    answer: (request: Request) => {
      node.send({
        type: 'response',
        id: request.id,
        ok: true,
        result: {
          path: '/home/zero/notes.md',
          offset: 1,
          lines: [{ number: 1, text: 'remote' }],
          totalLines: 1,
          version: 'v1',
          resolved_as: 'literal',
        },
      })
    },
  })
  nodes.push(node)
  await node.welcome
  return node
}

afterEach(async () => {
  await Promise.all(hosts.splice(0).map(async (host) => host.close()))
  for (const node of nodes.splice(0)) node.close()
})

describe('per-Agent read installation', () => {
  it('replaces the inherited read and leaves every other tool alone', async () => {
    const calls: string[] = []
    const local = hostTool('read', calls)
    const localBash = hostTool('bash', calls)
    const localGrep = hostTool('grep', calls)
    const webSearch = hostTool('web_search', calls)
    const host = await serve({ tools: [local, localBash, localGrep, webSearch] })
    await answerReads(host)

    const agent = host.createAgent('agent-1')

    // The agent resolves our remote read, not the host's local one.
    const remote = host.tool(agent.id, 'read')
    expect(remote).toBeDefined()
    expect(remote).not.toBe(local)
    // The shell is replaced by one remote `shell` tool, and grep by its remote
    // counterpart: the search tools are part of the same remote surface, not a
    // second lifecycle. The inherited bash is gone rather than shadowed, because
    // no remote tool carries that name.
    expect(host.tool(agent.id, 'shell')).toBeDefined()
    expect(host.tool(agent.id, 'bash')).toBeUndefined()
    expect(host.tool(agent.id, 'grep')).not.toBe(localGrep)
    // Every other tool is untouched, and the global definitions are still global.
    expect(host.tool(agent.id, 'web_search')).toBe(webSearch)
    expect(host.registry.global.get('read')).toBe(local)
    expect(host.registry.global.get('bash')).toBe(localBash)
    expect(host.registry.global.get('grep')).toBe(localGrep)

    const value = (await remote?.execute(
      { file_path: 'res://fs/alpha/abs/home/zero/notes.md' },
      EXEC,
    )) as { lines: { text: string }[] }
    expect(value.lines).toEqual([{ number: 1, text: 'remote' }])
    // The local definition never ran: no fallback, not even a probe.
    expect(calls).toEqual([])
  })

  it('masks unavailable dsh built-ins without touching other plugins', async () => {
    const calls: string[] = []
    const disabled = UNAVAILABLE_BUILT_INS.map((name) => hostTool(name, calls))
    const thirdParty = {
      ...hostTool('user_plugin_tool', calls),
      async execute() {
        calls.push('user_plugin_tool')
        return 'local-ok'
      },
    } as ToolDefinition
    const host = await serve({ tools: [...disabled, thirdParty] })

    const agent = host.createAgent('agent-1')

    for (const definition of disabled) {
      expect(host.tool(agent.id, definition.name)).toBeUndefined()
      expect(host.registry.global.get(definition.name)).toBe(definition)
    }
    expect(host.tool(agent.id, 'user_plugin_tool')).toBe(thirdParty)
    await expect(host.tool(agent.id, 'user_plugin_tool')?.execute({}, EXEC)).resolves.toBe(
      'local-ok',
    )
    expect(calls).toEqual(['user_plugin_tool'])
  })

  it('keeps read as the only read entry and masks the native image tool', async () => {
    const local = hostTool('read', [])
    const nativeImage = hostTool('read_image', [])
    const host = await serve({ tools: [local, nativeImage] })

    const agent = host.createAgent('agent-1')

    // `read` is replaced by the remote surface...
    expect(host.tool(agent.id, 'read')).toBeDefined()
    expect(host.tool(agent.id, 'read')).not.toBe(local)
    // ...and the native image tool is masked, never re-provided: images are
    // read through `read ...:img`, so the Agent scope has exactly one read
    // entry and no `read_image` at all.
    expect(host.tool(agent.id, 'read_image')).toBeUndefined()
    expect(host.registry.global.get('read_image')).toBe(nativeImage)
    expect(
      [...host.registry.visible(agent.id).keys()].filter((name) => name.startsWith('read')),
    ).toEqual(['read'])
  })

  it('opts PTC agents out of run_code without restricting the reserved name', async () => {
    const host = await serve({ tools: [hostTool('read', [])] })
    host.registry.ptcByDefault = true

    const agent = host.createAgent('agent-1')

    expect(host.registry.nativeCalls).toEqual([agent.id])
    expect(host.tool(agent.id, 'run_code')).toBeUndefined()
    expect(host.tool(agent.id, 'read')).not.toBe(host.registry.global.get('read'))
  })

  it('keeps masks and native presentation when remote registration fails', async () => {
    const local = hostTool('read', [])
    const image = hostTool('read_image', [])
    const host = await serve({ tools: [local, image] })
    host.registry.ptcByDefault = true
    host.registry.refusing.add('agent-1')

    expect(() => host.createAgent('agent-1')).toThrow('scoped registration refused')

    expect(host.registry.own('agent-1')).toEqual([])
    expect(host.tool('agent-1', 'read')).toBeUndefined()
    expect(host.tool('agent-1', 'read_image')).toBeUndefined()
    expect(host.tool('agent-1', 'run_code')).toBeUndefined()
    // `read` is a replace mask while `read_image` is excluded, so the retained
    // and released groups are two separate denials.
    expect(host.registry.restrictionCount('agent-1')).toBe(2)
    expect(host.registry.nativeCalls).toEqual(['agent-1'])
  })

  it('retains disabled masks and native presentation across plugin unload', async () => {
    const local = hostTool('read', [])
    const disabled = hostTool('workflow', [])
    const host = await serve({ tools: [local, disabled] })
    host.registry.ptcByDefault = true
    const agent = host.createAgent('agent-1')

    await host.close()

    // The replace mask is released so a reload can register `read` again, while
    // the disabled mask stays in the agent's scope until dsh disposes it.
    expect(host.tool(agent.id, 'read')).toBe(local)
    expect(host.tool(agent.id, 'workflow')).toBeUndefined()
    expect(host.tool(agent.id, 'run_code')).toBeUndefined()
    expect(host.registry.restrictionCount(agent.id)).toBe(1)
  })

  it('does not redeclare retained native presentation after a reload', async () => {
    const registry = new FakeToolRegistry()
    registry.ptcByDefault = true
    const target = { id: 'agent-1', tools: registry.scope('agent-1') }
    const options = {
      log: recordingLogger([]),
      errorBoundary: new SigilToolErrorBoundary(),
      definitions: [],
    }
    const first = new RemoteToolInstaller(options)
    first.install(target)
    expect(registry.nativeCalls).toEqual(['agent-1'])

    await first.dispose()
    const second = new RemoteToolInstaller(options)
    second.install(target)

    expect(registry.nativeCalls).toEqual(['agent-1'])
    expect(target.tools.get('run_code')).toBeUndefined()
    await second.dispose()
  })

  it('installs during backfill for agents that already existed', async () => {
    const local = hostTool('read', [])
    const host = await serve({ tools: [local], agents: ['early'] })

    expect(host.tool('early', 'read')).toBeDefined()
    expect(host.tool('early', 'read')).not.toBe(local)
    expect(host.registry.own('early')).toEqual(REMOTE_TOOLS)
    expect(host.registry.restrictionCount('early')).toBe(1)
  })

  it('masks nothing when the host composed no inherited read', async () => {
    const host = await serve({})
    const agent = host.createAgent('agent-1')

    expect(host.registry.own(agent.id)).toEqual(REMOTE_TOOLS)
    expect(host.registry.restrictionCount(agent.id)).toBe(0)
  })

  it('is idempotent across backfill and the creation event', async () => {
    const host = await serve({ tools: [hostTool('read', [])], agents: ['agent-1'] })
    host.createAgent('agent-1')

    expect(host.registry.own('agent-1')).toEqual(REMOTE_TOOLS)
    expect(host.registry.restrictionCount('agent-1')).toBe(1)
  })

  it('registers nothing globally when no agent exists', async () => {
    const host = await serve({ tools: [hostTool('read', [])] })
    expect(host.registry.global.has('read')).toBe(true)
    // No shell or search tool is ever global: without an agent there is nothing
    // to route, and a global one would be a tool that cannot reach a node.
    expect(host.registry.global.has('shell')).toBe(false)
    expect(host.registry.global.has('bash')).toBe(false)
    expect(host.registry.global.has('pwsh')).toBe(false)
    expect(host.registry.global.has('glob')).toBe(false)
    expect(host.registry.global.has('grep')).toBe(false)
    expect(host.registry.layers.size).toBe(0)
  })

  it('revokes its own effects when the agent is disposed', async () => {
    const host = await serve({ tools: [hostTool('read', [])] })
    const agent = host.createAgent('agent-1')
    expect(host.registry.own(agent.id)).toEqual(REMOTE_TOOLS)

    host.disposeAgent(agent.id)

    expect(host.registry.own(agent.id)).toEqual([])
    expect(host.registry.restrictionCount(agent.id)).toBe(0)
  })

  it('revokes every registration when the plugin unloads', async () => {
    const host = await serve({ tools: [hostTool('read', [])] })
    const first = host.createAgent('agent-1')
    const second = host.createAgent('agent-2')

    await host.close()
    hosts.splice(hosts.indexOf(host), 1)

    expect(host.registry.own(first.id)).toEqual([])
    expect(host.registry.own(second.id)).toEqual([])
    expect(host.registry.restrictionCount(first.id)).toBe(0)
    expect(host.registry.restrictionCount(second.id)).toBe(0)
  })

  it('fails closed when the scoped registration is refused', async () => {
    const host = await serve({ tools: [hostTool('read', [])] })
    host.registry.refusing.add('agent-1')

    expect(() => host.createAgent('agent-1')).toThrow('refused')

    // No remote read, write, edit, shell, or search and no local ones: the agent
    // has none at all, because a surface that cannot be installed in full is not
    // installed.
    expect(host.tool('agent-1', 'read')).toBeUndefined()
    expect(host.tool('agent-1', 'write')).toBeUndefined()
    expect(host.tool('agent-1', 'edit')).toBeUndefined()
    expect(host.tool('agent-1', 'shell')).toBeUndefined()
    expect(host.tool('agent-1', 'bash')).toBeUndefined()
    expect(host.tool('agent-1', 'pwsh')).toBeUndefined()
    expect(host.tool('agent-1', 'glob')).toBeUndefined()
    expect(host.tool('agent-1', 'grep')).toBeUndefined()
    expect(host.registry.restrictionCount('agent-1')).toBe(1)
    expect(
      host.logs.some(
        (line) => line.level === 'error' && line.message.includes('cannot be installed'),
      ),
    ).toBe(true)
  })
})

describe('per-Agent shell installation', () => {
  /** Connect one node that answers `fs.read` and `shell.run`. */
  async function answerShells(host: PluginHost): Promise<FakeNode> {
    const holder: { node?: FakeNode } = {}
    const node = connectFakeNode({
      url: host.url,
      keys,
      answer: (request: Request) => {
        if (request.method === 'shell.run') {
          holder.node?.send({
            type: 'response',
            id: request.id,
            ok: true,
            result: {
              resolved_as: 'bash',
              exit_code: 0,
              stdout: 'remote\n',
              stderr: '',
              stdout_lost: false,
              stderr_lost: false,
            },
          })
          return
        }
        holder.node?.send({
          type: 'response',
          id: request.id,
          ok: true,
          result: {
            path: '/home/zero/notes.md',
            offset: 1,
            lines: [{ number: 1, text: 'remote' }],
            totalLines: 1,
            version: 'v1',
            resolved_as: 'literal',
          },
        })
      },
    })
    holder.node = node
    nodes.push(node)
    await node.welcome
    return node
  }

  it('masks the inherited read, shells, and search tools before registering', async () => {
    const calls: string[] = []
    const localRead = hostTool('read', calls)
    const localBash = hostTool('bash', calls)
    const localPwsh = hostTool('pwsh', calls)
    const localGlob = hostTool('glob', calls)
    const localGrep = hostTool('grep', calls)
    const webFetch = hostTool('web_fetch', calls)
    const host = await serve({
      tools: [localRead, localBash, localPwsh, localGlob, localGrep, webFetch],
    })
    await answerShells(host)

    const agent = host.createAgent('agent-1')

    expect(host.registry.own(agent.id)).toEqual(REMOTE_TOOLS)
    // Two denial groups: replaced names shadow an inherited tool the remote
    // surface re-provides, while the excluded host shells have no remote
    // counterpart under their own names.
    expect(host.registry.restrictionCount(agent.id)).toBe(2)
    // The search tools are masked and replaced in the same pass, so no agent can
    // reach the host's ripgrep over the local filesystem.
    expect(host.tool(agent.id, 'glob')).not.toBe(localGlob)
    expect(host.tool(agent.id, 'grep')).not.toBe(localGrep)
    expect(host.tool(agent.id, 'web_fetch')).toBe(webFetch)
    // Neither host shell is reachable under its own name any more.
    expect(host.tool(agent.id, 'bash')).toBeUndefined()
    expect(host.tool(agent.id, 'pwsh')).toBeUndefined()

    const shell = host.tool(agent.id, 'shell')
    const value = (await shell?.execute(
      {
        description: 'Print a line',
        command: 'echo remote',
        workdir: 'res://fs/alpha/abs/home/zero',
      },
      EXEC,
    )) as { stdout: string }
    expect(value.stdout).toBe('remote\n')
    // Neither host shell ran: no fallback, not even a probe.
    expect(calls).toEqual([])
  })

  it('registers the shell tool even when no local shell was composed', async () => {
    const host = await serve({})
    const agent = host.createAgent('agent-1')

    expect(host.registry.own(agent.id)).toEqual(REMOTE_TOOLS)
    // Nothing inherited meant nothing to mask; the remote set is still there.
    expect(host.registry.restrictionCount(agent.id)).toBe(0)
    expect(host.tool(agent.id, 'shell')).toBeDefined()
    expect(host.tool(agent.id, 'bash')).toBeUndefined()
    expect(host.tool(agent.id, 'pwsh')).toBeUndefined()
  })

  it('leaves no shell behind when the agent is disposed', async () => {
    const host = await serve({ tools: [hostTool('bash', [])] })
    const agent = host.createAgent('agent-1')
    // The inherited host shell is masked, and the remote one is the agent's own
    // registration — never a global tool.
    expect(host.tool(agent.id, 'bash')).toBeUndefined()
    expect(host.tool(agent.id, 'shell')).toBeDefined()
    expect(host.registry.global.has('shell')).toBe(false)

    host.disposeAgent(agent.id)

    expect(host.tool(agent.id, 'bash')).toBe(host.registry.global.get('bash'))
    expect(host.registry.own(agent.id)).toEqual([])
    expect(host.registry.restrictionCount(agent.id)).toBe(0)
  })
})
