import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { ResourceTemplate } from '@modelcontextprotocol/server'
import { CoreError } from 'arcanist'
import { recordingLogger } from 'sigil/testing'
import { afterEach, describe, expect, it } from 'vitest'
import { z } from 'zod'

import { createHostMcpPort } from '#dsh-grimoire/mcp/host'
import { createHostMcpRuntime } from '#dsh-grimoire/mcp/runtime'
import { createHostResultProvider } from '#dsh-grimoire/result/index'

import { factoryOf, linkedFactoryOf, linkServer } from './support.js'

import type { CallToolResult } from '@modelcontextprotocol/client'
import type { McpServer } from '@modelcontextprotocol/server'
import type { McpResult } from 'sigil'
import type { LogLine } from 'sigil/testing'

import type { HostMcpAdapter } from '#dsh-grimoire/mcp/host'
import type { HostMcpRuntime } from '#dsh-grimoire/mcp/runtime'
import type { McpTransportFactory } from '#dsh-grimoire/mcp/transport'
import type { HostResultProvider } from '#dsh-grimoire/result/index'

import type { RestartableServers, ServerTemplate, TestServer } from './support.js'

/** Everything one test started, torn down in reverse order. */
const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) await cleanup()
})

/** The agent these calls belong to; one id is enough to prove ownership. */
const AGENT = 'agent-alpha'

/** One record view of a JSON value, for the fields a test reads. */
function recordOf(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`expected an object, got ${JSON.stringify(value)}`)
  }
  return value as Record<string, unknown>
}

/** One text block of an answer. */
function contentOf(value: unknown): readonly Record<string, unknown>[] {
  const content = recordOf(value)['content']
  if (!Array.isArray(content)) throw new Error('an answer carries no content array')
  return content.map((block) => recordOf(block))
}

/** Register an echo tool that repeats the arguments it received. */
function registerEcho(server: McpServer): void {
  server.registerTool(
    'echo',
    { description: 'Echo the arguments', inputSchema: z.object({ message: z.string() }) },
    async (args) => ({
      content: [{ type: 'text', text: JSON.stringify(args) }],
    }),
  )
}

/** Register one tool that answers a fixed result object. */
function registerResult(server: McpServer, tool: string, answer: CallToolResult): void {
  server.registerTool(tool, { description: `Answer ${tool}` }, async () => answer)
}

/** Register a tool that never answers, so a budget is observable. */
function registerHang(server: McpServer): void {
  server.registerTool('hang', { description: 'Never answers' }, async () => {
    return Promise.withResolvers<never>().promise
  })
}

/** One started host plane: the port under test and what it is built from. */
interface Hosted {
  readonly port: HostMcpAdapter
  readonly runtime: HostMcpRuntime
  readonly results: HostResultProvider | undefined
  /** The agent-visible read side, present only when `results` is mounted. */
  readonly read: (
    id: string,
    selector?: readonly string[],
  ) => Promise<{ readonly text: string; readonly facts: unknown }>
}

/**
 * Start a real runtime over linked in-memory servers and the real host provider.
 *
 * Only the transport seam is replaced, so the catalog walk, `tools/call`,
 * cancellation and the result store all run their production implementations.
 *
 * @param servers - linked servers this host may address.
 * @param options - `results: false` starts the adapter with no provider at all.
 * @returns the port plus the runtime and provider it drives.
 */
