import { Context } from '@deepseek-ai/cordis'
import { METHOD_FS_STAT, METHOD_SEARCH_GLOB, METHOD_WORKSPACE_STATUS, SigilError } from 'sigil'
import { describe, expect, it } from 'vitest'

import { LspConfigAdvice } from '#dsh-grimoire/lsp-hints/lsp-hints'
import { LSP_HINT_LABEL } from '#dsh-grimoire/lsp-hints/render'

import type { Logger } from '@deepseek-ai/cordis'
import type { AdviceInput, Advisory, Json } from 'arcanist'

import type { RemoteLink } from '#dsh-grimoire/tools/link'

const ROOT = '/home/zero/proj'
const OTHER_ROOT = '/home/zero/other'

const log = new Context().logger('lsp-config-test')

/** One held `search.glob`, released by the test. */
interface HeldGlob {
  readonly resolve: (value: unknown) => void
}

/** What one scripted node can see: its roots, and the configuration it has. */
interface ScriptedWorld {
  /** Workspace name → canonical root, as `workspace.status` reports it. */
  readonly roots?: Record<string, string>
  /** The `.lsp.json` body this node has; omitted means the workspace has none. */
  readonly config?: string
}

/**
 * A link that holds every marker glob, answers status, serves one `.lsp.json`,
 * and reports every other path as missing.
 */
class ScriptedLink implements RemoteLink {
  readonly globs: HeldGlob[] = []
  readonly calls: string[] = []
  /** The `.lsp.json` body this node has; `undefined` means the workspace has none. */
  config: string | undefined
  readonly #roots: Record<string, string>

  constructor(world: ScriptedWorld = {}) {
    this.#roots = { proj: ROOT, other: OTHER_ROOT, ...world.roots }
    this.config = world.config
  }

  request<Result = unknown>(method: string, params: unknown, _options: unknown): Promise<Result> {
    this.calls.push(method)
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the link caller chooses Result for the answer to each scripted method
    return this.#respond(method, params) as Promise<Result>
  }

  #respond(method: string, params: unknown): Promise<unknown> {
    if (method === METHOD_SEARCH_GLOB) {
      const held = Promise.withResolvers<unknown>()
      this.globs.push({ resolve: held.resolve })
      return held.promise
    }
    if (method === METHOD_WORKSPACE_STATUS) {
      const name = fieldOf(params, 'name')
      const path = this.#roots[name] ?? ROOT
      return Promise.resolve({ name, path, status: 'stopped', lsp: [], mcp: [] })
    }
    const config = this.config
    const path = fieldOf(params, 'path')
    if (config !== undefined && path.endsWith('/.lsp.json')) {
      return Promise.resolve(
        method === METHOD_FS_STAT ? statOf(path, config) : readOf(path, config),
      )
    }
    return Promise.reject(
      new SigilError('path_invalid', 'no such file', { data: { reason: 'not_found' } }),
    )
  }
}

/** One string field of a request's params, or the empty string. */
function fieldOf(params: unknown, key: string): string {
  if (typeof params !== 'object' || params === null) return ''
  if (!(key in params)) return ''
  const value: unknown = Reflect.get(params, key)
  return typeof value === 'string' ? value : ''
}

/** One configuration file's `fs.stat` answer. */
function statOf(path: string, config: string): unknown {
  return { path, kind: 'file', size: Buffer.byteLength(config), version: 'v1' }
}

/** One configuration file's `fs.read` answer. */
function readOf(path: string, config: string): unknown {
  const total = config.split('\n').length
  return {
    path,
    text: config,
    first_line: 1,
    last_line: total,
    total_lines: total,
    truncated: false,
    version: 'v1',
    resolved_as: 'literal',
  }
}

/** One `search.glob` answer naming root-level entries. */
function glob(entries: readonly string[], root = ROOT): unknown {
  return {
    path: root,
    matches: entries.map((entry) => ({ path: `${root}/${entry}`, kind: 'file' })),
    truncated: false,
  }
}

/** Let every pending promise chain settle; the scripted link never uses timers. */
async function flush(turns = 50): Promise<void> {
  if (turns === 0) return
  await Promise.resolve()
  return flush(turns - 1)
}

/** One provider whose connections are resolved by node identity. */
function providerFor(options: {
  readonly enabled?: boolean
  readonly links?: ReadonlyMap<string, RemoteLink>
  readonly link?: RemoteLink
  readonly log?: Logger
}): LspConfigAdvice {
  const links = options.links
  return new LspConfigAdvice({
    enabled: options.enabled ?? true,
    link: (nodeId) => (links === undefined ? options.link : links.get(nodeId)),
    log: options.log ?? log,
  })
}

