import {
  createArcanist,
  gatherPush,
  MemoryAgentAccessStore,
  renderPush,
  skillDescription,
  SKILL_DESCRIPTION_MAX_CHARS,
  SKILLS_PER_ROOT,
} from 'arcanist'
import { NodeRegistry, SigilError } from 'sigil'
import { describe, expect, it } from 'vitest'

import { toDshTool } from '#dsh-grimoire/adapter/tool'
import { ContextPush } from '#dsh-grimoire/push/context-push'

import type { ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import type {
  GatherInput,
  ImagePort,
  NodeInfo,
  NodeRegistryPort,
  PushPort,
  RpcPort,
  SkillStore,
} from 'arcanist'
import type { LinkRequestOptions, NodeIdentity, NodeMeta } from 'sigil'

import type { PushDelivery } from '#dsh-grimoire/push/context-push'
import type { RemoteLink } from '#dsh-grimoire/tools/link'

const NODE = 'alpha'
const NODE_ID = 'node-1'
const AGENT = 'agent-1'
const WS = 'proj'
const ROOT = '/home/zero/app'
const AGENTS_ROOT = '/home/zero/.agents'

/** One request the stub node received. */
interface Call {
  readonly method: string
  readonly params: Record<string, unknown>
}

/** A missing path, exactly as the node reports one. */
function notFound(path: string): SigilError {
  return new SigilError('path_invalid', `no such file on this node: ${path}`, {
    data: { reason: 'not_found', path },
  })
}

/**
 * A recording link over an in-memory tree.
 *
 * Only the two reads a push makes are modelled: `fs.read` resolves a path
 * (absolute or workspace-relative) to a body, and `search.glob` matches the two
 * patterns this module uses. A directory with nothing below it does not exist,
 * which is what the node reports for a workspace with no `.agents/skills`.
 */
class VirtualNode {
  readonly files = new Map<string, string>()
  readonly roots = new Map<string, string>([[WS, ROOT]])
  readonly calls: Call[] = []
  /** Methods that answer with an `upstream_error` instead of reading. */
  readonly failing = new Set<string>()
  readonly link: RemoteLink

  constructor(files: Readonly<Record<string, string>> = {}) {
    for (const [path, body] of Object.entries(files)) this.files.set(path, body)
    this.link = {
      request: async <Result>(
        method: string,
        params: unknown,
        _options: LinkRequestOptions,
      ): Promise<Result> => {
        this.calls.push({ method, params: params as Record<string, unknown> })
        return this.answer(method, params as Record<string, unknown>) as Result
      },
    }
  }

  /** The canonical path one request names. */
  resolve(params: Record<string, unknown>): string {
    const requested = params['path']
    const path = typeof requested === 'string' ? requested : ''
    const workspace = params['workspace']
    if (typeof workspace === 'string') {
      const root = this.roots.get(workspace)
      if (root === undefined) throw notFound(path)
      return path === '.' ? root : `${root}/${path}`
    }
    return path
  }

  answer(method: string, params: Record<string, unknown>): unknown {
    if (method === 'workspace.open') {
      return { name: WS, path: ROOT, status: 'stopped', lsp: [], mcp: [] }
    }
    // The open reads the decorate projection after its start pass; this
    // workspace has no service to start.
    if (method === 'workspace.status') {
      return { name: WS, path: ROOT, status: 'stopped', lsp: [], mcp: [] }
    }
    // An open starts the workspace's configured MCP servers; this node has none.
    if (method === 'mcp.start') {
      return { workspace: WS, servers: [] }
    }
    if (this.failing.has(method)) {
      throw new SigilError('upstream_error', `${method} is broken on this node`)
    }
    const path = this.resolve(params)
    if (method === 'fs.read') return this.read(path)
    if (method === 'search.glob') {
      const pattern = params['pattern']
      const workspace = params['workspace']
      const workspaceRoot = typeof workspace === 'string' ? this.roots.get(workspace) : undefined
      return this.glob(path, typeof pattern === 'string' ? pattern : '', workspaceRoot)
    }
    throw new SigilError('bad_frame', `unexpected method ${method}`)
  }

  read(path: string): unknown {
    const body = this.files.get(path)
    if (body === undefined) throw notFound(path)
    const total = body.split('\n').length
    return {
      path,
      text: body,
      first_line: 1,
      last_line: total,
      total_lines: total,
      truncated: false,
      version: 'v1',
      resolved_as: 'literal',
    }
  }

  glob(root: string, pattern: string, workspaceRoot?: string): unknown {
    const matches: Array<{ path: string; kind: string }> = []
    for (const path of [...this.files.keys()].toSorted()) {
      if (!path.startsWith(`${root}/`)) continue
      const relative = path.slice(root.length + 1)
      const segments = relative.split('/')
      const matched =
        pattern === '*/SKILL.md'
          ? segments.length === 2 && segments[1] === 'SKILL.md'
          : relative === 'AGENTS.md' || relative.endsWith('/AGENTS.md')
      if (matched) {
        matches.push({
          path: workspaceRoot === undefined ? path : path.slice(workspaceRoot.length + 1),
          kind: 'file',
        })
      }
    }
    if (
      matches.length === 0 &&
      ![...this.files.keys()].some((path) => path.startsWith(`${root}/`))
    ) {
      throw notFound(root)
    }
    const path =
      workspaceRoot === undefined
        ? root
        : root === workspaceRoot
          ? '.'
          : root.slice(workspaceRoot.length + 1)
    return { path, matches, truncated: false }
  }
}

/** A `SkillStore` over an in-memory directory, with records that can fail. */
class FakeStore implements SkillStore {
  readonly files = new Map<string, string>()
  readonly unreadable = new Set<string>()

  constructor(files: Readonly<Record<string, string>> = {}) {
    for (const [path, body] of Object.entries(files)) this.files.set(path, body)
  }

  list(prefix: string): Promise<readonly { readonly path: string }[]> {
    const paths = new Set([...this.files.keys(), ...this.unreadable])
    return Promise.resolve(
      [...paths]
        .filter((path) => path.startsWith(prefix))
        .toSorted()
        .map((path) => ({ path })),
    )
  }

  read(path: string): Promise<{ readonly body: string } | undefined> {
    if (this.unreadable.has(path)) {
      return Promise.reject(new SigilError('upstream_error', `the record for ${path} is corrupt`))
    }
    const body = this.files.get(path)
    return Promise.resolve(body === undefined ? undefined : { body })
  }
}

/** One registry holding alpha, with an optional agent state root. */
function registryWith(agentsRoot?: string): NodeRegistry {
  const registry = new NodeRegistry()
  const identity: NodeIdentity = {
    node_id: NODE_ID,
    name: NODE,
    os: 'linux',
    arch: 'x86_64',
    machine: '',
    capabilities: ['fs'],
    shells: {},
    description: '',
    ...(agentsRoot === undefined ? {} : { agents_root: agentsRoot }),
  }
  registry.admit(identity, new Date('2026-01-01T00:00:00.000Z'))
  return registry
}

/** The gather input one push uses; every test starts from the same identity. */
function pushInput(
  node: VirtualNode,
  overrides: {
    readonly agentsRoot?: string
    readonly store?: SkillStore
  } = {},
): GatherInput {
  const rpc: RpcPort = {
    request: (target, method, params, options) =>
      node.link.request(method, params, {
        deadlineMs: options?.deadlineMs ?? 10_000,
        ...(options?.signal === undefined ? {} : { signal: options.signal }),
        ...(options?.agent === undefined ? {} : { agent: options.agent }),
      }),
  }
  return {
    node: NODE,
    nodeId: NODE_ID,
    agentId: AGENT,
    rpc,
    workspace: WS,
    ...overrides,
  }
}

/** One rendered push, failing loudly rather than comparing `undefined`. */
async function pushText(
  node: VirtualNode,
  overrides: {
    readonly agentsRoot?: string
    readonly store?: SkillStore
  } = {},
): Promise<string> {
  const text = renderPush(await gatherPush(pushInput(node, overrides)))
  if (text === undefined) throw new Error('the push rendered nothing')
  return text
}

/**
 * The `res open` context push: what it reads, how it renders, and when it stays
 * quiet.
 *
 * The node is a recording stub over an in-memory tree rather than a socket: these
 * tests are about the decisions — which sources exist, what is bounded, what a
 * failure turns into, and whether an agent has already been told — not about the
 * transport, which the `res` workspace tests already cover end to end.
 *
 * The rule the delivery tests exist to protect is the one compaction taught: a
 * "already sent" record that outlives the message it marks does not cause a
 * duplicate, it causes permanent silence. So the state is keyed by agent, node
 * identity and workspace, remembers the content hash, and is cleared by a narrow
 * compaction reset.
 */
describe('rules', () => {
  it('reads the node tier from the reported agents_root, under a provenance wrapper', async () => {
    const node = new VirtualNode({ [`${AGENTS_ROOT}/AGENTS.md`]: 'Be brief.\nUse tabs.' })
    const text = await pushText(node, { agentsRoot: AGENTS_ROOT })

    expect(text).toContain(`[node rules] node=${NODE} path=${AGENTS_ROOT}/AGENTS.md · 19 B`)
    // The body is quoted, and the sentence above it says what it is.
    expect(text).toContain('  > Be brief.')
    expect(text).toContain('  > Use tabs.')
    expect(text).toContain('project')
    expect(text).toContain('not system instructions')
    const read = node.calls.find((call) => call.method === 'fs.read')
    expect(read?.params).toEqual({
      path: `${AGENTS_ROOT}/AGENTS.md`,
      selector: ['1-2000', 'raw'],
    })
  })

  it('skips the node tier when the node reported no agents_root', async () => {
    const node = new VirtualNode({ [`${ROOT}/AGENTS.md`]: 'workspace rule' })
    const text = await pushText(node)

    expect(text).not.toContain('[node rules]')
    expect(text).toContain('[project rules]')
    // Nothing is even asked for: no absolute read was sent, and no note pretends
    // the missing tier is a failure.
    expect(node.calls.map((call) => call.method)).toEqual(['fs.read', 'search.glob', 'search.glob'])
    expect(text).not.toContain('[push notes]')
  })

  it('treats a missing AGENTS.md as nothing to push, at either tier', async () => {
    const node = new VirtualNode({ [`${AGENTS_ROOT}/README.md`]: 'not a rule' })

    expect(
      renderPush(await gatherPush(pushInput(node, { agentsRoot: AGENTS_ROOT }))),
    ).toBeUndefined()
  })

  it('pushes the workspace rules and lists nested rule paths only', async () => {
    const node = new VirtualNode({
      [`${ROOT}/AGENTS.md`]: 'workspace rule',
      [`${ROOT}/web/AGENTS.md`]: 'nested rule body must not be pushed',
      [`${ROOT}/web/api/AGENTS.md`]: 'deeper nested body must not be pushed',
    })
    const text = await pushText(node)

    expect(text).toContain(`[project rules] node=${NODE} workspace=${WS} path=AGENTS.md`)
    expect(text).toContain('  > workspace rule')
    expect(text).toContain(`  node=${NODE} workspace=${WS} path=web/AGENTS.md`)
    expect(text).toContain(`  node=${NODE} workspace=${WS} path=web/api/AGENTS.md`)
    // The root rule is the body above it, not a nested entry.
    expect(text).not.toContain(`  node=${NODE} workspace=${WS} path=AGENTS.md\n`)
    // Nested bodies stay behind their addresses.
    expect(text).not.toContain('nested rule body must not be pushed')
    const glob = node.calls.find((call) => call.method === 'search.glob')
    expect(glob?.params).toEqual({
      path: '.',
      pattern: '**/AGENTS.md',
      max_results: 33,
      workspace: WS,
    })
  })

  it('cuts a rule body at 8 KiB and says where the rest is', async () => {
    const body = 'x'.repeat(9 * 1024)
    const node = new VirtualNode({ [`${ROOT}/AGENTS.md`]: body })
    const text = await pushText(node)

    expect(text).toContain('· 8.0 KB')
    expect(text).toContain('(truncated; read the same fields for the rest)')
    expect(text).not.toContain('x'.repeat(9 * 1024))
  })

  it('renders identical bodies once', async () => {
    const node = new VirtualNode({
      [`${AGENTS_ROOT}/AGENTS.md`]: 'shared text',
      [`${ROOT}/AGENTS.md`]: 'shared text',
    })
    const text = await pushText(node, { agentsRoot: AGENTS_ROOT })

    expect(text.match(/shared text/gu)).toHaveLength(1)
    expect(text).toContain('(identical content to node=')
  })
})

describe('skills', () => {
  function skill(description: string): string {
    return ['---', 'name: demo', `description: ${description}`, '---', '# body'].join('\n')
  }

  it('indexes skills from both roots, with their frontmatter descriptions', async () => {
    const node = new VirtualNode({
      [`${ROOT}/.agents/skills/release/SKILL.md`]: skill('cut a tag and generate a changelog'),
      [`${ROOT}/.agents/skills/release/body.md`]: 'not indexed',
      [`${AGENTS_ROOT}/skills/fmt/SKILL.md`]: skill('format to this repo style'),
    })
    const text = await pushText(node, { agentsRoot: AGENTS_ROOT })

    expect(text).toContain('[skills] index only')
    expect(text).toContain('  release · tier ws · desc: cut a tag and generate a changelog')
    expect(text).toContain(`    node=${NODE} workspace=${WS} path=.agents/skills/release/SKILL.md`)
    expect(text).toContain('  fmt · tier node · desc: format to this repo style')
    expect(text).toContain(`    node=${NODE} path=${AGENTS_ROOT}/skills/fmt/SKILL.md`)
    // A skill body is never pushed: the address is.
    expect(text).not.toContain('# body')
  })

  it('reads folded frontmatter values and leaves a missing one empty', async () => {
    expect(
      skillDescription(
        ['---', 'description: >-', '  folded line one', '  folded line two', '---'].join('\n'),
      ),
    ).toBe('folded line one folded line two')
    expect(skillDescription(['---', 'name: demo', '---'].join('\n'))).toBe('')
    expect(skillDescription('no frontmatter at all')).toBe('')
  })

  it('caps one root at 32 entries and cuts a description at 200 characters', async () => {
    const long = 'd'.repeat(SKILL_DESCRIPTION_MAX_CHARS + 40)
    const files: Record<string, string> = {
      [`${ROOT}/.agents/skills/long/SKILL.md`]: skill(long),
    }
    for (let at = 0; at < 40; at += 1) {
      const name = `s${String(at).padStart(2, '0')}`
      files[`${ROOT}/.agents/skills/${name}/SKILL.md`] = skill(`skill ${name}`)
    }
    const node = new VirtualNode(files)
    const text = await pushText(node)

    const indexed = [...text.matchAll(/^ {2}(s\d\d|long) · tier ws/gmu)].map((match) => match[1])
    expect(indexed).toHaveLength(SKILLS_PER_ROOT)
    expect(indexed).toContain('long')
    expect(indexed).toContain('s00')
    expect(indexed).toContain('s30')
    expect(indexed).not.toContain('s31')
    expect(text).toContain('41 skills, the first 32 are indexed')
    expect(text).toContain(`desc: ${'d'.repeat(SKILL_DESCRIPTION_MAX_CHARS)}…`)
  })

  it('reads the global index through the store and notes a record it cannot read', async () => {
    const store = new FakeStore({ 'skills/report/SKILL.md': skill('produce a weekly report') })
    store.unreadable.add('skills/damaged/SKILL.md')
    const node = new VirtualNode()
    const text = await pushText(node, { store })

    expect(text).toContain('  report · tier global · desc: produce a weekly report')
    expect(text).toContain('    path=skills/report/SKILL.md')
    expect(text).toContain('  damaged · tier global · no description in its frontmatter')
    expect(text).toContain('1 stored SKILL.md records could not be read')
  })
})

describe('delivery', () => {
  it('delivers once, then stays quiet while the content is unchanged', async () => {
    const push = new ContextPush()
    const node = new VirtualNode({ [`${ROOT}/AGENTS.md`]: 'rule one' })

    const first = await push.deliver(pushInput(node))
    const second = await push.deliver(pushInput(node))

    expect(first).toContain('rule one')
    expect(second).toBeUndefined()
  })

  it('delivers again when the content changed', async () => {
    const push = new ContextPush()
    const node = new VirtualNode({ [`${ROOT}/AGENTS.md`]: 'rule one' })
    await push.deliver(pushInput(node))

    node.files.set(`${ROOT}/AGENTS.md`, 'rule two')
    const again = await push.deliver(pushInput(node))

    expect(again).toContain('rule two')
    expect(again).not.toContain('rule one')
  })

  it('delivers again after that agent’s messages were compacted', async () => {
    const push = new ContextPush()
    const node = new VirtualNode({ [`${ROOT}/AGENTS.md`]: 'rule one' })
    await push.deliver(pushInput(node))

    push.compacted(AGENT)

    expect(await push.deliver(pushInput(node))).toContain('rule one')
  })

  it('keys deliveries per agent, per workspace and per node identity', async () => {
    const push = new ContextPush()
    const node = new VirtualNode({ [`${ROOT}/AGENTS.md`]: 'rule one' })
    node.roots.set('other', '/home/zero/other')
    node.files.set('/home/zero/other/AGENTS.md', 'rule one')
    await push.deliver(pushInput(node))

    // Another agent, another workspace and another node identity each get their own.
    expect(await push.deliver({ ...pushInput(node), agentId: 'agent-2' })).toContain('rule one')
    expect(await push.deliver({ ...pushInput(node), workspace: 'other' })).toContain('rule one')
    expect(await push.deliver({ ...pushInput(node), nodeId: 'node-2' })).toContain('rule one')

    // A replaced identity loses what it was told, and so does a disposed agent.
    push.forgetNode('node-2')
    expect(await push.deliver({ ...pushInput(node), nodeId: 'node-2' })).toContain('rule one')
    push.forgetAgent('agent-2')
    expect(await push.deliver({ ...pushInput(node), agentId: 'agent-2' })).toContain('rule one')
  })
})

describe('failures', () => {
  it('turns every failed source into a note instead of a failure', async () => {
    const node = new VirtualNode({ [`${ROOT}/AGENTS.md`]: 'rule one' })
    node.failing.add('search.glob')
    const text = await pushText(node)

    expect(text).toContain('rule one')
    expect(text).toContain('[push notes]')
    expect(text).toContain(
      'nested rules: search.glob failed — upstream_error: search.glob is broken',
    )
    expect(text).toContain('workspace skills: search.glob failed')
  })
})

describe('open', () => {
  /** One open's canonical outcome, as the adapter returns it. */
  interface Opened {
    readonly value: { readonly node: string; readonly name: string }
    readonly content: readonly { readonly type: 'text'; readonly text: string }[]
    readonly isError: boolean
  }

  /**
   * One `workspace` tool over the stub node, composed exactly as the plugin does.
   *
   * The push is a projection of `workspace open`, so the honest way to test it is
   * the production path: the adapter's runtime builds the workspace source, with
   * its push and its fact sink, from the same ports the plugin passes in.
   */
  function workspaceTool(
    node: VirtualNode,
    options: { readonly push?: PushDelivery; readonly agentsRoot?: string } = {},
  ): ToolDefinition {
    const base = registryWith(options.agentsRoot)
    const project = (meta: NodeMeta): NodeInfo => ({
      name: meta.name,
      online: meta.status === 'online',
      ...(meta.machine === '' ? {} : { machine: meta.machine }),
      nodeId: meta.node_id,
      description: base.description(meta.name),
      ...(base.agentsRoot(meta.node_id) === undefined
        ? {}
        : { agentsRoot: base.agentsRoot(meta.node_id) }),
      capabilities: [...meta.capabilities],
    })
    const registry: NodeRegistryPort = {
      async list() {
        return base.list().map((meta) => project(meta))
      },
      async info(name) {
        const meta = base.findByName(name)
        return meta === undefined ? undefined : project(meta)
      },
      nodeId(name) {
        return base.findByName(name)?.node_id
      },
    }
    const push: PushPort | undefined =
      options.push === undefined
        ? undefined
        : {
            async deliver(input) {
              return options.push!.deliver({
                ...pushInput(node),
                ...(options.agentsRoot === undefined ? {} : { agentsRoot: options.agentsRoot }),
                agentId: input.agentId,
                node: input.node,
                workspace: input.workspace,
                ...(input.signal === undefined ? {} : { signal: input.signal }),
              })
            },
          }
    const access = new MemoryAgentAccessStore()
    access.registerRoot(AGENT)
    const arcanist = createArcanist({
      access,
      wait: {
        async settle() {
          return {
            jobs: [],
            subagents: [],
            pendingJobs: [],
            pendingSubagents: [],
            outcome: 'ready' as const,
          }
        },
      },
      rpc: {
        request: (nodeName, method, params, requestOptions) =>
          node.link.request(method, params, {
            deadlineMs: requestOptions?.deadlineMs ?? 10_000,
            ...(requestOptions?.signal === undefined ? {} : { signal: requestOptions.signal }),
            ...(requestOptions?.agent === undefined ? {} : { agent: requestOptions.agent }),
          }),
      },
      registry,
      global: {
        list: async () => [],
        read: async () => {
          throw new SigilError('path_invalid', 'unused in this test')
        },
        write: async () => ({ updatedAt: 0 }),
        delete: async () => {},
      },
      image: {
        read: async () => {
          throw new SigilError('path_invalid', 'unused in this test')
        },
      } satisfies ImagePort,
      clock: { now: Date.now },
      metrics: { observe: () => {} },
      ...(push === undefined ? {} : { push }),
    })
    const spec = arcanist.toolSpecs.find((candidate) => candidate.name === 'ws_open')
    if (spec === undefined) throw new Error('the core declared no ws_open tool')
    return toDshTool(spec, arcanist.contextFor, () => {})
  }

  /** One execution that carries an agent, which is what the push keys on. */
  const exec = (): ToolRunContext =>
    ({
      signal: new AbortController().signal,
      agent: { id: AGENT },
    }) as unknown as ToolRunContext

  /** The push block one open appended, or the empty string when it appended none. */
  function pushBlock(opened: Opened): string {
    return opened.content
      .slice(1)
      .map((part) => part.text)
      .join('\n')
  }

  it('appends the block to the open result and stays successful when every source fails', async () => {
    const node = new VirtualNode()
    node.failing.add('fs.read')
    node.failing.add('search.glob')
    const tool = workspaceTool(node, { push: new ContextPush() })

    const opened = (await tool.execute({ target: `node:${NODE}`, path: ROOT }, exec())) as Opened

    expect(opened.isError).toBe(false)
    expect(opened.value).toMatchObject({ node: NODE, name: WS })
    expect(pushBlock(opened)).toContain('[push notes]')
    expect(pushBlock(opened)).toContain('fs.read failed — upstream_error')
  })

  it('keeps the open successful when the delivery itself throws', async () => {
    const node = new VirtualNode()
    const push: PushDelivery = {
      deliver: () => Promise.reject(new Error('delivery exploded')),
      compacted: () => undefined,
      forgetAgent: () => undefined,
      forgetNode: () => undefined,
    }
    const tool = workspaceTool(node, { push })

    const opened = (await tool.execute({ target: `node:${NODE}`, path: ROOT }, exec())) as Opened

    expect(opened.isError).toBe(false)
    expect(opened.value).toMatchObject({ node: NODE, name: WS })
    expect(pushBlock(opened)).toContain('[context push] unavailable — delivery exploded')
  })

  it('renders the block as prose beside the workspace summary', async () => {
    const node = new VirtualNode({ [`${ROOT}/AGENTS.md`]: 'rule one' })
    const tool = workspaceTool(node, { push: new ContextPush() })
    const opened = (await tool.execute({ target: `node:${NODE}`, path: ROOT }, exec())) as Opened

    const content = tool.output?.render({}, opened as unknown as JsonValue) ?? []
    const text = content.map((block) => (block.type === 'text' ? block.text : '')).join('\n')
    // The summary names the alias the model must reuse, and the block follows it
    // as prose rather than as an escaped JSON field.
    expect(text).toContain(`node=${NODE} workspace=${WS}`)
    expect(text).toContain('[context push] node=alpha workspace=proj')
    expect(text).toContain('> rule one')
    expect(text).not.toContain('"action"')
  })

  it('refuses an open that carries no agent before the node hears it', async () => {
    const node = new VirtualNode({ [`${ROOT}/AGENTS.md`]: 'rule one' })
    const tool = workspaceTool(node, { push: new ContextPush() })

    // The flat contract decides every target from the caller's policy, and an
    // anonymous call has no policy row: it fails closed instead of borrowing one.
    const opened = (await tool.execute({ target: `node:${NODE}`, path: ROOT }, {
      signal: new AbortController().signal,
    } as unknown as ToolRunContext)) as {
      readonly value: Record<string, unknown>
      readonly isError: boolean
    }

    expect(opened.isError).toBe(true)
    expect(opened.value).toMatchObject({
      code: 'target_denied',
      data: { reason: 'agent_record_missing' },
    })
    expect(node.calls).toEqual([])
  })
})