async function host(
  servers: readonly TestServer[],
  options: { readonly results?: false; readonly mcp?: unknown } = {},
): Promise<Hosted> {
  const runtime = await createHostMcpRuntime(
    options.mcp ??
      Object.fromEntries(servers.map((server) => [server.name, { command: server.name }])),
    { transport: factoryOf(servers), environment: {} },
  )
  // Teardown runs in reverse, so the runtime is pushed last: its clients close
  // while their servers are still listening, and the store is released before
  // the directory it lives in goes away.
  for (const server of servers) {
    cleanups.push(async () => {
      await server.server.close().catch(() => undefined)
    })
  }
  const lines: LogLine[] = []
  let results: HostResultProvider | undefined
  if (options.results !== false) {
    const root = await mkdtemp(join(tmpdir(), 'grimoire-host-results-'))
    results = createHostResultProvider({ path: root, log: recordingLogger(lines) })
    cleanups.push(async () => {
      results?.close()
      await rm(root, { recursive: true, force: true })
    })
  }
  cleanups.push(async () => {
    await runtime.close().catch(() => undefined)
  })
  const port = createHostMcpPort({
    runtime,
    ...(results === undefined ? {} : { results }),
  })
  return {
    port,
    runtime,
    results,
    read: async (id: string, selector?: readonly string[]) => {
      if (results === undefined) throw new Error('this host mounted no result provider')
      return results.read(AGENT, id, selector === undefined ? {} : { selector })
    },
  }
}

/** One tool name row, as `mcp_ls` projects the catalog. */
function namesOf(row: { readonly tools: readonly { readonly name: string }[] }): string[] {
  return row.tools.map((tool) => tool.name)
}

describe('createHostMcpPort catalog', () => {
  it('walks every configured server freshly and pages one server’s tools', async () => {
    const alpha = await linkServer('alpha', (server) => {
      registerEcho(server)
      registerResult(server, 'second', { content: [{ type: 'text', text: 'two' }] })
      registerResult(server, 'third', { content: [{ type: 'text', text: 'three' }] })
    })
    const beta = await linkServer('beta', (server) => registerEcho(server))
    const { port } = await host([alpha, beta])

    const rows = await port.list()
    expect(rows.map((row) => row.server)).toEqual(['alpha', 'beta'])
    expect(namesOf(rows[0])).toEqual(['echo', 'second', 'third'])
    expect(namesOf(rows[1])).toEqual(['echo'])
    expect(rows[0]).toMatchObject({ total: 3, truncated: false })
    expect(rows[0].next_selector).toBeUndefined()

    // An explicit range through the final item is complete; continuation belongs
    // to an implicit or budget-clipped window, not to an explicit selection.
    const page = await port.list('alpha', ['2-3'])
    expect(namesOf(page[0])).toEqual(['second', 'third'])
    expect(page[0]).toMatchObject({ server: 'alpha', total: 3, truncated: false })
    expect(page[0].next_selector).toBeUndefined()

    // The walk is the server's current answer, never a held catalog: a tool
    // registered after the first listing appears in the next one.
    registerResult(alpha.server, 'fourth', { content: [{ type: 'text', text: 'four' }] })
    const fresh = await port.list('alpha')
    expect(namesOf(fresh[0])).toEqual(['echo', 'second', 'third', 'fourth'])
  })

  it('clips the implicit window and hands back a continuation for the rest', async () => {
    const wide = await linkServer('wide', (server) => {
      for (let index = 0; index < 40; index += 1) {
        const name = `tool-${String(index).padStart(2, '0')}`
        registerResult(server, name, { content: [{ type: 'text', text: 'ok' }] })
      }
    })
    const { port } = await host([wide])

    // The default window is the capability's item count; what it left unread is
    // the continuation, and following it serves the rest.
    const page = await port.list('wide')
    expect(page[0].tools).toHaveLength(32)
    expect(page[0]).toMatchObject({ total: 40, truncated: true })
    const next = page[0].next_selector
    expect(next).toBeDefined()
    const rest = await port.list('wide', next)
    expect(namesOf(rest[0])).toHaveLength(8)
    expect(namesOf(rest[0])[0]).toBe('tool-32')
    expect(namesOf(rest[0]).at(-1)).toBe('tool-39')
  })

  it('retains one server’s start failure and reports it from the catalog', async () => {
    const alpha = await linkServer('alpha', registerEcho)
    const { port } = await host([alpha], {
      mcp: { broken: { command: 'nope' }, alpha: { command: 'alpha' } },
    })
    const rows = await port.list('alpha')
    expect(namesOf(rows[0])).toEqual(['echo'])
    await expect(port.list('broken')).rejects.toMatchObject({
      code: 'mcp_unavailable',
      data: { reason: 'mcp_start_failed', server: 'broken' },
    })
  })
})