/** One `open` a workspace tool would offer. */
function openInput(
  agentId: string,
  options: { readonly nodeId?: string; readonly workspace?: string } = {},
): AdviceInput {
  return {
    agentId,
    tool: 'workspace',
    node: 'alpha',
    nodeId: options.nodeId ?? 'n1',
    workspace: options.workspace ?? 'proj',
    trigger: 'open',
    signal: new AbortController().signal,
  }
}

/** One `write` a mutation would offer, naming the file it changed. */
function writeInput(
  agentId: string,
  fileName: string,
  options: { readonly nodeId?: string; readonly workspace?: string } = {},
): AdviceInput {
  // Only the last segment of the node's result path picks the file type, so the
  // helper names the file directly and gives the path that segment came from.
  const root = options.workspace === 'other' ? OTHER_ROOT : ROOT
  return {
    agentId,
    tool: 'write',
    node: 'alpha',
    nodeId: options.nodeId ?? 'n1',
    workspace: options.workspace ?? 'proj',
    path: `${root}/${fileName}`,
    trigger: 'mutation',
    signal: new AbortController().signal,
  }
}

function isStringList(value: Json): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string')
}

function isExample(block: Json): block is { groups: string[]; servers: string[]; text: string } {
  return (
    block !== null &&
    typeof block === 'object' &&
    !Array.isArray(block) &&
    isStringList(block.groups) &&
    isStringList(block.servers) &&
    typeof block.text === 'string'
  )
}

/** Read the structured fields these tests inspect without changing the projected data. */
function fieldsOf(advisory: Advisory) {
  const fields = advisory.fields()
  if (fields === null || typeof fields !== 'object' || Array.isArray(fields)) {
    throw new Error('expected an advisory fields object')
  }
  const { example, missing, mode } = fields
  if (!Array.isArray(example) || !example.every(isExample) || !isStringList(missing)) {
    throw new Error('expected advisory examples and missing-server lists')
  }
  return { example, missing, mode }
}

async function expectQuiet(
  advice: LspConfigAdvice,
  link: ScriptedLink,
  input: AdviceInput,
  reply: unknown,
): Promise<void> {
  const pending = advice.collect(input)
  await flush()
  link.globs.at(-1)?.resolve(reply)
  expect(await pending).toEqual([])
}

/** Every fenced `json` block in one message, in order. */
function jsonBlocks(text: string): string[] {
  return [...text.matchAll(/```json\n([\s\S]*?)\n```/g)].map((match) => match[1] ?? '')
}

/**
 * The LSP advice provider's delivery rules, driven by a scripted link.
 *
 * These are the cases a socket-level test cannot time reliably: a probe still in
 * flight when its agent is disposed or its node identity replaced, compaction
 * clearing history under a probe, and a probe that fails. Delivery is scoped to
 * `agent × node identity × workspace × group` and survives a `close`/`re-open`
 * until the agent or the identity is forgotten or that agent's compaction ends; a
 * failed, empty or stale probe consumes nothing and leaves the group reachable.
 *
 * The message itself is asserted here too: the canonical result carries only the
 * structured half, so the wording a model reads is observable on the advisory
 * object alone.
 */
