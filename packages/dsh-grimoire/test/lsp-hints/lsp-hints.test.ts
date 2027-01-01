import { hasPlainPrototype } from '@deepseek-ai/dsh-util-values'
import { connectFakeNode, keypair } from 'sigil/testing'
import { afterEach, describe, expect, it } from 'vitest'

import { Config } from '#dsh-grimoire/index'
import { parseWorkspaceConfig } from '#dsh-grimoire/lsp-hints/config'

import { startPlugin, toolExecution } from '../support/plugin.js'

import type { ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { Request, WeavedToSigil } from 'sigil'
import type { FakeNode } from 'sigil/testing'

import type { FakeAgent, PluginHost } from '../support/plugin.js'

const keys = keypair()
const hosts: PluginHost[] = []
const nodes: FakeNode[] = []

const TRUSTED = [{ name: 'alpha', key: keys.publicKey }]
const ROOT = '/home/zero/proj'
/** The only configuration path the advice reads, as the node spells it. */
const CONFIG_PATH = `${ROOT}/.lsp.json`
/** A visible configuration file the node does not read at all. */
const VISIBLE_PATH = `${ROOT}/lsp.json`

interface ExampleBlock {
  readonly groups: readonly unknown[]
  readonly servers?: unknown
  readonly text: string
}

interface ConfigAdvisory {
  readonly kind?: unknown
  readonly fields: {
    readonly mode?: unknown
    readonly missing?: unknown
    readonly example: readonly ExampleBlock[]
  }
}

function isExampleBlock(value: unknown): value is ExampleBlock {
  return (
    hasPlainPrototype(value) &&
    !Array.isArray(value) &&
    Array.isArray(value.groups) &&
    typeof value.text === 'string'
  )
}

function isConfigAdvisory(value: unknown): value is ConfigAdvisory {
  if (!hasPlainPrototype(value) || Array.isArray(value)) return false
  const { fields } = value
  return (
    hasPlainPrototype(fields) &&
    !Array.isArray(fields) &&
    Array.isArray(fields.example) &&
    fields.example.every(isExampleBlock)
  )
}

/** One tool call, as the model's result carries it. */
async function callResult(definition: ToolDefinition, args: object, exec: ToolRunContext) {
  const result = await definition.execute(args, exec)
  if (!hasPlainPrototype(result) || Array.isArray(result) || !Array.isArray(result.advisories)) {
    throw new Error('expected a canonical result with advisories')
  }
  const advisories: readonly unknown[] = result.advisories
  if (!advisories.every(isConfigAdvisory)) throw new Error('expected LSP configuration advice')
  return { value: result.value, isError: result.isError, advisories }
}

/** One workspace descriptor as the node would report it. */
function descriptor(path = ROOT): Record<string, unknown> {
  return {
    name: path.slice(path.lastIndexOf('/') + 1),
    path,
    status: 'stopped',
    lsp: [],
    mcp: [],
  }
}

/** One `search.glob` answer naming root-level entries. */
function glob(entries: readonly string[], root = ROOT): Record<string, unknown> {
  return {
    path: root,
    matches: entries.map((entry) => ({ path: `${root}/${entry}`, kind: 'file' })),
    truncated: false,
  }
}

/** One successful `fs.write`/`fs.edit` answer, as weaved reports it. */
function wrote(
  path: string,
  operation: 'created' | 'updated',
  version: string,
  after: string,
): Record<string, unknown> {
  return {
    path,
    operation,
    version,
    before: operation === 'created' ? null : 'x',
    after,
    workspace: 'proj',
  }
}

function ok(request: Request, result: unknown): WeavedToSigil {
  return { type: 'response', id: request.id, ok: true, result }
}

/** A node's answer for a path that does not exist, as weaved reports it. */
function missing(request: Request): WeavedToSigil {
  return {
    type: 'response',
    id: request.id,
    ok: false,
    error: {
      code: 'path_invalid',
      message: 'no such file on this node',
      data: { reason: 'not_found' },
    },
  }
}

/**
 * Whether one request is the `open` context push reading its own sources.
 *
 * The push asks for an `AGENTS.md` body and globs for nested rules and for the
 * skills directory; an advice probe never does any of those.
 */
function isContextPush(request: Request): boolean {
  if (request.method === 'fs.read') return pathOf(request).endsWith('AGENTS.md')
  if (request.method !== 'search.glob') return false
  const params = request.params
  if (typeof params !== 'object' || params === null) return false
  if (!('pattern' in params)) return false
  return params.pattern === '**/AGENTS.md' || params.pattern === '*/SKILL.md'
}

/** The `path` parameter of one request the fake node answers by path. */
function pathOf(request: Request): string {
  const params = request.params
  if (typeof params !== 'object' || params === null) return ''
  if (!('path' in params) || typeof params.path !== 'string') return ''
  return params.path
}

/** One configuration file's `fs.stat`/`fs.read` answer, at an exact path. */
function fileReply(request: Request, path: string, config: string): WeavedToSigil {
  if (request.method === 'fs.stat') {
    return ok(request, { path, kind: 'file', size: Buffer.byteLength(config), version: 'v1' })
  }
  const total = config.split('\n').length
  return ok(request, {
    path,
    text: config,
    first_line: 1,
    last_line: total,
    total_lines: total,
    truncated: false,
    version: 'v1',
    resolved_as: 'literal',
  })
}

/**
 * Serve `.lsp.json` through `fs.stat`/`fs.read`, or report every configuration
 * path as missing when `config` is undefined.
 */
function configReply(request: Request, config: string | undefined): WeavedToSigil | undefined {
  if (request.method !== 'fs.stat' && request.method !== 'fs.read') return undefined
  const path = pathOf(request)
  if (config === undefined || path !== CONFIG_PATH) return missing(request)
  return fileReply(request, path, config)
}

/** Connect one node and send whatever `reply` returns for each request. */
function serveNode(
  host: PluginHost,
  reply: (request: Request) => WeavedToSigil | undefined,
): FakeNode {
  const holder: { node?: FakeNode } = {}
  const node = connectFakeNode({
    url: host.url,
    keys,
    answer: (request) => {
      // The `open` context push reads its own sources before it answers. Those
      // reads are not advice probes — a probe always starts with a status read —
      // so they are answered as absent here and never reach a test's own reply.
      if (isContextPush(request)) {
        holder.node?.send(missing(request))
        return
      }
      // Opening a workspace starts its configured MCP servers before it answers.
      // These nodes configure none, so startup is a successful empty answer and
      // no `mcp_startup` advisory joins the LSP advice under test.
      if (request.method === 'mcp.start') {
        holder.node?.send(ok(request, { workspace: 'proj', servers: [] }))
        return
      }
      const frame = reply(request)
      if (frame !== undefined) holder.node?.send(frame)
    },
  })
  holder.node = node
  nodes.push(node)
  return node
}

/** Serve one plugin with advice enabled and one agent holding `ws_open` and `write`. */
async function serve(options: { readonly existingAgent?: boolean } = {}): Promise<{
  host: PluginHost
  agent: FakeAgent
  open: ToolDefinition
  close: ToolDefinition
  write: ToolDefinition
}> {
  const host = await startPlugin({
    trusted: TRUSTED,
    lsp: { configHints: true },
    ...(options.existingAgent === true ? { agents: ['agent-1'] } : {}),
  })
  hosts.push(host)
  const agent = options.existingAgent === true ? host.agent('agent-1') : host.createAgent('agent-1')
  if (agent === undefined) throw new Error('the preexisting agent is missing')
  const open = host.tool(agent.id, 'ws_open')
  const close = host.tool(agent.id, 'ws_close')
  const write = host.tool(agent.id, 'write')
  if (open === undefined || close === undefined || write === undefined)
    throw new Error('the agent scope is incomplete')
  return { host, agent, open, close, write }
}

/** The flat open: a node target and the real directory on that node. */
function openArgs(): { target: string; path: string } {
  return { target: 'node:alpha', path: ROOT }
}

afterEach(async () => {
  await Promise.all(hosts.splice(0).map(async (host) => host.close()))
  for (const node of nodes.splice(0)) node.close()
})

/**
 * LSP configuration advice over a real socket.
 *
 * The advice is a dsh-side behavior: the `open` of a workspace and every
 * successful `write`/`edit` ask the node — through `workspace.status`, one
 * `search.glob`, and the configuration's `fs.stat`/`fs.read` — which bundled
 * example presets match the root and are not declared. What comes back rides
 * beside the tool's value as one `lsp-config` advisory; nothing is appended to the
 * conversation and the value is exactly what the node answered. Delivery is
 * deduplicated per agent, node identity, workspace and group: an unchanged
 * configuration, a later edit or a `close`/`re-open` does not repeat it. An
 * agent-scoped `compaction/end` clears that agent's delivered records so a later
 * trigger may advise again, and a group suppressed because the workspace already
 * declares it was never given, so removing that declaration leaves one chance.
 */
describe('LSP configuration advice', () => {
  it('keeps advice independent of format-on-write', () => {
    expect(Config({ lsp: { formatOnWrite: true } }).lsp.configHints).toBe(true)
    expect(Config({ lsp: { configHints: false } }).lsp.formatOnWrite).toBe(false)
  })

  it('carries the advisory beside an unchanged value for a write with no server', async () => {
    const { host, agent, write } = await serve()
    const answer = wrote(`${ROOT}/main.rs`, 'created', 'v1', 'fn main() {}\n')
    const node = serveNode(host, (request) => {
      if (request.method === 'workspace.status') return ok(request, descriptor())
      if (request.method === 'search.glob') return ok(request, glob(['Cargo.toml']))
      if (request.method === 'fs.write') return ok(request, answer)
      return configReply(request, undefined)
    })
    await node.welcome

    const result = await callResult(
      write,
      { target: 'node:alpha', path: `${ROOT}/main.rs`, content: 'fn main() {}\n' },
      toolExecution(agent),
    )

    // The node's answer is the value, byte for byte; the advice is beside it.
    expect(result.value).toEqual(answer)
    expect(result.isError).toBe(false)
    expect(result.advisories).toHaveLength(1)
    const [advisory] = result.advisories
    expect(advisory?.kind).toBe('lsp-config')
    expect(advisory?.fields).toMatchObject({
      node: 'alpha',
      workspace: 'proj',
      path: '.lsp.json',
      mode: 'create-file',
      missing: ['rust-analyzer'],
    })
    expect(JSON.parse(advisory.fields.example[0].text)).toMatchObject({
      servers: { 'rust-analyzer': { command: 'rust-analyzer' } },
    })
  })

  it('delivers a group once, and never again without adoption', async () => {
    const { host, agent, open, close, write } = await serve()
    const node = serveNode(host, (request) => {
      const path = pathOf(request)
      if (request.method === 'workspace.open') return ok(request, descriptor(path))
      if (request.method === 'workspace.status') return ok(request, descriptor())
      if (request.method === 'workspace.close') return ok(request, descriptor())
      if (request.method === 'search.glob') return ok(request, glob(['Cargo.toml']))
      if (request.method === 'fs.write') {
        return ok(request, wrote(path, 'created', 'v1', 'fn main() {}\n'))
      }
      return configReply(request, undefined)
    })
    await node.welcome

    const opened = await callResult(open, openArgs(), toolExecution(agent))
    expect(opened.advisories).toHaveLength(1)
    expect(opened.advisories[0]?.fields.mode).toBe('create-file')
    // Nothing is injected into the conversation any more.
    expect(agent.injected).toHaveLength(0)

    const writeArgs = {
      target: 'node:alpha',
      path: `${ROOT}/main.rs`,
      content: 'fn main() {}\n',
    }
    // The same group was already given by `open`, and the Agent never wrote a
    // configuration: later edits stay silent.
    const written = await callResult(write, writeArgs, toolExecution(agent))
    expect(written.advisories).toEqual([])

    // Closing and reopening the same workspace does not repeat the delivered group.
    await close.execute({ target: 'ws:proj', timeout_ms: 5_000 }, toolExecution(agent))
    const reopened = await callResult(open, openArgs(), toolExecution(agent))
    expect(reopened.advisories).toEqual([])
    expect(agent.injected).toHaveLength(0)
  })

  it('delivers a group again after the agent compaction ends', async () => {
    const { host, agent, open } = await serve({ existingAgent: true })
    const node = serveNode(host, (request) => {
      if (request.method === 'workspace.open') return ok(request, descriptor())
      if (request.method === 'workspace.status') return ok(request, descriptor())
      if (request.method === 'search.glob') return ok(request, glob(['Cargo.toml']))
      return configReply(request, undefined)
    })
    await node.welcome

    const first = await callResult(open, openArgs(), toolExecution(agent))
    expect(first.advisories).toHaveLength(1)

    agent.emit('compaction/prune')
    const pruned = await callResult(open, openArgs(), toolExecution(agent))
    expect(pruned.advisories).toEqual([])

    agent.emit('compaction/end')
    const renewed = await callResult(open, openArgs(), toolExecution(agent))
    expect(renewed.advisories).toHaveLength(1)
    expect(renewed.advisories[0]?.fields.missing).toEqual(['rust-analyzer'])
  })

  it('shares the group key when a mutation comes before open', async () => {
    const { host, agent, write, open } = await serve()
    const node = serveNode(host, (request) => {
      const path = pathOf(request)
      if (request.method === 'workspace.status') return ok(request, descriptor())
      if (request.method === 'workspace.open') return ok(request, descriptor())
      if (request.method === 'search.glob') return ok(request, glob(['Cargo.toml']))
      if (request.method === 'fs.write') {
        return ok(request, wrote(path, 'updated', 'v2', 'fn main() {}\n'))
      }
      return configReply(request, undefined)
    })
    await node.welcome

    const written = await callResult(
      write,
      { target: 'node:alpha', path: `${ROOT}/main.rs`, content: 'fn main() {}\n' },
      toolExecution(agent),
    )
    expect(written.advisories).toHaveLength(1)

    const opened = await callResult(open, openArgs(), toolExecution(agent))
    expect(opened.advisories).toEqual([])
  })

  it('delivers an alternative group once in total', async () => {
    const { host, agent, open, write } = await serve()
    const node = serveNode(host, (request) => {
      const path = pathOf(request)
      if (request.method === 'workspace.open') return ok(request, descriptor())
      if (request.method === 'workspace.status') return ok(request, descriptor())
      if (request.method === 'search.glob') return ok(request, glob(['tsconfig.json']))
      if (request.method === 'fs.write') {
        return ok(request, wrote(path, 'updated', 'v2', 'export {}\n'))
      }
      return configReply(request, undefined)
    })
    await node.welcome

    const opened = await callResult(open, openArgs(), toolExecution(agent))
    expect(opened.advisories).toHaveLength(1)
    const [advisory] = opened.advisories
    expect(advisory?.fields.example.map((block) => block.servers)).toEqual([
      ['typescript-language-server'],
      ['typescript-native'],
    ])

    const written = await callResult(
      write,
      { target: 'node:alpha', path: `${ROOT}/main.tsx`, content: 'export {}\n' },
      toolExecution(agent),
    )
    expect(written.advisories).toEqual([])
  })

  it('suppresses a declared language, then advises once after the declaration is gone', async () => {
    const { host, agent, open, write } = await serve()
    let config: string | undefined =
      '{"servers":{"my-rs":{"fileTypes":[".rs"],"rootMarkers":["Cargo.toml"]}}}'
    const markers = ['Cargo.toml']
    const node = serveNode(host, (request) => {
      const path = pathOf(request)
      if (request.method === 'workspace.open') return ok(request, descriptor())
      if (request.method === 'workspace.status') return ok(request, descriptor())
      if (request.method === 'search.glob') return ok(request, glob(markers))
      if (request.method === 'fs.write') {
        return ok(request, wrote(path, 'updated', 'v2', 'fn main() {}\n'))
      }
      return configReply(request, config)
    })
    await node.welcome

    // A custom `.rs` declaration counts as configured, so nothing is nagged.
    const opened = await callResult(open, openArgs(), toolExecution(agent))
    expect(opened.advisories).toEqual([])

    // Removing it leaves one future chance; the mutation advises once.
    config = undefined
    const writeArgs = {
      target: 'node:alpha',
      path: `${ROOT}/main.rs`,
      content: 'fn main() {}\n',
    }
    const written = await callResult(write, writeArgs, toolExecution(agent))
    expect(written.advisories).toHaveLength(1)
    expect(written.advisories[0]?.fields.missing).toEqual(['rust-analyzer'])

    const again = await callResult(write, writeArgs, toolExecution(agent))
    expect(again.advisories).toEqual([])
  })

  it('offers only the missing block when a file already exists', async () => {
    const { host, agent, open } = await serve()
    const config = '{"servers":{"custom":{"command":"custom-tool","fileTypes":[".foo"]}}}'
    const node = serveNode(host, (request) => {
      if (request.method === 'workspace.open') return ok(request, descriptor())
      if (request.method === 'workspace.status') return ok(request, descriptor())
      if (request.method === 'search.glob') {
        return ok(request, glob(['Cargo.toml', 'package.json']))
      }
      return configReply(request, config)
    })
    await node.welcome

    const opened = await callResult(open, openArgs(), toolExecution(agent))
    expect(opened.advisories).toHaveLength(1)
    const [advisory] = opened.advisories
    expect(advisory?.fields.mode).toBe('append-entries')
    // Appending prints only the members to add: no whole `servers` document.
    for (const block of advisory.fields.example) {
      expect(block.text).not.toContain('"servers"')
      expect(() => JSON.parse(`{${block.text}}`)).not.toThrow()
    }
    expect(advisory?.fields.example[0]?.text).toContain('"rust-analyzer": {')
    // The TypeScript entries are one alternative group, so each is its own block.
    expect(advisory?.fields.example.map((block) => block.groups[0])).toContain('typescript')
  })

  it('offers a servers object when the configuration exists without one', async () => {
    const { host, agent, open } = await serve()
    const node = serveNode(host, (request) => {
      if (request.method === 'workspace.open') return ok(request, descriptor())
      if (request.method === 'workspace.status') return ok(request, descriptor())
      if (request.method === 'search.glob') return ok(request, glob(['Cargo.toml']))
      return configReply(request, '{}')
    })
    await node.welcome

    const opened = await callResult(open, openArgs(), toolExecution(agent))
    const [advisory] = opened.advisories
    expect(advisory?.fields.mode).toBe('add-servers')
    expect(JSON.parse(advisory.fields.example[0].text)).toMatchObject({
      servers: { 'rust-analyzer': { command: 'rust-analyzer' } },
    })
  })

  it('reads only .lsp.json and treats a visible lsp.json as absent', async () => {
    const { host, agent, open } = await serve()
    const visible = '{"servers":{"rust-analyzer":{"command":"rust-analyzer"}}}'
    const node = serveNode(host, (request) => {
      if (request.method === 'workspace.open') return ok(request, descriptor())
      if (request.method === 'workspace.status') return ok(request, descriptor())
      if (request.method === 'search.glob') return ok(request, glob(['Cargo.toml']))
      if (pathOf(request) === VISIBLE_PATH) return fileReply(request, VISIBLE_PATH, visible)
      return configReply(request, undefined)
    })
    await node.welcome

    const opened = await callResult(open, openArgs(), toolExecution(agent))
    // The visible file declares Rust, but it is not configuration: `.lsp.json`
    // does not exist, so the advisory is the whole document to create.
    expect(opened.advisories[0]?.fields.mode).toBe('create-file')
    expect(opened.advisories[0]?.fields.missing).toEqual(['rust-analyzer'])
    const touched = node.requests.map(pathOf).filter((path) => path.length > 0)
    expect(touched).not.toContain(VISIBLE_PATH)
  })

  it('adds a group that appeared after open, without repeating it', async () => {
    const { host, agent, open, write } = await serve()
    let markers: string[] = []
    const node = serveNode(host, (request) => {
      const path = pathOf(request)
      if (request.method === 'workspace.open') return ok(request, descriptor())
      if (request.method === 'workspace.status') return ok(request, descriptor())
      if (request.method === 'search.glob') return ok(request, glob(markers))
      if (request.method === 'fs.write') {
        return ok(request, wrote(path, 'created', 'v1', 'package main\n'))
      }
      return configReply(request, undefined)
    })
    await node.welcome

    const opened = await callResult(open, openArgs(), toolExecution(agent))
    expect(opened.advisories).toEqual([])

    markers = ['go.mod']
    const writeArgs = {
      target: 'node:alpha',
      path: `${ROOT}/main.go`,
      content: 'package main\n',
    }
    const written = await callResult(write, writeArgs, toolExecution(agent))
    expect(written.advisories).toHaveLength(1)
    expect(written.advisories[0]?.fields.example[0]?.servers).toEqual(['gopls'])

    const repeated = await callResult(write, writeArgs, toolExecution(agent))
    expect(repeated.advisories).toEqual([])
  })

  it('reflects declarations that changed after open', async () => {
    const { host, agent, open, write } = await serve()
    let markers = ['Cargo.toml']
    let config: string | undefined
    const node = serveNode(host, (request) => {
      const path = pathOf(request)
      if (request.method === 'workspace.open') return ok(request, descriptor())
      if (request.method === 'workspace.status') return ok(request, descriptor())
      if (request.method === 'search.glob') return ok(request, glob(markers))
      if (request.method === 'fs.write') {
        return ok(request, wrote(path, 'updated', 'v2', 'package main\n'))
      }
      return configReply(request, config)
    })
    await node.welcome

    // The Rust group is advised at open; a later declaration change is about a
    // group that was never given.
    const opened = await callResult(open, openArgs(), toolExecution(agent))
    expect(opened.advisories).toHaveLength(1)

    markers = ['Cargo.toml', 'go.mod']
    config = '{"servers":{"gopls":{"command":"gopls","fileTypes":[".go"]}}}'
    const written = await callResult(
      write,
      { target: 'node:alpha', path: `${ROOT}/main.go`, content: 'package main\n' },
      toolExecution(agent),
    )
    expect(written.advisories).toEqual([])
  })

  it('ignores a .git-only root at open but advises on a matching write once', async () => {
    const { host, agent, open, write } = await serve()
    const node = serveNode(host, (request) => {
      const path = pathOf(request)
      if (request.method === 'workspace.open') return ok(request, descriptor())
      if (request.method === 'workspace.status') return ok(request, descriptor())
      if (request.method === 'search.glob') return ok(request, glob([]))
      if (request.method === 'fs.stat') {
        return path === `${ROOT}/.git`
          ? ok(request, { path, kind: 'directory', size: 0, version: 'v1' })
          : missing(request)
      }
      if (request.method === 'fs.write') {
        return ok(request, wrote(path, 'created', 'v1', 'name: value\n'))
      }
      return undefined
    })
    await node.welcome

    const opened = await callResult(open, openArgs(), toolExecution(agent))
    expect(opened.advisories).toEqual([])

    const writeArgs = {
      target: 'node:alpha',
      path: `${ROOT}/notes.yaml`,
      content: 'name: value\n',
    }
    const written = await callResult(write, writeArgs, toolExecution(agent))
    expect(written.advisories).toHaveLength(1)
    expect(written.advisories[0]?.fields.missing).toEqual(['yamlls'])

    const repeated = await callResult(write, writeArgs, toolExecution(agent))
    expect(repeated.advisories).toEqual([])
  })

  it('drops a pending advisory when its agent is disposed, even if its id is reused', async () => {
    const { host, agent, open } = await serve()
    const held = Promise.withResolvers<Request>()
    const node = serveNode(host, (request) => {
      if (request.method === 'workspace.open') return ok(request, descriptor())
      if (request.method === 'workspace.status') return ok(request, descriptor())
      if (request.method === 'search.glob') {
        held.resolve(request)
        return undefined
      }
      return configReply(request, undefined)
    })
    await node.welcome

    const pending = callResult(open, openArgs(), toolExecution(agent))
    const request = await held.promise
    host.disposeAgent(agent.id)
    const renewed = host.createAgent(agent.id)
    node.send({ type: 'response', id: request.id, ok: true, result: glob(['Cargo.toml']) })

    expect((await pending).advisories).toEqual([])
    expect(renewed.injected).toEqual([])
  })

  it('stays silent when the configuration does not match the node shape', async () => {
    const { host, agent, open } = await serve()
    const node = serveNode(host, (request) => {
      if (request.method === 'workspace.open') return ok(request, descriptor())
      if (request.method === 'workspace.status') return ok(request, descriptor())
      if (request.method === 'search.glob') return ok(request, glob(['Cargo.toml']))
      return configReply(
        request,
        '{"servers":{"rust-analyzer":{"fileTypes":".rs","rootMarkers":["Cargo.toml"]}}}',
      )
    })
    await node.welcome

    const opened = await callResult(open, openArgs(), toolExecution(agent))
    expect(opened.advisories).toEqual([])
  })

  it('makes no detection request at all when configHints is false', async () => {
    const host = await startPlugin({ trusted: TRUSTED })
    hosts.push(host)
    const agent = host.createAgent('agent-1')
    const open = host.tool(agent.id, 'ws_open')
    if (open === undefined) throw new Error('the agent scope has no ws_open tool')
    const node = serveNode(host, (request) => {
      if (request.method === 'workspace.open') return ok(request, descriptor())
      // `ws_open` reads its own post-start status receipt, not advice.
      if (request.method === 'workspace.status') return ok(request, descriptor())
      return undefined
    })
    await node.welcome

    const opened = await callResult(open, openArgs(), toolExecution(agent))
    expect(opened.advisories).toEqual([])
    // `open` always pushes the workspace context and reads the post-start status
    // receipt; what must not appear is a second status read (the advice probe) or
    // a configuration probe.
    const methods = node.requests.map((request) => request.method)
    expect(methods.filter((method) => method === 'workspace.status')).toHaveLength(1)
    expect(methods).not.toContain('fs.stat')
  })
})

describe('configuration shape', () => {
  it('accepts what the node accepts and ignores unknown fields', () => {
    const valid =
      '{"servers":{"rust-analyzer":{"command":"rust-analyzer","args":[],"fileTypes":[".rs"],"rootMarkers":["Cargo.toml"],"initOptions":{},"settings":{},"future":1}}}'
    expect(parseWorkspaceConfig(valid)).toMatchObject({ mode: 'append-entries' })
    expect(parseWorkspaceConfig('{}')).toEqual({
      mode: 'add-servers',
      declarations: new Map(),
    })
    // Empty arrays are legal; only their elements must be non-empty strings.
    expect(
      parseWorkspaceConfig('{"servers":{"x":{"fileTypes":[],"args":[],"rootMarkers":[]}}}'),
    ).toMatchObject({ mode: 'append-entries' })
    // A custom entry without a command is still a perfectly valid declaration.
    const custom = parseWorkspaceConfig('{"servers":{"my-rs":{"fileTypes":[".rs"]}}}')
    expect(custom?.declarations.get('my-rs')).toEqual({ fileTypes: ['.rs'], disabled: false })
  })

  it('abandons a configuration the node would reject', () => {
    for (const text of [
      'not json',
      '[]',
      '{"servers":[]}',
      '{"servers":{"x":[]}}',
      '{"servers":{"x":"y"}}',
      '{"servers":{"x":{"disabled":"yes"}}}',
      '{"servers":{"x":{"command":""}}}',
      '{"servers":{"x":{"command":7}}}',
      '{"servers":{"x":{"languageId":""}}}',
      '{"servers":{"x":{"fileTypes":".rs"}}}',
      '{"servers":{"x":{"fileTypes":[""]}}}',
      '{"servers":{"x":{"fileTypes":[1]}}}',
      '{"servers":{"x":{"args":[""]}}}',
      '{"servers":{"x":{"rootMarkers":[""]}}}',
      '{"servers":{"x":{"rootMarkers":["../Cargo.toml"]}}}',
      '{"servers":{"x":{"rootMarkers":["a/../b"]}}}',
      '{"servers":{"x":{"rootMarkers":["/tmp/Cargo.toml"]}}}',
      '{"servers":{"x":{"rootMarkers":["C:/x"]}}}',
      '{"servers":{"x":{"rootMarkers":["\\\\server"]}}}',
      '{"servers":{"x":{"settings":[]}}}',
      '{"servers":{"x":{"initOptions":[]}}}',
    ]) {
      expect(parseWorkspaceConfig(text), text).toBeUndefined()
    }
  })
})