describe('createHostMcpPort calls', () => {
  it('returns the upstream answer untouched when it fits, with its block facts', async () => {
    const alpha = await linkServer('alpha', (server) => {
      registerResult(server, 'mixed', {
        content: [
          { type: 'text', text: 'first' },
          { type: 'image', data: Buffer.from('abcd').toString('base64'), mimeType: 'image/png' },
          {
            type: 'resource',
            resource: { uri: 'file:///x', mimeType: 'text/plain', text: 'embedded body' },
          },
          { type: 'text', text: 'second\n' },
        ],
        structuredContent: { ok: true },
      })
    })
    const { port } = await host([alpha])

    const answer: McpResult = await port.call('alpha', 'mixed', {}, { timeout: 5000, agent: AGENT })
    expect(answer.id).toBeUndefined()
    // Inline: the upstream object itself is the value, not a summary.
    expect(contentOf(answer.value)).toHaveLength(4)
    expect(recordOf(answer.value)['structuredContent']).toEqual({ ok: true })
    expect(answer.facts.parts).toEqual([
      { index: 0, kind: 'text', bytes: 5, stored: false },
      { index: 1, kind: 'image', mime: 'image/png', bytes: 4, stored: false },
      { index: 2, kind: 'resource', mime: 'text/plain', bytes: 13, stored: false },
      { index: 3, kind: 'text', bytes: 7, stored: false },
      { index: 4, kind: 'structured', mime: 'application/json', bytes: 11, stored: false },
    ])
    // Only text joined the body: "first", "second" and the structured JSON.
    // Facts count folded content bytes; line terminators are separators. The
    // image and the embedded resource are named and never written.
    expect(answer.facts.bytes_seen).toBe(5 + 6 + 11)
    expect(answer.facts.total_lines).toBe(3)
    expect(answer.facts.source_complete).toBe(true)
  })

  it('stores an answer over the inline budget and reads it back by id', async () => {
    const body = 'x'.repeat(60 * 1024)
    const alpha = await linkServer('alpha', (server) => {
      registerResult(server, 'big', { content: [{ type: 'text', text: body }] })
    })
    const { port, read } = await host([alpha])

    const answer = await port.call('alpha', 'big', {}, { timeout: 5000, agent: AGENT })
    const id = answer.id
    expect(typeof id).toBe('string')
    const summary = recordOf(answer.value)
    // The value is the summary: a kept tail, the payload size the upstream sent,
    // and the whole answer is still readable through the id.
    expect(summary['bytes']).toBe(60 * 1024)
    expect(summary['complete']).toBe(true)
    expect(String(summary['result']).endsWith('x')).toBe(true)
    expect(answer.facts).toMatchObject({
      bytes_seen: 60 * 1024,
      total_lines: 1,
      source_complete: true,
      parts: [{ index: 0, kind: 'text', bytes: 60 * 1024, stored: true }],
    })

    const page = await read(id!, ['raw'])
    // Raw suppresses line numbers, not folding; joining the continuation marks
    // reconstructs the one unterminated 60 KiB source line.
    expect(page.text.replaceAll('\n↳', '')).toContain('x'.repeat(1024))
    expect(recordOf(page.facts)['source_complete']).toBe(true)
  })

  it('enforces the required timeout and forwards the caller’s cancellation', async () => {
    const alpha = await linkServer('alpha', registerHang)
    const { port } = await host([alpha])

    await expect(
      port.call('alpha', 'hang', {}, { timeout: 50, agent: AGENT }),
    ).rejects.toMatchObject({
      code: 'timeout',
      data: { reason: 'deadline', deadline_ms: 50, server: 'alpha', tool: 'hang' },
    })

    const cancelled = new AbortController()
    cancelled.abort()
    await expect(
      port.call('alpha', 'hang', {}, { timeout: 5000, signal: cancelled.signal, agent: AGENT }),
    ).rejects.toMatchObject({ code: 'cancelled', data: { reason: 'cancelled' } })
  })

  it('files a stored answer under the calling Agent and nobody else', async () => {
    const alpha = await linkServer('alpha', (server) => {
      registerResult(server, 'big', { content: [{ type: 'text', text: 'y'.repeat(60 * 1024) }] })
    })
    const { port, results } = await host([alpha])

    const answer = await port.call('alpha', 'big', {}, { timeout: 5000, agent: AGENT })
    const id = answer.id!
    expect(typeof id).toBe('string')
    await expect(results!.read('agent-beta', id, {})).rejects.toMatchObject({
      code: 'gone',
      data: { reason: 'result_unavailable' },
    })
  })

  it('refuses a call with no result provider instead of running it', async () => {
    let ran = 0
    const alpha = await linkServer('alpha', (server) => {
      server.registerTool('counted', { description: 'Counts its runs' }, async () => {
        ran += 1
        return { content: [{ type: 'text', text: 'ran' }] }
      })
    })
    const { port } = await host([alpha], { results: false })

    await expect(
      port.call('alpha', 'counted', {}, { timeout: 5000, agent: AGENT }),
    ).rejects.toMatchObject({ code: 'gone', data: { reason: 'result_unavailable' } })
    expect(ran).toBe(0)
  })

  it('refuses every verb once the runtime is closed', async () => {
    const alpha = await linkServer('alpha', registerEcho)
    const { port, runtime } = await host([alpha])
    await runtime.close()

    await expect(port.list('alpha')).rejects.toMatchObject({
      code: 'mcp_unavailable',
      data: { reason: 'mcp_stopped' },
    })
    await expect(
      port.call('alpha', 'echo', {}, { timeout: 5000, agent: AGENT }),
    ).rejects.toMatchObject({
      code: 'mcp_unavailable',
      data: { reason: 'mcp_stopped' },
    })
  })
})