describe('LSP advice delivery', () => {
  it('delivers a group once, and never again without adoption', async () => {
    const link = new ScriptedLink()
    const advice = providerFor({ link })
    const first = advice.collect(openInput('agent-1'))
    await flush()
    link.globs[0]?.resolve(glob(['Cargo.toml']))
    const collected = await first
    expect(collected).toHaveLength(1)
    expect(collected[0]?.kind).toBe('lsp-config')
    expect(collected[0]?.order).toBe(10)
    expect(fieldsOf(collected[0]).missing).toEqual(['rust-analyzer'])

    const again = advice.collect(openInput('agent-1'))
    await flush()
    link.globs[1]?.resolve(glob(['Cargo.toml']))
    expect(await again).toEqual([])
  })

  it('shares the group key between open and mutation in either order', async () => {
    const link = new ScriptedLink()
    const advice = providerFor({ link })
    const opened = advice.collect(openInput('agent-1'))
    await flush()
    link.globs[0]?.resolve(glob(['Cargo.toml']))
    expect(await opened).toHaveLength(1)

    // open -> mutation: the Rust group was already given.
    const mutated = advice.collect(writeInput('agent-1', 'main.rs'))
    await flush()
    link.globs[1]?.resolve(glob(['Cargo.toml']))
    expect(await mutated).toEqual([])

    // mutation -> open, in a workspace of its own: the mutation advises, the open stays silent.
    const mutationFirst = providerFor({ link })
    const mutatedOther = mutationFirst.collect(
      writeInput('agent-2', 'main.rs', { workspace: 'other' }),
    )
    await flush()
    link.globs[2]?.resolve(glob(['Cargo.toml'], OTHER_ROOT))
    expect(await mutatedOther).toHaveLength(1)
    const openedOther = mutationFirst.collect(openInput('agent-2', { workspace: 'other' }))
    await flush()
    link.globs[3]?.resolve(glob(['Cargo.toml'], OTHER_ROOT))
    expect(await openedOther).toEqual([])
  })

  it('delivers each group once per workspace and once per agent', async () => {
    const link = new ScriptedLink()
    const advice = providerFor({ link })
    const project = advice.collect(openInput('agent-1'))
    const other = advice.collect(openInput('agent-1', { workspace: 'other' }))
    await flush()
    link.globs[0]?.resolve(glob(['Cargo.toml']))
    link.globs[1]?.resolve(glob(['Cargo.toml'], OTHER_ROOT))
    expect(await project).toHaveLength(1)
    expect(await other).toHaveLength(1)

    // A different agent on the same workspace and group is advised once more.
    const second = advice.collect(openInput('agent-2'))
    await flush()
    link.globs[2]?.resolve(glob(['Cargo.toml']))
    expect(await second).toHaveLength(1)

    // Repeating the same scopes delivers nothing.
    const repeats: Array<{ input: AdviceInput; root: string }> = [
      { input: openInput('agent-1'), root: ROOT },
      { input: openInput('agent-1', { workspace: 'other' }), root: OTHER_ROOT },
      { input: openInput('agent-2'), root: ROOT },
    ]
    for (const repeat of repeats) {
      // oxlint-disable-next-line no-await-in-loop -- resolve the last held glob for this scope before probing another
      await expectQuiet(advice, link, repeat.input, glob(['Cargo.toml'], repeat.root))
    }
  })

  it('delivers a group again after its agent context is compacted', async () => {
    const link = new ScriptedLink()
    const advice = providerFor({ link })
    const first = advice.collect(openInput('agent-1'))
    await flush()
    link.globs[0]?.resolve(glob(['Cargo.toml']))
    expect(await first).toHaveLength(1)

    advice.compacted('agent-1')
    const second = advice.collect(openInput('agent-1'))
    await flush()
    link.globs[1]?.resolve(glob(['Cargo.toml']))
    expect(await second).toHaveLength(1)
  })

  it('keeps an in-flight probe alive when compaction clears delivered history', async () => {
    const link = new ScriptedLink()
    const advice = providerFor({ link })
    const first = advice.collect(openInput('agent-1'))
    await flush()
    link.globs[0]?.resolve(glob(['Cargo.toml']))
    expect(await first).toHaveLength(1)

    const second = advice.collect(openInput('agent-1'))
    await flush()
    expect(link.globs).toHaveLength(2)
    advice.compacted('agent-1')
    link.globs[1]?.resolve(glob(['Cargo.toml']))
    expect(await second).toHaveLength(1)
  })

  it('clears delivered history only for the compacted agent', async () => {
    const link = new ScriptedLink()
    const advice = providerFor({ link })
    const first = advice.collect(openInput('agent-1'))
    await flush()
    link.globs[0]?.resolve(glob(['Cargo.toml']))
    expect(await first).toHaveLength(1)

    const other = advice.collect(openInput('agent-2'))
    await flush()
    link.globs[1]?.resolve(glob(['Cargo.toml']))
    expect(await other).toHaveLength(1)

    advice.compacted('agent-1')
    const renewed = advice.collect(openInput('agent-1'))
    await flush()
    link.globs[2]?.resolve(glob(['Cargo.toml']))
    expect(await renewed).toHaveLength(1)

    const stillSilent = advice.collect(openInput('agent-2'))
    await flush()
    link.globs[3]?.resolve(glob(['Cargo.toml']))
    expect(await stillSilent).toEqual([])
  })

  it('drops a pending advisory when its agent is disposed, and re-arms the id', async () => {
    const link = new ScriptedLink()
    const advice = providerFor({ link })
    const first = advice.collect(openInput('agent-1'))
    await flush()
    expect(link.globs).toHaveLength(1)

    advice.forgetAgent('agent-1')
    link.globs[0]?.resolve(glob(['Cargo.toml']))
    expect(await first).toEqual([])

    // The same id starts with a clean history and may be advised once.
    const renewed = advice.collect(openInput('agent-1'))
    await flush()
    link.globs[1]?.resolve(glob(['Cargo.toml']))
    expect(await renewed).toHaveLength(1)
  })

  it('resolves the connection by identity, and drops one a replaced node owned', async () => {
    const oldId = 'node\u0000old'
    const previous = new ScriptedLink()
    const replacement = new ScriptedLink()
    const links = new Map<string, RemoteLink>([[oldId, previous]])
    const advice = providerFor({ links })
    const first = advice.collect(openInput('agent-1', { nodeId: oldId }))
    await flush()
    expect(previous.globs).toHaveLength(1)

    advice.forgetNode(oldId)
    previous.globs[0]?.resolve(glob(['Cargo.toml']))
    expect(await first).toEqual([])

    // The alias is now served by the new machine: identity is the key, so the
    // replacement starts with no history and one chance to advise.
    links.set('n2', replacement)
    const fresh = advice.collect(openInput('agent-1', { nodeId: 'n2' }))
    await flush()
    expect(replacement.globs).toHaveLength(1)
    expect(previous.globs).toHaveLength(1)
    replacement.globs[0]?.resolve(glob(['Cargo.toml']))
    expect(await fresh).toHaveLength(1)
  })

  it('consumes nothing when the probe finds no group, and advises on the retry', async () => {
    const link = new ScriptedLink()
    const advice = providerFor({ link })
    const empty = advice.collect(openInput('agent-1'))
    await flush()
    link.globs[0]?.resolve(glob([]))
    expect(await empty).toEqual([])

    const retried = advice.collect(openInput('agent-1'))
    await flush()
    link.globs[1]?.resolve(glob(['Cargo.toml']))
    expect(await retried).toHaveLength(1)
  })

  it('selects the language of the file a mutation names', async () => {
    const link = new ScriptedLink()
    const advice = providerFor({ link })
    const go = advice.collect(writeInput('agent-1', 'main.go'))
    await flush()
    link.globs[0]?.resolve(glob(['Cargo.toml', 'go.mod']))
    const [goAdvice] = await go
    expect(goAdvice).toBeDefined()
    expect(fieldsOf(goAdvice).example.flatMap((block) => block.servers)).toEqual(['gopls'])

    const rust = advice.collect(writeInput('agent-2', 'lib.rs'))
    await flush()
    link.globs[1]?.resolve(glob(['Cargo.toml', 'go.mod']))
    const [rustAdvice] = await rust
    expect(rustAdvice).toBeDefined()
    expect(fieldsOf(rustAdvice).example.flatMap((block) => block.servers)).toEqual([
      'rust-analyzer',
    ])

    // A file no example handles is silent rather than a wrong suggestion.
    const notes = advice.collect(writeInput('agent-3', 'NOTES'))
    await flush()
    link.globs[2]?.resolve(glob(['Cargo.toml', 'go.mod']))
    expect(await notes).toEqual([])
  })

  it('offers an alternative group once in total, as one block per option', async () => {
    const link = new ScriptedLink()
    const advice = providerFor({ link })
    const first = advice.collect(openInput('agent-1'))
    await flush()
    link.globs[0]?.resolve(glob(['tsconfig.json']))
    const [advisory] = await first
    expect(advisory).toBeDefined()
    const fields = fieldsOf(advisory)
    expect(fields.example.map((block) => block.servers)).toEqual([
      ['typescript-language-server'],
      ['typescript-native'],
    ])
    expect(fields.example.every((block) => block.groups[0] === 'typescript')).toBe(true)
    expect(advisory.render()).toContain('choose exactly ONE')

    const mutated = advice.collect(writeInput('agent-1', 'main.tsx'))
    await flush()
    link.globs[1]?.resolve(glob(['tsconfig.json']))
    expect(await mutated).toEqual([])
  })

  it('marks every group one advisory contained', async () => {
    const link = new ScriptedLink()
    const advice = providerFor({ link })
    const first = advice.collect(openInput('agent-1'))
    await flush()
    link.globs[0]?.resolve(glob(['Cargo.toml', 'go.mod']))
    const [advisory] = await first
    expect(fieldsOf(advisory).missing.toSorted()).toEqual(['gopls', 'rust-analyzer'])
    expect(fieldsOf(advisory).example).toHaveLength(1)
    expect(fieldsOf(advisory).example[0]?.groups.toSorted()).toEqual(['gopls', 'rust-analyzer'])

    for (const fileName of ['main.rs', 'main.go']) {
      // oxlint-disable-next-line no-await-in-loop -- the held glob at the tail must belong to this mutation
      await expectQuiet(
        advice,
        link,
        writeInput('agent-1', fileName),
        glob(['Cargo.toml', 'go.mod']),
      )
    }
  })

  it('renders a complete document when the workspace has no configuration', async () => {
    const link = new ScriptedLink()
    const advice = providerFor({ link })
    const first = advice.collect(openInput('agent-1'))
    await flush()
    link.globs[0]?.resolve(glob(['Cargo.toml']))
    const [advisory] = await first
    const text = advisory.render()
    expect(text.startsWith(LSP_HINT_LABEL)).toBe(true)
    expect(text).toContain('has no `.lsp.json`')
    expect(text).toContain('Create `node=alpha workspace=proj path=.lsp.json`')
    expect(text).toContain('examples copied from the bundled OMP preset table')
    expect(text).toContain('never downloads or installs')
    expect(text).toContain('`reload` `{target: "ws:proj", component: "lsp", timeout_ms: 60000}`')
    expect(text).not.toContain('swiftlint')
    expect(fieldsOf(advisory).mode).toBe('create-file')
    // The structured half is the same block the message prints.
    expect(fieldsOf(advisory).example[0].text).toBe(jsonBlocks(text)[0])
    expect(JSON.parse(fieldsOf(advisory).example[0].text)).toMatchObject({
      servers: { 'rust-analyzer': { command: 'rust-analyzer' } },
    })
  })

  it('offers a servers object when the configuration exists without one', async () => {
    const link = new ScriptedLink({ config: '{}' })
    const advice = providerFor({ link })
    const first = advice.collect(openInput('agent-1'))
    await flush()
    link.globs[0]?.resolve(glob(['Cargo.toml']))
    const [advisory] = await first
    const text = advisory.render()
    expect(text).toContain('exists but has no `servers` object')
    expect(text).toContain('keeping every other top-level field unchanged')
    expect(text).not.toContain('Append only these entries')
    expect(fieldsOf(advisory).mode).toBe('add-servers')
    expect(JSON.parse(fieldsOf(advisory).example[0].text)).toMatchObject({
      servers: { 'rust-analyzer': { command: 'rust-analyzer' } },
    })
  })

  it('renders only the missing members when the file already has servers', async () => {
    const link = new ScriptedLink({
      config: '{"servers":{"custom":{"command":"custom-tool","fileTypes":[".foo"]}}}',
    })
    const advice = providerFor({ link })
    const first = advice.collect(openInput('agent-1'))
    await flush()
    link.globs[0]?.resolve(glob(['Cargo.toml']))
    const [advisory] = await first
    const text = advisory.render()
    expect(text).toContain('Append only these entries inside the existing `servers` object')
    expect(text).not.toContain('"servers": {')
    expect(fieldsOf(advisory).mode).toBe('append-entries')
    // Every block is an object member, so wrapping it in braces parses.
    for (const block of fieldsOf(advisory).example) {
      expect(() => JSON.parse(`{${block.text}}`)).not.toThrow()
    }
    expect(fieldsOf(advisory).example[0].text).toContain('"rust-analyzer": {')
  })

  it('abandons a configuration the node would reject, without consuming the group', async () => {
    const link = new ScriptedLink({ config: '{"servers":{"x":{"fileTypes":".rs"}}}' })
    const advice = providerFor({ link })
    const first = advice.collect(openInput('agent-1'))
    await flush()
    link.globs[0]?.resolve(glob(['Cargo.toml']))
    expect(await first).toEqual([])

    // Nothing was consumed by the unusable file: once the workspace has no
    // configuration to misunderstand, the same group is advised.
    link.config = undefined
    const retried = advice.collect(openInput('agent-1'))
    await flush()
    link.globs[1]?.resolve(glob(['Cargo.toml']))
    expect(await retried).toHaveLength(1)
  })

  it('answers an empty list for a disabled switch, an unknown identity and a failed probe', async () => {
    const disabled = providerFor({ enabled: false, link: new ScriptedLink() })
    expect(await disabled.collect(openInput('agent-1'))).toEqual([])

    const unknown = providerFor({ links: new Map() })
    expect(await unknown.collect(openInput('agent-1'))).toEqual([])

    const link = new ScriptedLink()
    const failing = providerFor({ link })
    const result = failing.collect(openInput('agent-1'))
    await flush()
    link.globs[0]?.resolve(Promise.reject(new Error('socket closed')))
    // A rejected answer is the node failing, not the tool: no advice, no throw.
    await expect(result).resolves.toEqual([])
  })
})
