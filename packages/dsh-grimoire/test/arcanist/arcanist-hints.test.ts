/**
 * Arcanist's LSP configuration hints over a real socket.
 *
 * The hint is a dsh-side behavior: after a successful `res open` and after a
 * successful `write`/`edit`, Arcanist asks the node — through `workspace.status`,
 * one `search.glob`, and the configuration's `fs.stat`/`fs.read` — which bundled
 * example presets match the root and are not declared, then appends **one**
 * labelled message to the acting agent. Delivery is deduplicated per agent, node,
 * workspace and group: an unchanged configuration, a later edit, a failed append
 * elsewhere or a `close`/`re-open` does not repeat it. An agent-scoped
 * `compaction/end` clears that agent's delivered records so a later trigger may
 * deliver the group again. A group suppressed because
 * the workspace already declares it was never delivered, so removing that
 * declaration leaves one future chance.
 */
import { afterEach, describe, expect, it } from 'vitest'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import type { ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools'
import { Config } from '#src/index'
import type { Request, WeavedToSigil } from 'sigil'
import { LSP_HINT_LABEL, parseWorkspaceConfig } from '#src/arcanist/lsp-hints'
import { connectFakeNode, keypair, sleep, waitFor, type FakeNode } from 'sigil/testing'
import { startPlugin, type FakeAgent, type PluginHost } from '../support/plugin.js'

const keys = keypair()
const hosts: PluginHost[] = []
const nodes: FakeNode[] = []

const TRUSTED = [{ name: 'alpha', key: keys.publicKey }]
const ROOT = '/home/zero/proj'
/** The only configuration path a hint reads, as the node spells it. */
const CONFIG_PATH = `${ROOT}/.lsp.json`
/** A visible configuration file the node does not read at all. */
const VISIBLE_PATH = `${ROOT}/lsp.json`

function execFor(agent: FakeAgent): ToolRunContext {
  return {
    signal: new AbortController().signal,
    agent,
  } as unknown as ToolRunContext
}

/** One workspace descriptor as the node would report it. */
function workspace(path = ROOT, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const name = path.slice(path.lastIndexOf('/') + 1)
  return {
    name,
    path,
    status: 'stopped',
    lsp: [],
    mcp: [],
    ...overrides,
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
 * Whether one request is the `res open` context push reading its own sources.
 *
 * The push asks for an `AGENTS.md` body and globs for nested rules and for the
 * skills directory; a hint probe never does any of those.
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

/** Every fenced `json` block in one hint, in order. */
function jsonBlocks(text: string): string[] {
  return [...text.matchAll(/```json\n([\s\S]*?)\n```/g)].map((match) => match[1] ?? '')
}

/** One configuration file's `fs.stat`/`fs.read` answer, at an exact path. */
function fileReply(request: Request, path: string, config: string): WeavedToSigil {
  if (request.method === 'fs.stat') {
    return ok(request, { path, kind: 'file', size: Buffer.byteLength(config), version: 'v1' })
  }
  const lines = config.split('\n')
  return ok(request, {
    path,
    offset: 1,
    lines: lines.map((text, index) => ({ number: index + 1, text })),
    totalLines: lines.length,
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
      // `res open` pushes the workspace context before it answers, whatever
      // `lsp.configHints` says. Those reads are not hint probes — a probe always
      // starts with `workspace.status` — so they are answered as absent here and
      // never reach a test's own reply.
      if (isContextPush(request)) {
        holder.node?.send(missing(request))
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

/** Serve one plugin with hints enabled and one agent holding `res` and `write`. */
async function serve(options: { readonly existingAgent?: boolean } = {}): Promise<{
  host: PluginHost
  agent: FakeAgent
  res: ToolDefinition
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
  const res = host.tool(agent.id, 'res')
  const write = host.tool(agent.id, 'write')
  if (res === undefined || write === undefined) throw new Error('the agent scope is incomplete')
  return { host, agent, res, write }
}

/** The text of one injected message. */
function textOf(message: UserMessage): string {
  const [block] = message.content
  if (block === undefined || block.type !== 'text') throw new Error('expected one text block')
  return block.text
}

function openArgs(): { action: 'open'; path: string } {
  return { action: 'open', path: 'res://fs/alpha/abs/home/zero/proj' }
}

afterEach(async () => {
  await Promise.all(hosts.splice(0).map(async (host) => host.close()))
  for (const node of nodes.splice(0)) node.close()
})

describe('LSP configuration hints', () => {
  it('keeps hints independent of format-on-write', () => {
    expect(Config({ lsp: { formatOnWrite: true } }).lsp.configHints).toBe(true)
    expect(Config({ lsp: { configHints: false } }).lsp.formatOnWrite).toBe(false)
  })

  it('delivers a group once, and never again without adoption', async () => {
    const { host, agent, res, write } = await serve()
    const node = serveNode(host, (request) => {
      const path = pathOf(request)
      if (request.method === 'workspace.open') return ok(request, workspace(path))
      if (request.method === 'workspace.status') return ok(request, workspace())
      if (request.method === 'workspace.reload') return ok(request, workspace())
      if (request.method === 'workspace.close') return ok(request, workspace())
      if (request.method === 'search.glob') return ok(request, glob(['Cargo.toml']))
      if (request.method === 'fs.write') {
        return ok(request, {
          path,
          operation: 'created',
          version: 'v1',
          before: null,
          after: 'fn main() {}\n',
          workspace: 'proj',
        })
      }
      return configReply(request, undefined)
    })
    await node.welcome

    await res.execute(openArgs(), execFor(agent))
    await waitFor(() => agent.injected.length === 1)
    const text = textOf(agent.injected[0])
    expect(text.startsWith(LSP_HINT_LABEL)).toBe(true)
    expect(text).toContain('Create `res://ws/alpha/proj/.lsp.json`')
    expect(text).toContain('"rust-analyzer"')
    expect(text).toContain('examples copied from the bundled OMP preset table')
    expect(text).toContain('never downloads or installs')
    expect(text).not.toContain('swiftlint')

    // The open hint's own block is a complete file the Agent can save.
    const [created] = jsonBlocks(text)
    expect(created).toBeDefined()
    expect(JSON.parse(created)).toMatchObject({
      servers: { 'rust-analyzer': { command: 'rust-analyzer' } },
    })

    const writeArgs = {
      file_path: 'res://fs/alpha/abs/home/zero/proj/main.rs',
      content: 'fn main() {}\n',
    }
    // The same group was already delivered by `open`, and the Agent never wrote a
    // configuration: later edits stay silent.
    await write.execute(writeArgs, execFor(agent))
    await sleep(150)
    expect(agent.injected).toHaveLength(1)

    await res.execute({ action: 'reload', path: 'res://ws/alpha/proj' }, execFor(agent))
    await sleep(100)
    expect(agent.injected).toHaveLength(1)

    await res.execute({ action: 'close', path: 'res://ws/alpha/proj' }, execFor(agent))
    await res.execute(openArgs(), execFor(agent))
    await sleep(150)
    expect(agent.injected).toHaveLength(1)
  })

  it('confines every path probe to the roots the triggering call proved', async () => {
    const { host, agent, res, write } = await serve()
    const seen: Array<{ readonly method: string; readonly roots: readonly string[] | undefined }> =
      []
    const node = serveNode(host, (request) => {
      seen.push({ method: request.method, roots: request.grant_roots })
      const path = pathOf(request)
      if (request.method === 'workspace.open') return ok(request, workspace(path))
      if (request.method === 'workspace.status') return ok(request, workspace())
      if (request.method === 'search.glob') return ok(request, glob(['Cargo.toml']))
      if (request.method === 'fs.write') {
        return ok(request, {
          path,
          operation: 'created',
          version: 'v1',
          before: null,
          after: 'fn main() {}\n',
          workspace: 'proj',
        })
      }
      return configReply(request, undefined)
    })
    await node.welcome

    await res.execute(openArgs(), execFor(agent))
    await waitFor(() => agent.injected.length === 1)
    await write.execute(
      { file_path: 'res://fs/alpha/abs/home/zero/proj/main.rs', content: 'fn main() {}\n' },
      execFor(agent),
    )
    // The mutation trigger resolves its root from `workspace.status`, which the
    // open trigger never needs: its first appearance proves the second probe ran.
    await waitFor(() => seen.some((entry) => entry.method === 'workspace.status'))

    // The deployment grants this agent `/` on the node, the open and the write
    // resolved it, and every hint probe reuses exactly that snapshot.
    const pathCalls = seen.filter((entry) => entry.method !== 'workspace.status')
    expect(pathCalls.length).toBeGreaterThan(0)
    for (const entry of pathCalls) expect(entry.roots).toEqual(['/'])
    // The lookup is addressed by node and name, never by path, so it carries none.
    for (const entry of seen.filter((probe) => probe.method === 'workspace.status')) {
      expect(entry.roots).toBeUndefined()
    }
  })

  it('delivers a group again after the agent compaction ends', async () => {
    const { host, agent, res } = await serve({ existingAgent: true })
    const node = serveNode(host, (request) => {
      if (request.method === 'workspace.open') return ok(request, workspace())
      if (request.method === 'search.glob') return ok(request, glob(['Cargo.toml']))
      return configReply(request, undefined)
    })
    await node.welcome

    await res.execute(openArgs(), execFor(agent))
    await waitFor(() => agent.injected.length === 1)

    agent.emit('compaction/prune')
    await res.execute(openArgs(), execFor(agent))
    await sleep(150)
    expect(agent.injected).toHaveLength(1)

    agent.emit('compaction/end')
    await res.execute(openArgs(), execFor(agent))
    await waitFor(() => agent.injected.length === 2)
    expect(textOf(agent.injected[1])).toContain('"rust-analyzer"')
  })

  it('shares the group key when a mutation comes before open', async () => {
    const { host, agent, write, res } = await serve()
    const node = serveNode(host, (request) => {
      if (request.method === 'workspace.status') return ok(request, workspace())
      if (request.method === 'workspace.open') return ok(request, workspace())
      if (request.method === 'search.glob') return ok(request, glob(['Cargo.toml']))
      if (request.method === 'fs.write') {
        const path = pathOf(request)
        return ok(request, {
          path,
          operation: 'updated',
          version: 'v2',
          before: 'x',
          after: 'fn main() {}\n',
          workspace: 'proj',
        })
      }
      return configReply(request, undefined)
    })
    await node.welcome

    await write.execute(
      { file_path: 'res://fs/alpha/abs/home/zero/proj/main.rs', content: 'fn main() {}\n' },
      execFor(agent),
    )
    await waitFor(() => agent.injected.length === 1)

    await res.execute(openArgs(), execFor(agent))
    await sleep(150)
    expect(agent.injected).toHaveLength(1)
  })

  it('delivers an alternative group once in total', async () => {
    const { host, agent, res, write } = await serve()
    const node = serveNode(host, (request) => {
      if (request.method === 'workspace.open') return ok(request, workspace())
      if (request.method === 'workspace.status') return ok(request, workspace())
      if (request.method === 'search.glob') return ok(request, glob(['tsconfig.json']))
      if (request.method === 'fs.write') {
        const path = pathOf(request)
        return ok(request, {
          path,
          operation: 'updated',
          version: 'v2',
          before: 'x',
          after: 'export {}\n',
          workspace: 'proj',
        })
      }
      return configReply(request, undefined)
    })
    await node.welcome

    await res.execute(openArgs(), execFor(agent))
    await waitFor(() => agent.injected.length === 1)
    const text = textOf(agent.injected[0])
    expect(text).toContain('For `typescript`, choose exactly ONE')
    expect(text).toContain('typescript-language-server')
    expect(text).toContain('typescript-native')

    await write.execute(
      { file_path: 'res://fs/alpha/abs/home/zero/proj/main.tsx', content: 'export {}\n' },
      execFor(agent),
    )
    await sleep(150)
    expect(agent.injected).toHaveLength(1)
  })

  it('suppresses a declared language, then prompts once after the declaration is gone', async () => {
    const { host, agent, res, write } = await serve()
    let config: string | undefined =
      '{"servers":{"my-rs":{"fileTypes":[".rs"],"rootMarkers":["Cargo.toml"]}}}'
    const node = serveNode(host, (request) => {
      if (request.method === 'workspace.open') return ok(request, workspace())
      if (request.method === 'workspace.status') return ok(request, workspace())
      if (request.method === 'search.glob') return ok(request, glob(['Cargo.toml']))
      if (request.method === 'fs.write') {
        const path = pathOf(request)
        return ok(request, {
          path,
          operation: 'updated',
          version: 'v2',
          before: 'x',
          after: 'fn main() {}\n',
          workspace: 'proj',
        })
      }
      return configReply(request, config)
    })
    await node.welcome

    // A custom `.rs` declaration counts as configured, so nothing is nagged.
    await res.execute(openArgs(), execFor(agent))
    await sleep(150)
    expect(agent.injected).toHaveLength(0)

    // Removing it leaves one future chance; the mutation delivers once.
    config = undefined
    const writeArgs = {
      file_path: 'res://fs/alpha/abs/home/zero/proj/main.rs',
      content: 'fn main() {}\n',
    }
    await write.execute(writeArgs, execFor(agent))
    await waitFor(() => agent.injected.length === 1)
    expect(textOf(agent.injected[0])).toContain('"rust-analyzer"')

    await write.execute(writeArgs, execFor(agent))
    await sleep(150)
    expect(agent.injected).toHaveLength(1)
  })

  it('tells the agent to append only the missing block when a file exists', async () => {
    const { host, agent, res } = await serve()
    const config = '{"servers":{"custom":{"command":"custom-tool","fileTypes":[".foo"]}}}'
    const node = serveNode(host, (request) => {
      if (request.method === 'workspace.open') return ok(request, workspace())
      if (request.method === 'search.glob') {
        return ok(request, glob(['Cargo.toml', 'package.json']))
      }
      const frame = configReply(request, config)
      if (frame !== undefined) return frame
      return undefined
    })
    await node.welcome

    await res.execute(openArgs(), execFor(agent))
    await waitFor(() => agent.injected.length === 1)
    const text = textOf(agent.injected[0])
    expect(text).toContain('Append only these entries inside the existing `servers` object')
    expect(text).toContain('res://ws/alpha/proj/.lsp.json')
    expect(text).not.toContain('Create `res://ws/alpha/proj')
    expect(text).toContain('"rust-analyzer"')
    // `package.json` matches the TypeScript entries, which are one OR group.
    expect(text).toContain('choose exactly ONE')
    expect(text).toContain('OR')

    // Appending prints only the members to add: no whole `servers` document.
    expect(text).not.toContain('"servers": {')
    const blocks = jsonBlocks(text)
    expect(blocks.length).toBeGreaterThan(1)
    for (const block of blocks) {
      expect(block).not.toContain('"servers"')
      expect(() => JSON.parse(`{${block}}`)).not.toThrow()
    }
    expect(blocks[0]).toContain('"rust-analyzer": {')
  })

  it('offers a servers object when the configuration exists without one', async () => {
    const { host, agent, res } = await serve()
    const node = serveNode(host, (request) => {
      if (request.method === 'workspace.open') return ok(request, workspace())
      if (request.method === 'search.glob') return ok(request, glob(['Cargo.toml']))
      return configReply(request, '{}')
    })
    await node.welcome

    await res.execute(openArgs(), execFor(agent))
    await waitFor(() => agent.injected.length === 1)
    const text = textOf(agent.injected[0])
    expect(text).toContain('exists but has no `servers` object')
    expect(text).toContain('keeping every other top-level field unchanged')
    expect(text).not.toContain('Append only these entries')
    const [block] = jsonBlocks(text)
    expect(block).toBeDefined()
    expect(JSON.parse(block)).toMatchObject({
      servers: { 'rust-analyzer': { command: 'rust-analyzer' } },
    })
  })

  it('reads only .lsp.json and treats a visible lsp.json as absent', async () => {
    const { host, agent, res } = await serve()
    const visible = '{"servers":{"rust-analyzer":{"command":"rust-analyzer"}}}'
    const node = serveNode(host, (request) => {
      if (request.method === 'workspace.open') return ok(request, workspace())
      if (request.method === 'search.glob') return ok(request, glob(['Cargo.toml']))
      if (pathOf(request) === VISIBLE_PATH) return fileReply(request, VISIBLE_PATH, visible)
      return configReply(request, undefined)
    })
    await node.welcome

    await res.execute(openArgs(), execFor(agent))
    await waitFor(() => agent.injected.length === 1)
    // The visible file declares Rust, but it is not configuration: `.lsp.json`
    // does not exist, so the hint is the whole document to create.
    const text = textOf(agent.injected[0])
    expect(text).toContain('has no `.lsp.json`')
    expect(text).toContain('Create `res://ws/alpha/proj/.lsp.json`')
    expect(text).toContain('"rust-analyzer"')
    // The visible path is not even asked about.
    const touched = node.requests.map(pathOf).filter((path) => path.length > 0)
    expect(touched).not.toContain(VISIBLE_PATH)
  })

  it('adds a group that appeared after open, without repeating it', async () => {
    const { host, agent, res, write } = await serve()
    let markers: string[] = []
    const node = serveNode(host, (request) => {
      if (request.method === 'workspace.open') return ok(request, workspace())
      if (request.method === 'workspace.status') return ok(request, workspace())
      if (request.method === 'search.glob') return ok(request, glob(markers))
      if (request.method === 'fs.write') {
        const path = pathOf(request)
        return ok(request, {
          path,
          operation: 'created',
          version: 'v1',
          before: null,
          after: 'package main\n',
          workspace: 'proj',
        })
      }
      return configReply(request, undefined)
    })
    await node.welcome

    await res.execute(openArgs(), execFor(agent))
    await sleep(150)
    expect(agent.injected).toHaveLength(0)

    markers = ['go.mod']
    const writeArgs = {
      file_path: 'res://fs/alpha/abs/home/zero/proj/main.go',
      content: 'package main\n',
    }
    await write.execute(writeArgs, execFor(agent))
    await waitFor(() => agent.injected.length === 1)
    expect(textOf(agent.injected[0])).toContain('"gopls"')

    await write.execute(writeArgs, execFor(agent))
    await sleep(150)
    expect(agent.injected).toHaveLength(1)
  })

  it('reflects declarations that changed after open', async () => {
    const { host, agent, res, write } = await serve()
    let markers = ['Cargo.toml']
    let config: string | undefined
    const node = serveNode(host, (request) => {
      if (request.method === 'workspace.open') return ok(request, workspace())
      if (request.method === 'workspace.status') return ok(request, workspace())
      if (request.method === 'search.glob') return ok(request, glob(markers))
      if (request.method === 'fs.write') {
        const path = pathOf(request)
        return ok(request, {
          path,
          operation: 'updated',
          version: 'v2',
          before: 'x',
          after: 'package main\n',
          workspace: 'proj',
        })
      }
      return configReply(request, config)
    })
    await node.welcome

    // The Rust group is delivered at open; a later declaration change is about a
    // group that was never delivered.
    await res.execute(openArgs(), execFor(agent))
    await waitFor(() => agent.injected.length === 1)

    markers = ['Cargo.toml', 'go.mod']
    config = '{"servers":{"gopls":{"command":"gopls","fileTypes":[".go"]}}}'
    await write.execute(
      { file_path: 'res://fs/alpha/abs/home/zero/proj/main.go', content: 'package main\n' },
      execFor(agent),
    )
    await sleep(150)
    expect(agent.injected).toHaveLength(1)
  })

  it('ignores a .git-only root at open but hints on a matching write once', async () => {
    const { host, agent, res, write } = await serve()
    const node = serveNode(host, (request) => {
      if (request.method === 'workspace.open') return ok(request, workspace())
      if (request.method === 'workspace.status') return ok(request, workspace())
      if (request.method === 'search.glob') return ok(request, glob([]))
      if (request.method === 'fs.stat') {
        const path = pathOf(request)
        return path === `${ROOT}/.git`
          ? ok(request, { path, kind: 'directory', size: 0, version: 'v1' })
          : missing(request)
      }
      if (request.method === 'fs.write') {
        const path = pathOf(request)
        return ok(request, {
          path,
          operation: 'created',
          version: 'v1',
          before: null,
          after: 'name: value\n',
          workspace: 'proj',
        })
      }
      return undefined
    })
    await node.welcome

    await res.execute(openArgs(), execFor(agent))
    await sleep(150)
    expect(agent.injected).toHaveLength(0)

    const writeArgs = {
      file_path: 'res://fs/alpha/abs/home/zero/proj/notes.yaml',
      content: 'name: value\n',
    }
    await write.execute(writeArgs, execFor(agent))
    await waitFor(() => agent.injected.length === 1)
    expect(textOf(agent.injected[0])).toContain('"yamlls"')

    await write.execute(writeArgs, execFor(agent))
    await sleep(150)
    expect(agent.injected).toHaveLength(1)
  })

  it('drops a pending hint when its agent is disposed, even if its id is reused', async () => {
    const { host, agent, res } = await serve()
    const held = Promise.withResolvers<Request>()
    const node = serveNode(host, (request) => {
      if (request.method === 'workspace.open') return ok(request, workspace())
      if (request.method === 'search.glob') {
        held.resolve(request)
        return undefined
      }
      return configReply(request, undefined)
    })
    await node.welcome

    await res.execute(openArgs(), execFor(agent))
    const request = await held.promise
    host.disposeAgent(agent.id)
    const renewed = host.createAgent(agent.id)
    node.send({ type: 'response', id: request.id, ok: true, result: glob(['Cargo.toml']) })
    await sleep(150)
    expect(agent.injected).toHaveLength(0)
    expect(renewed.injected).toHaveLength(0)
  })

  it('stays silent when the configuration does not match the node shape', async () => {
    const { host, agent, res } = await serve()
    const node = serveNode(host, (request) => {
      if (request.method === 'workspace.open') return ok(request, workspace())
      if (request.method === 'search.glob') return ok(request, glob(['Cargo.toml']))
      return configReply(
        request,
        '{"servers":{"rust-analyzer":{"fileTypes":".rs","rootMarkers":["Cargo.toml"]}}}',
      )
    })
    await node.welcome

    await res.execute(openArgs(), execFor(agent))
    await sleep(150)
    expect(agent.injected).toHaveLength(0)
  })

  it('makes no detection request at all when configHints is false', async () => {
    const host = await startPlugin({ trusted: TRUSTED })
    hosts.push(host)
    const agent = host.createAgent('agent-1')
    const res = host.tool(agent.id, 'res')
    if (res === undefined) throw new Error('the agent scope has no res tool')
    const node = serveNode(host, (request) =>
      request.method === 'workspace.open' ? ok(request, workspace()) : undefined,
    )
    await node.welcome

    await res.execute(openArgs(), execFor(agent))
    await sleep(150)
    // `open` always pushes the workspace context, so its own reads are expected;
    // what must not appear is a hint probe, which always starts with a status read.
    expect(node.requests.map((request) => request.method)).not.toContain('workspace.status')
    expect(node.requests.map((request) => request.method)).not.toContain('fs.stat')
    expect(agent.injected).toHaveLength(0)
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