/** One started restartable plane: the port under test and what it built. */
interface Restartable {
  readonly port: HostMcpAdapter
  readonly runtime: HostMcpRuntime
  readonly linked: RestartableServers
}

/**
 * Start a runtime whose every server attempt links a brand-new in-memory server.
 *
 * The runtime and adapter are the production implementations; only the
 * transport seam changes, so a restart closes a real client and performs a real
 * `initialize` against a real server.
 *
 * @param templates - what each configured server registers on every attempt.
 * @param options - an optional per-attempt start gate.
 * @returns the port, its runtime and the servers the factory built.
 */
async function restartableHost(
  templates: readonly ServerTemplate[],
  options: { readonly gate?: (name: string, attempt: number) => Promise<void> | undefined } = {},
): Promise<Restartable> {
  const linked = linkedFactoryOf(templates, options)
  const runtime = await createHostMcpRuntime(
    Object.fromEntries(templates.map((template) => [template.name, { command: template.name }])),
    { transport: linked.factory, environment: {} },
  )
  // Teardown runs in reverse: the runtime closes its clients first, while every
  // server it built is still listening.
  cleanups.push(async () => {
    for (const server of linked.servers()) {
      await server.server.close().catch(() => undefined)
    }
  })
  cleanups.push(async () => {
    await runtime.close().catch(() => undefined)
  })
  return { port: createHostMcpPort({ runtime }), runtime, linked }
}

/** Register a text resource whose body is fixed. */
function registerText(server: McpServer, name: string, uri: string, text: string): void {
  server.registerResource(name, uri, { mimeType: 'text/plain' }, () => ({
    contents: [{ uri, mimeType: 'text/plain', text }],
  }))
}

describe('createHostMcpPort resources', () => {
  it('pages the complete resource inventory and lists templates only in the first batch', async () => {
    const alpha = await linkServer('alpha', (server) => {
      for (let index = 0; index < 40; index += 1) {
        const name = `note-${String(index).padStart(2, '0')}`
        registerText(server, name, `note:///${String(index).padStart(2, '0')}`, `note ${index}`)
      }
      server.registerResource(
        'templated',
        new ResourceTemplate('file:///{path}', { list: undefined }),
        { mimeType: 'text/plain' },
        (uri) => ({ contents: [{ uri: uri.href, text: 'templated' }] }),
      )
    })
    const { port } = await host([alpha])

    // The default window is the capability's item count; what it left is a real
    // continuation over resources the runtime enumerated itself.
    const page = await port.resources('alpha')
    expect(page[0]).toMatchObject({ server: 'alpha', total: 40, truncated: true })
    expect(page[0].resources).toHaveLength(32)
    expect(page[0]).not.toHaveProperty('error')
    const next = page[0].next_selector
    expect(next).toBeDefined()
    expect(page[0].templates.map((template) => recordOf(template)['uriTemplate'])).toEqual([
      'file:///{path}',
    ])

    const rest = await port.resources('alpha', next)
    expect(rest[0].resources).toHaveLength(8)
    expect(recordOf(rest[0].resources[0])['uri']).toBe('note:///32')
    // Templates appear once, with the batch that holds item 1.
    expect(rest[0].templates).toEqual([])
    expect(rest[0]).toMatchObject({ total: 40, truncated: false })
    expect(rest[0].next_selector).toBeUndefined()

    // An explicit range through the final item is complete, never truncated.
    const explicit = await port.resources('alpha', ['40'])
    expect(explicit[0].resources).toHaveLength(1)
    expect(explicit[0].templates).toEqual([])
    expect(explicit[0].next_selector).toBeUndefined()
  })

  it('pages a resource’s text through the shared line core and never stores it', async () => {
    const lines = Array.from({ length: 400 }, (_value, index) => `line ${index + 1}`)
    const alpha = await linkServer('alpha', (server) => {
      registerText(server, 'big', 'doc:///big', lines.join('\n'))
    })
    const { port } = await host([alpha])

    const first = await port.resource('alpha', 'doc:///big')
    // A resource is static: no id, so no continuation could ever be a `result`.
    expect(first.id).toBeUndefined()
    const page = recordOf(first.value)
    expect(page).toMatchObject({
      server: 'alpha',
      first_line: 1,
      last_line: 300,
      total_lines: 400,
      truncated: true,
    })
    const next = page['next_selector']
    expect(next).toEqual(['301-400'])
    const contents = page['contents']
    if (!Array.isArray(contents)) throw new Error('a resource answer carries no contents')
    const body = recordOf(contents[0])
    expect(String(body['text']).startsWith('1:line 1\n')).toBe(true)
    expect(String(body['text']).endsWith('300:line 300')).toBe(true)
    expect(first.facts).toMatchObject({ total_lines: 400, source_complete: false })

    const rest = await port.resource('alpha', 'doc:///big', next as string[])
    const restPage = recordOf(rest.value)
    expect(restPage).toMatchObject({
      first_line: 301,
      last_line: 400,
      total_lines: 400,
      truncated: false,
    })
    expect(restPage['next_selector']).toBeUndefined()
    const restContents = restPage['contents']
    if (!Array.isArray(restContents)) throw new Error('a resource answer carries no contents')
    expect(String(recordOf(restContents[0])['text'])).toBe(
      Array.from({ length: 100 }, (_value, index) => `${index + 301}:line ${index + 301}`).join(
        '\n',
      ),
    )
  })

  it('folds every text part into one page and names a binary part without its bytes', async () => {
    const blob = Buffer.from('abcd').toString('base64')
    const alpha = await linkServer('alpha', (server) => {
      server.registerResource('multi', 'doc:///multi', { mimeType: 'text/plain' }, () => ({
        contents: [
          { uri: 'doc:///multi', mimeType: 'text/plain', text: 'alpha' },
          { uri: 'doc:///multi', mimeType: 'text/plain', text: 'beta' },
          { uri: 'doc:///blob', mimeType: 'image/png', blob },
        ],
      }))
    })
    const { port } = await host([alpha])

    const answer = await port.resource('alpha', 'doc:///multi', ['raw'])
    expect(answer.id).toBeUndefined()
    const page = recordOf(answer.value)
    expect(page).toMatchObject({ first_line: 1, last_line: 2, total_lines: 2, truncated: false })
    const contents = page['contents']
    if (!Array.isArray(contents)) throw new Error('a resource answer carries no contents')
    // One document, one separator only where the previous part left a line open;
    // every later text part keeps its identity with an empty body.
    expect(recordOf(contents[0])).toMatchObject({ uri: 'doc:///multi', text: 'alpha\nbeta' })
    expect(recordOf(contents[1])['text']).toBe('')
    // The projection, never the payload.
    expect(recordOf(contents[2])['text']).toBe('[Binary content: image/png, 8 base64 chars]')
    expect(answer.facts.parts).toEqual([
      { index: 0, kind: 'text', mime: 'text/plain', bytes: 5, stored: false },
      { index: 1, kind: 'text', mime: 'text/plain', bytes: 4, stored: false },
      { index: 2, kind: 'resource', mime: 'image/png', bytes: 4, stored: false },
    ])
  })

  it('refuses an item selector on a resource with no text', async () => {
    const alpha = await linkServer('alpha', (server) => {
      server.registerResource('binary', 'bin:///one', { mimeType: 'image/png' }, () => ({
        contents: [{ uri: 'bin:///one', mimeType: 'image/png', blob: 'AAAA' }],
      }))
    })
    const { port } = await host([alpha])

    await expect(port.resource('alpha', 'bin:///one', ['1-2'])).rejects.toMatchObject({
      code: 'bad_frame',
      data: {
        reason: 'selector_unsupported',
        field: 'selector',
        action: 'mcp.resource.text',
        accepted: [],
      },
    })
    // Without a selector the same answer is a complete, empty page.
    const answer = await port.resource('alpha', 'bin:///one')
    expect(answer.id).toBeUndefined()
    expect(answer.facts).toMatchObject({ total_lines: 0, source_complete: true })
  })

  it('answers mcp_resource_failed for a URI the server refuses', async () => {
    const alpha = await linkServer('alpha', (server) => {
      registerText(server, 'doc', 'doc:///one', 'one')
    })
    const { port } = await host([alpha])

    await expect(port.resource('alpha', 'doc:///missing')).rejects.toMatchObject({
      code: 'upstream_error',
      data: { reason: 'mcp_resource_failed', server: 'alpha' },
    })
  })

  it('answers mcp_unsupported for a server that never declared resources', async () => {
    const alpha = await linkServer('alpha', registerEcho)
    const { port } = await host([alpha])

    await expect(port.resources('alpha')).rejects.toMatchObject({
      code: 'mcp_unsupported',
      data: { reason: 'mcp_unsupported', server: 'alpha', capability: 'resources' },
    })
    await expect(port.resource('alpha', 'doc:///none')).rejects.toMatchObject({
      code: 'mcp_unsupported',
      data: { reason: 'mcp_unsupported', capability: 'resources' },
    })
  })
})

describe('createHostMcpPort describe', () => {
  it('returns the exact catalog entry and its shared schema-ts document', async () => {
    const alpha = await linkServer('alpha', (server) => {
      server.registerTool(
        'echo',
        { description: 'Echo the arguments', inputSchema: z.object({ message: z.string() }) },
        async (args) => ({ content: [{ type: 'text', text: JSON.stringify(args) }] }),
      )
    })
    const { port } = await host([alpha])

    const described = await port.describe('alpha', 'echo')
    expect(described.server).toBe('alpha')
    // The raw entry is the server's own object, untouched.
    const raw = recordOf(described.tool)
    expect(raw['name']).toBe('echo')
    expect(raw['description']).toBe('Echo the arguments')
    // The schema half is the renderer's input; sdk is produced by the same Rust
    // core that answers native node describe, not by a second TypeScript renderer.
    expect(described.schema).toEqual({
      server: 'alpha',
      name: 'echo',
      description: 'Echo the arguments',
      input_schema: raw['inputSchema'],
    })
    expect(described.sdk.startsWith('## echo\n\nEcho the arguments\n\n')).toBe(true)
    expect(described.sdk).toContain('type Alpha_EchoArgs')
    expect(described.sdk).toContain('mcp_tool_call({\n  server: "alpha",')
    expect(described.sdk).toContain('timeout: 30000,')
    expect(described.sdk).toContain('```json\n')
  })

  it('answers mcp_unknown_tool with the names the server does list', async () => {
    const alpha = await linkServer('alpha', (server) => {
      registerEcho(server)
      registerResult(server, 'second', { content: [{ type: 'text', text: 'two' }] })
    })
    const { port } = await host([alpha])

    await expect(port.describe('alpha', 'missing')).rejects.toMatchObject({
      code: 'path_invalid',
      data: {
        reason: 'mcp_unknown_tool',
        server: 'alpha',
        tool: 'missing',
        known: ['echo', 'second'],
      },
    })
    await expect(port.describe('alpha', '')).rejects.toMatchObject({
      code: 'bad_frame',
      data: { reason: 'invalid_arguments', field: 'tool' },
    })
  })
})

describe('createHostMcpPort reload', () => {
  it('restarts a running server and reports the per-server result', async () => {
    const { port, linked } = await restartableHost([
      { name: 'alpha', register: registerEcho },
      { name: 'beta', register: registerEcho },
    ])

    const rows = await port.reload(undefined, { timeout: 5000 })
    expect(rows).toEqual([
      { server: 'alpha', action: 'restarted', status: 'running' },
      { server: 'beta', action: 'restarted', status: 'running' },
    ])
    // Each server was started once at boot and once by the reload; the order
    // between two concurrent restarts is not part of the contract.
    expect(linked.started().toSorted()).toEqual(['alpha', 'alpha', 'beta', 'beta'])
    // The restart is the observable state `mcp_ls` reports afterwards.
    expect((await port.list('alpha'))[0].tools.map((tool) => tool.name)).toEqual(['echo'])
  })

  it('starts a server that failed its first start', async () => {
    const linked = linkedFactoryOf([{ name: 'alpha', register: registerEcho }])
    let attempts = 0
    const transport: McpTransportFactory = (launch) => {
      attempts += 1
      if (attempts === 1) throw new Error('the first start fails')
      return linked.factory(launch)
    }
    const runtime = await createHostMcpRuntime(
      { alpha: { command: 'alpha' } },
      { transport, environment: {} },
    )
    cleanups.push(async () => {
      for (const server of linked.servers()) await server.server.close().catch(() => undefined)
    })
    cleanups.push(async () => {
      await runtime.close().catch(() => undefined)
    })
    const port = createHostMcpPort({ runtime })

    expect(runtime.listServers()).toEqual([
      {
        name: 'alpha',
        status: 'failed',
        error: expect.objectContaining({ code: 'mcp_unavailable' }),
      },
    ])
    const rows = await port.reload('alpha', { timeout: 5000 })
    expect(rows).toEqual([{ server: 'alpha', action: 'started', status: 'running' }])
    expect(attempts).toBe(2)
  })

  it('shares one restart between an all-server reload and a named reload', async () => {
    const gate = Promise.withResolvers<void>()
    const { port, linked } = await restartableHost([{ name: 'alpha', register: registerEcho }], {
      gate: (_name, attempt) => (attempt === 2 ? gate.promise : undefined),
    })
    // A failed assertion must not leave a held handshake to stall teardown.
    cleanups.push(async () => gate.resolve())

    // Both callers are accepted while the held handshake keeps the restart in
    // flight, so the second must join the first rather than restart again.
    const all = port.reload(undefined, { timeout: 5000 })
    const named = port.reload('alpha', { timeout: 5000 })
    gate.resolve()
    const [allRows, namedRows] = await Promise.all([all, named])
    expect(allRows).toEqual([{ server: 'alpha', action: 'restarted', status: 'running' }])
    expect(namedRows).toEqual(allRows)
    expect(linked.started()).toEqual(['alpha', 'alpha'])
  })

  it('times out the caller’s wait without cancelling or duplicating the restart', async () => {
    const gate = Promise.withResolvers<void>()
    const { port, runtime, linked } = await restartableHost(
      [{ name: 'alpha', register: registerEcho }],
      { gate: (_name, attempt) => (attempt === 2 ? gate.promise : undefined) },
    )
    // A failed assertion must not leave a held handshake to stall teardown.
    cleanups.push(async () => gate.resolve())

    await expect(port.reload('alpha', { timeout: 25 })).rejects.toMatchObject({
      code: 'timeout',
      data: {
        reason: 'mcp_reload_in_progress',
        server: 'alpha',
        timeout: 25,
        target: 'global',
      },
    })
    // An unselected reload answers the same shape with no `server`: one flat
    // target, one budget, one reason, on either plane.
    const unnamed = await port.reload(undefined, { timeout: 5 }).catch((error: unknown) => error)
    if (!(unnamed instanceof CoreError)) throw new Error('an unnamed reload must time out')
    expect(unnamed.code).toBe('timeout')
    // One shape per plane: the reason, the flat target and the budget, and no
    // `server` at all when the reload named none.
    expect(unnamed.data).toEqual({
      reason: 'mcp_reload_in_progress',
      target: 'global',
      timeout: 5,
    })

    // The accepted restart is still running: nothing was cancelled, and a later
    // caller joins the same work instead of starting a second one.
    const joined = port.reload('alpha', { timeout: 5000 })
    gate.resolve()
    expect(await joined).toEqual([{ server: 'alpha', action: 'restarted', status: 'running' }])
    expect(linked.started()).toEqual(['alpha', 'alpha'])
    expect(runtime.listServers()).toEqual([{ name: 'alpha', status: 'running' }])
  })

  it('refuses an unknown server, a bad budget and a closed runtime without starting anything', async () => {
    const { port, runtime, linked } = await restartableHost([
      { name: 'alpha', register: registerEcho },
    ])

    await expect(port.reload('nobody', { timeout: 5000 })).rejects.toMatchObject({
      code: 'bad_frame',
      data: { reason: 'invalid_params', field: 'servers', unknown: ['nobody'], known: ['alpha'] },
    })
    for (const timeout of [0, -1, 1.5, Number.NaN]) {
      await expect(port.reload(undefined, { timeout })).rejects.toMatchObject({
        code: 'bad_frame',
        data: { reason: 'invalid_arguments', field: 'timeout' },
      })
    }
    expect(linked.started()).toEqual(['alpha'])

    await runtime.close()
    await expect(port.reload(undefined, { timeout: 5000 })).rejects.toMatchObject({
      code: 'mcp_unavailable',
      data: { reason: 'mcp_stopped' },
    })
    // A closed runtime is not resurrected, and an all-server reload names no
    // single server in its refusal.
    expect(linked.started()).toEqual(['alpha'])
  })
})
