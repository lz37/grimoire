import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { hasPlainPrototype } from '@deepseek-ai/dsh-util-values'
import { ResourceTemplate } from '@modelcontextprotocol/server'
import { CoreError } from 'arcanist'
import { recordingLogger } from 'sigil/testing'
import { afterEach, describe, expect, it } from 'vitest'
import { z } from 'zod'

import { createHostMcpPort } from '#dsh-grimoire/mcp/host'
import { createHostMcpRuntime } from '#dsh-grimoire/mcp/runtime'
import { createHostResultProvider } from '#dsh-grimoire/result/index'

import { ENDPOINT, factoryOf, linkedFactoryOf, linkServer } from './support.js'

import type { CallToolResult } from '@modelcontextprotocol/client'
import type { McpServer } from '@modelcontextprotocol/server'
import type { McpResult } from 'sigil'
import type { LogLine } from 'sigil/testing'

import type { HostMcpAdapter } from '#dsh-grimoire/mcp/host'
import type { HostMcpRuntime } from '#dsh-grimoire/mcp/runtime'
import type { McpTransportFactory } from '#dsh-grimoire/mcp/transport'
import type { ResultLimitOverrides } from '#dsh-grimoire/result/core'
import type { HostResultProvider } from '#dsh-grimoire/result/index'

import type { RestartableServers, ServerTemplate, TestServer } from './support.js'

/** Everything one test started, torn down in reverse order. */
const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) {
    // oxlint-disable-next-line no-await-in-loop -- close the client before its server and result store
    await cleanup()
  }
})

/** The agent these calls belong to; one id is enough to prove ownership. */
const AGENT = 'agent-alpha'

/** One record view of a JSON value, for the fields a test reads. */
function recordOf(value: unknown): Record<string, unknown> {
  if (!hasPlainPrototype(value) || Array.isArray(value)) {
    throw new Error(`expected an object, got ${JSON.stringify(value)}`)
  }
  return value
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
  options: {
    readonly results?: false
    readonly mcp?: unknown
    readonly limits?: ResultLimitOverrides
    readonly nowMs?: () => number
    readonly inlineBytes?: number
  } = {},
): Promise<Hosted> {
  const runtime = await createHostMcpRuntime(
    options.mcp ?? Object.fromEntries(servers.map((server) => [server.name, ENDPOINT])),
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
    results = createHostResultProvider({
      path: root,
      log: recordingLogger(lines),
      ...(options.limits === undefined ? {} : { limits: options.limits }),
      ...(options.nowMs === undefined ? {} : { nowMs: options.nowMs }),
    })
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
    ...(options.inlineBytes === undefined ? {} : { inlineBytes: options.inlineBytes }),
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
  it('omits unrepresentable required keys without losing neighboring tools', async () => {
    const linked = await linkServer('alpha', (server) => {
      server.registerTool('odd', { inputSchema: z.object({ '': z.string() }) }, async () => ({
        content: [],
      }))
      registerEcho(server)
    })
    const { port } = await host([linked])
    const { servers } = await port.list('alpha')
    const tools = new Map(servers[0].tools.map((tool) => [tool.name, tool.required]))
    expect(tools).toEqual(
      new Map<string, readonly string[] | undefined>([
        ['odd', undefined],
        ['echo', ['message']],
      ]),
    )
  })
  it('walks every configured server freshly and pages one catalog document', async () => {
    const alpha = await linkServer('alpha', (server) => {
      registerEcho(server)
      registerResult(server, 'second', { content: [{ type: 'text', text: 'two' }] })
      registerResult(server, 'third', { content: [{ type: 'text', text: 'three' }] })
    })
    const beta = await linkServer('beta', (server) => registerEcho(server))
    const { port } = await host([alpha, beta])

    const result = await port.list()
    expect(result.servers.map((row) => row.server)).toEqual(['alpha', 'beta'])
    expect(namesOf(result.servers[0])).toEqual(['echo', 'second', 'third'])
    expect(result.servers[0].tools[0].required).toEqual(['message'])
    expect(result.page.text).toContain('required: message; Echo the arguments')
    expect(result.servers[0].tools[1].required).toBeUndefined()
    expect(namesOf(result.servers[1])).toEqual(['echo'])
    expect(result.servers[0]).toMatchObject({ total: 3 })
    expect(result.servers[1]).toMatchObject({ total: 1 })
    // One document across every selected server: a header, then one row each.
    expect(result.page).toMatchObject({ first_line: 1, last_line: 6, total_lines: 6 })
    expect(result.page.truncated).toBe(false)
    expect(result.page.next_selector).toBeUndefined()
    expect(result.page.text).toContain('| Server | Tool | Description |')
    expect(result.page.text).toContain('| --- | --- | --- |')

    // An explicit window addresses the rendered document's own lines, and what
    // it leaves unread is the shared driver's continuation.
    const page = await port.list('alpha', ['3-4'])
    expect(namesOf(page.servers[0])).toEqual(['echo', 'second'])
    expect(page.servers[0]).toMatchObject({ server: 'alpha', total: 3 })
    expect(page.page).toMatchObject({
      first_line: 3,
      last_line: 4,
      total_lines: 5,
      truncated: true,
    })
    expect(page.page.next_selector).toEqual(['5-5'])

    // The walk is the server's current answer, never a held catalog: a tool
    // registered after the first listing appears in the next one, at the
    // position the shared layout orders it to.
    registerResult(alpha.server, 'fourth', { content: [{ type: 'text', text: 'four' }] })
    const fresh = await port.list('alpha')
    expect(namesOf(fresh.servers[0])).toEqual(['echo', 'fourth', 'second', 'third'])
  })

  it('clips the implicit window and hands back a continuation for the rest', async () => {
    const wide = await linkServer('wide', (server) => {
      for (let index = 0; index < 2050; index += 1) {
        const name = `tool-${String(index).padStart(4, '0')}`
        registerResult(server, name, { content: [{ type: 'text', text: 'ok' }] })
      }
    })
    const { port } = await host([wide])

    // The default window is the capability's line count over the whole
    // document; what it left unread is the shared driver's continuation.
    const page = await port.list('wide')
    expect(page.page).toMatchObject({
      first_line: 1,
      last_line: 2000,
      total_lines: 2052,
      truncated: true,
    })
    expect(namesOf(page.servers[0])).toHaveLength(1998)
    expect(page.servers[0].total).toBe(2050)
    const next = page.page.next_selector
    expect(next).toEqual(['folded:2001-2052'])

    const rest = await port.list('wide', next)
    expect(namesOf(rest.servers[0])).toHaveLength(52)
    expect(namesOf(rest.servers[0])[0]).toBe('tool-1998')
    expect(namesOf(rest.servers[0]).at(-1)).toBe('tool-2049')
    expect(rest.page.truncated).toBe(false)
    expect(rest.page.next_selector).toBeUndefined()
  })

  it('does not publish a pending tool or include unrelated changes in a targeted lookup', async () => {
    const { port, runtime } = await host([])
    runtime.observeConfig({ docs: ENDPOINT, other: ENDPOINT })
    await expect(port.list('docs')).rejects.toMatchObject({
      code: 'bad_frame',
      data: { pending_config: [{ family: 'mcp', server: 'docs', kind: 'added' }] },
    })
    expect((await port.list()).servers).toEqual([])
  })

  it('retains one server’s start failure and reports it from the catalog', async () => {
    const alpha = await linkServer('alpha', registerEcho)
    const { port } = await host([alpha], {
      mcp: { broken: ENDPOINT, alpha: ENDPOINT },
    })
    const rows = await port.list('alpha')
    expect(namesOf(rows.servers[0])).toEqual(['echo'])
    expect((await port.list()).servers).toEqual(rows.servers)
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
      registerResult(server, 'big', { isError: true, content: [{ type: 'text', text: body }] })
    })
    const { port, read } = await host([alpha])

    const answer = await port.call('alpha', 'big', {}, { timeout: 5000, agent: AGENT })
    const id = answer.id
    expect(typeof id).toBe('string')
    const summary = recordOf(answer.value)
    // The value is the summary: a kept tail, the payload size the upstream sent,
    // and the whole answer is still readable through the id.
    expect(summary['isError']).toBe(true)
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

  it('bounds raw program data before storage without changing ordinary answers', async () => {
    const body = 'x'.repeat(60 * 1024)
    let runs = 0
    const alpha = await linkServer('alpha', (server) => {
      server.registerTool(
        'business',
        {
          description: 'Reports an error, cursor and arguments',
          inputSchema: z.object({
            target: z.string(),
            selector: z.array(z.string()),
            uri: z.string(),
            empty: z.null(),
          }),
        },
        async (args) => {
          runs += 1
          return {
            isError: true,
            content: [
              { type: 'text', text: body },
              {
                type: 'image',
                data: Buffer.from('abcd').toString('base64'),
                mimeType: 'image/png',
              },
            ],
            structuredContent: {
              cursor: 'upstream-cursor-1',
              target: 'business-target',
              selector: ['-200'],
              uri: 'file:///business/uri',
              empty: null,
              echoed: args,
            },
          }
        },
      )
    })
    // Compare entire receipts, including created_s, without racing a wall-clock second.
    const { port } = await host([alpha], { nowMs: () => 1_700_000_000_000 })
    const args = { target: 'result', selector: ['-200'], uri: 'file:///business/uri', empty: null }

    const ordinary = await port.call('alpha', 'business', args, { timeout: 5000, agent: AGENT })
    expect(ordinary.program).toBeUndefined()
    expect(ordinary).not.toHaveProperty('program')
    expect(recordOf(ordinary.value)['isError']).toBe(true)
    expect(typeof ordinary.id).toBe('string')

    const complete = await port.call('alpha', 'business', args, {
      timeout: 5000,
      agent: AGENT,
      programBytes: 65_536,
    })
    const program = recordOf(complete.program)
    expect(program['status']).toBe('complete')
    expect(program).not.toHaveProperty('reason')
    const raw = recordOf(program['value'])
    expect(raw['isError']).toBe(true)
    expect(contentOf(raw)).toEqual([
      { type: 'text', text: body },
      { type: 'image', data: Buffer.from('abcd').toString('base64'), mimeType: 'image/png' },
    ])
    expect(raw['structuredContent']).toEqual({
      cursor: 'upstream-cursor-1',
      target: 'business-target',
      selector: ['-200'],
      uri: 'file:///business/uri',
      empty: null,
      echoed: args,
    })
    expect(complete.value).toEqual(ordinary.value)
    expect(complete.facts).toEqual(ordinary.facts)

    const size = Buffer.byteLength(JSON.stringify(raw))
    const exact = await port.call('alpha', 'business', args, {
      timeout: 5000,
      agent: AGENT,
      programBytes: size,
    })
    expect(exact.program).toEqual({ status: 'complete', value: raw })

    const over = await port.call('alpha', 'business', args, {
      timeout: 5000,
      agent: AGENT,
      programBytes: size - 1,
    })
    expect(over.program).toEqual({ status: 'limit', reason: 'program_bytes' })
    expect(over.program).not.toHaveProperty('value')
    expect(over.value).toEqual(ordinary.value)
    expect(over.facts).toEqual(ordinary.facts)

    const zero = await port.call('alpha', 'business', args, {
      timeout: 5000,
      agent: AGENT,
      programBytes: 0,
    })
    expect(zero.program).toEqual({ status: 'limit', reason: 'program_bytes' })
    expect(zero.program).not.toHaveProperty('value')
    expect(zero.value).toEqual(ordinary.value)
    expect(runs).toBe(5)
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

    const refused = await port
      .call('alpha', 'counted', {}, { timeout: 5000, agent: AGENT })
      .catch((error: unknown) => error)
    expect(refused).toMatchObject({ code: 'gone', data: { reason: 'result_unavailable' } })
    expect(refused).not.toHaveProperty('data.execution_completed')
    expect(ran).toBe(0)
  })

  it('keeps inline success and a sealed ceiling valid, running each tool once', async () => {
    const runs = { small: 0, big: 0 }
    const alpha = await linkServer('alpha', (server) => {
      server.registerTool('small', { description: 'Small answer' }, async () => {
        runs.small += 1
        return { content: [{ type: 'text', text: 'ok' }] }
      })
      server.registerTool('big', { description: 'Crosses the ceiling' }, async () => {
        runs.big += 1
        return { content: [{ type: 'text', text: 'z'.repeat(30_000) }] }
      })
    })
    const { port } = await host([alpha], {
      limits: {
        retain: 4_096,
        compactAt: 8_192,
        discard: 16_384,
        idleTtlMs: 60_000,
        maxLifetimeMs: 600_000,
        quota: 32_768,
        sweepIntervalMs: 60_000,
      },
      inlineBytes: 1_024,
    })

    const small = await port.call('alpha', 'small', {}, { timeout: 5000, agent: AGENT })
    expect(small.id).toBeUndefined()
    expect(contentOf(small.value)).toEqual([{ type: 'text', text: 'ok' }])
    expect(small.facts).toMatchObject({ source_complete: true })
    expect(small.facts.incomplete_reason).toBeUndefined()

    const big = await port.call('alpha', 'big', {}, { timeout: 5000, agent: AGENT })
    expect(typeof big.id).toBe('string')
    expect(big.facts).toMatchObject({ source_complete: false, incomplete_reason: 'ceiling' })
    expect(recordOf(big.value)['complete']).toBe(false)
    expect(runs).toEqual({ small: 1, big: 1 })
  })

  it('reports completed execution when storage fails after the tool answered', async () => {
    let runs = 0
    const alpha = await linkServer('alpha', (server) => {
      server.registerTool('counted', { description: 'Counts its runs' }, async () => {
        runs += 1
        return { content: [{ type: 'text', text: 'answered' }] }
      })
    })
    const { port, results } = await host([alpha])
    let failing: 'write' | 'finish' | 'disconnect' = 'write'
    results!.foreground = () => ({
      write() {
        if (failing === 'write') throw new Error('disk full')
      },
      finish() {
        if (failing === 'finish') throw new Error('close failed')
        return {
          ...(failing === 'disconnect' ? { id: '3-1k' } : {}),
          facts: {
            bytes_seen: 8,
            bytes_kept: 8,
            total_lines: 1,
            head_dropped: false,
            partial_first_line: false,
            source_complete: failing !== 'disconnect',
            ...(failing === 'disconnect' ? { incomplete_reason: 'disconnect' as const } : {}),
          },
          tail: { stdout: '', stderr: '', body: 'answered' },
        }
      },
      release() {},
    })

    for (const mode of ['write', 'finish', 'disconnect'] as const) {
      failing = mode
      // oxlint-disable-next-line no-await-in-loop -- the result store reads the shared failure mode during the call
      const refused = await port
        .call('alpha', 'counted', {}, { timeout: 5000, agent: AGENT })
        .catch((error: unknown) => error)
      expect(refused).toMatchObject({
        code: 'gone',
        data: { reason: 'result_unavailable', execution_completed: true },
      })
      const message = refused instanceof Error ? refused.message : String(refused)
      expect(message).toContain('do not repeat the tool call')
    }
    // Each failure ran the tool once: the caller is told not to replay it.
    expect(runs).toBe(3)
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

async function closeLinkedServers(linked: RestartableServers): Promise<void> {
  for (const server of linked.servers()) {
    // oxlint-disable-next-line no-await-in-loop -- preserve teardown order for links created across restart attempts
    await server.server.close().catch(() => undefined)
  }
}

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
    Object.fromEntries(templates.map((template) => [template.name, ENDPOINT])),
    { transport: linked.factory, environment: {} },
  )
  // Teardown runs in reverse: the runtime closes its clients first, while every
  // server it built is still listening.
  cleanups.push(() => closeLinkedServers(linked))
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
  it('pages the whole resource inventory and the templates it covered', async () => {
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

    // One document: the header, the 40 resources sorted by address, then the
    // one template. The default window covers all of it.
    const page = await port.resources('alpha')
    expect(page.servers[0]).toMatchObject({ server: 'alpha', total: 40 })
    expect(page.servers[0].resources).toHaveLength(40)
    expect(page.servers[0]).not.toHaveProperty('error')
    expect(page.servers[0].templates.map((template) => recordOf(template)['uriTemplate'])).toEqual([
      'file:///{path}',
    ])
    expect(page.page).toMatchObject({ first_line: 1, last_line: 43, total_lines: 43 })
    expect(page.page.truncated).toBe(false)
    expect(page.page.next_selector).toBeUndefined()

    // A window over resource rows lists resources only: a template is covered
    // exactly when the page covers its own row.
    const sliced = await port.resources('alpha', ['3-4'])
    expect(sliced.servers[0].resources.map((resource) => recordOf(resource)['uri'])).toEqual([
      'note:///00',
      'note:///01',
    ])
    expect(sliced.servers[0].templates).toEqual([])
    expect(sliced.page).toMatchObject({
      first_line: 3,
      last_line: 4,
      total_lines: 43,
      truncated: true,
    })
    expect(sliced.page.next_selector).toEqual(['5-6'])

    const template = await port.resources('alpha', ['43'])
    expect(template.servers[0].resources).toEqual([])
    expect(template.servers[0].templates.map((row) => recordOf(row)['uriTemplate'])).toEqual([
      'file:///{path}',
    ])
  })

  it('pages a resource’s text through the shared line layout and never stores it', async () => {
    const lines = Array.from({ length: 2100 }, (_value, index) => `line ${index + 1}`)
    const document = lines.join('\n')
    const alpha = await linkServer('alpha', (server) => {
      registerText(server, 'big', 'doc:///big', document)
    })
    const { port } = await host([alpha])

    const first = await port.resource('alpha', 'doc:///big')
    // A resource is static: no id, so no continuation could ever be a `result`.
    expect(first.id).toBeUndefined()
    expect(first.program).toBeUndefined()
    expect(first).not.toHaveProperty('program')
    const answer = recordOf(first.value)
    expect(answer['server']).toBe('alpha')
    const page = recordOf(answer['page'])
    expect(page).toMatchObject({
      first_line: 1,
      last_line: 2000,
      total_lines: 2100,
      truncated: true,
    })
    const next = page['next_selector']
    expect(next).toEqual(['folded:2001-2100'])
    // The parts keep their own identity; the page carries the text.
    expect(answer['contents']).toEqual([{ uri: 'doc:///big', mimeType: 'text/plain' }])
    const text = String(page['text'])
    expect(text.startsWith('1:line 1\n')).toBe(true)
    expect(text.endsWith('2000:line 2000')).toBe(true)
    expect(first.facts).toMatchObject({
      bytes_seen: document.length,
      total_lines: 2100,
      source_complete: false,
      parts: [
        { index: 0, kind: 'text', mime: 'text/plain', bytes: document.length, stored: false },
      ],
    })

    if (!Array.isArray(next) || !next.every((part) => typeof part === 'string')) {
      throw new Error('expected the next page selector to contain strings')
    }
    const rest = await port.resource('alpha', 'doc:///big', next)
    const restPage = recordOf(recordOf(rest.value)['page'])
    expect(restPage).toMatchObject({
      first_line: 2001,
      last_line: 2100,
      total_lines: 2100,
      truncated: false,
    })
    expect(restPage['next_selector']).toBeUndefined()
    expect(String(restPage['text'])).toBe(
      Array.from({ length: 100 }, (_value, index) => `${index + 2001}:line ${index + 2001}`).join(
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
    const value = recordOf(answer.value)
    // One document in response order: a separator only where the previous part
    // left a line open, and the binary part's own placeholder line.
    expect(recordOf(value['page'])).toMatchObject({
      text: 'alpha\nbeta\n[Binary content: image/png, 8 base64 chars]',
      first_line: 1,
      last_line: 3,
      total_lines: 3,
      truncated: false,
    })
    expect(value['contents']).toEqual([
      { uri: 'doc:///multi', mimeType: 'text/plain' },
      { uri: 'doc:///multi', mimeType: 'text/plain' },
      { uri: 'doc:///blob', mimeType: 'image/png' },
    ])
    expect(answer.facts.parts).toEqual([
      { index: 0, kind: 'text', mime: 'text/plain', bytes: 5, stored: false },
      { index: 1, kind: 'text', mime: 'text/plain', bytes: 4, stored: false },
      { index: 2, kind: 'resource', mime: 'image/png', bytes: 4, stored: false },
    ])
    expect(answer.facts.bytes_seen).toBe(9)
    expect(answer.facts.total_lines).toBe(3)
  })

  it('returns raw resource contents as bounded program data for binary and multi-page text', async () => {
    const document = Array.from({ length: 2100 }, (_value, index) => `line ${index + 1}`).join('\n')
    const blob = Buffer.from('abcd').toString('base64')
    const rawContents = [
      { uri: 'doc:///long', mimeType: 'text/plain', text: document },
      { uri: 'bin:///blob', mimeType: 'image/png', blob },
    ]
    const alpha = await linkServer('alpha', (server) => {
      server.registerResource('long', 'doc:///long', { mimeType: 'text/plain' }, () => ({
        contents: [
          { uri: 'doc:///long', mimeType: 'text/plain', text: document },
          { uri: 'bin:///blob', mimeType: 'image/png', blob },
        ],
      }))
    })
    const { port } = await host([alpha])

    const plain = await port.resource('alpha', 'doc:///long')
    expect(plain.program).toBeUndefined()

    const complete = await port.resource('alpha', 'doc:///long', undefined, {
      programBytes: 128_000,
    })
    expect(complete.id).toBeUndefined()
    const page = recordOf(recordOf(complete.value)['page'])
    expect(page).toMatchObject({
      first_line: 1,
      last_line: 2000,
      total_lines: 2101,
      truncated: true,
    })
    expect(page['next_selector']).toEqual(['folded:2001-2101'])
    const program = recordOf(complete.program)
    expect(program['status']).toBe('complete')
    expect(program).not.toHaveProperty('reason')
    const raw = recordOf(program['value'])
    expect(raw['contents']).toEqual(rawContents)

    // The display page may substitute a placeholder for the blob, but the raw
    // program value still carries the actual base64 payload.
    const binaryView = await port.resource('alpha', 'doc:///long', ['2101-2101'], {
      programBytes: 128_000,
    })
    expect(recordOf(recordOf(binaryView.value)['page'])['text']).toBe(
      '2101:[Binary content: image/png, 8 base64 chars]',
    )
    expect(recordOf(recordOf(binaryView.program)['value'])['contents']).toEqual(rawContents)

    const size = Buffer.byteLength(JSON.stringify(raw))
    const exact = await port.resource('alpha', 'doc:///long', undefined, { programBytes: size })
    expect(exact.program).toEqual({ status: 'complete', value: raw })
    const over = await port.resource('alpha', 'doc:///long', undefined, {
      programBytes: size - 1,
    })
    expect(over.program).toEqual({ status: 'limit', reason: 'program_bytes' })
    expect(over.program).not.toHaveProperty('value')
    expect(over.value).toEqual(complete.value)
    expect(over.facts).toEqual(complete.facts)
    const zero = await port.resource('alpha', 'doc:///long', undefined, { programBytes: 0 })
    expect(zero.program).toEqual({ status: 'limit', reason: 'program_bytes' })
  })

  it('pages a binary-only resource as its one placeholder line', async () => {
    const alpha = await linkServer('alpha', (server) => {
      server.registerResource('binary', 'bin:///one', { mimeType: 'image/png' }, () => ({
        contents: [{ uri: 'bin:///one', mimeType: 'image/png', blob: 'AAAA' }],
      }))
    })
    const { port } = await host([alpha])

    const answer = await port.resource('alpha', 'bin:///one', ['1-1'])
    expect(answer.id).toBeUndefined()
    // The placeholder is the layout's own line, so a selector can address it.
    expect(recordOf(recordOf(answer.value)['page'])).toMatchObject({
      text: '1:[Binary content: image/png, 4 base64 chars]',
      first_line: 1,
      last_line: 1,
      total_lines: 1,
      truncated: false,
    })
    // The server sent no text bytes; only the payload it did not send is named.
    expect(answer.facts).toMatchObject({
      bytes_seen: 0,
      total_lines: 1,
      source_complete: true,
      parts: [{ index: 0, kind: 'resource', mime: 'image/png', bytes: 3, stored: false }],
    })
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
  it('returns the exact catalog entry and its shared schema-ts page', async () => {
    const alpha = await linkServer('alpha', (server) => {
      server.registerTool(
        'echo',
        { description: 'Echo the arguments', inputSchema: z.object({ message: z.string() }) },
        async (args) => ({ content: [{ type: 'text', text: JSON.stringify(args) }] }),
      )
    })
    const { port } = await host([alpha])

    // `raw` keeps the document's own bytes, so the assertions below read the
    // renderer's text rather than the driver's line numbers.
    const described = await port.describe('alpha', 'echo', ['raw'])
    // The raw entry is the server's own object, untouched.
    const raw = recordOf(described.tool)
    expect(raw['name']).toBe('echo')
    expect(raw['description']).toBe('Echo the arguments')
    // The document is produced by the same Rust core that answers native node
    // describe, not by a second TypeScript renderer, and paged by the same
    // driver.
    expect(described.page.first_line).toBe(1)
    expect(described.page.text.startsWith('## echo\n\nEcho the arguments\n\n')).toBe(true)
    expect(described.page.text).toContain('type Alpha_EchoArgs')
    expect(described.page.text).toContain('mcp_tool_call({\n  server: "alpha",')
    expect(described.page.text).toContain('timeout_ms: 30000,')
    expect(described.page.text).toContain('```json\n')
    expect(described.page.next_selector).toBeUndefined()
  })

  it('pages the description document with the caller’s selector', async () => {
    const alpha = await linkServer('alpha', registerEcho)
    const { port } = await host([alpha])

    const whole = await port.describe('alpha', 'echo')
    const sliced = await port.describe('alpha', 'echo', ['1-2', 'raw'])
    expect(sliced.page.first_line).toBe(1)
    expect(sliced.page.last_line).toBe(2)
    expect(sliced.page.total_lines).toBe(whole.page.total_lines)
    expect(sliced.page.text).toBe('## echo\n')
    // A window that leaves lines unread hands back the same continuation the
    // line driver produces for any other text, in the caller's own units.
    expect(sliced.page.truncated).toBe(true)
    expect(sliced.page.next_selector).toEqual(['3-4', 'raw'])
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
  it('bounds previews independently of shared initialization and never admits a late reload', async () => {
    const gate = Promise.withResolvers<HostMcpRuntime>()
    const port = createHostMcpPort({ runtime: gate.promise })
    const stop = new AbortController()
    await expect(
      port.previewReload(AGENT, 'alpha', { signal: stop.signal, timeout: 10 }),
    ).rejects.toMatchObject({
      code: 'timeout',
      data: { reason: 'not_dispatched' },
    })
    const waiting = port.previewReload(AGENT, 'alpha', { signal: stop.signal, timeout: 5000 })
    stop.abort()
    await expect(waiting).rejects.toMatchObject({ code: 'cancelled' })
    const { runtime, linked } = await restartableHost([{ name: 'alpha', register: registerEcho }])
    gate.resolve(runtime)
    await expect(port.list('alpha')).resolves.toMatchObject({
      servers: [{ server: 'alpha', total: 1 }],
    })
    expect(linked.started()).toEqual(['alpha'])
  })
  it('keeps pending changes out of the catalog and its pagination', async () => {
    const { port, runtime } = await host([await linkServer('alpha', registerEcho)])
    const original = await port.list(undefined, ['1-2'])
    runtime.observeConfig({ alpha: ENDPOINT, beta: ENDPOINT })
    expect(await port.list(undefined, ['1-2'])).toEqual({
      ...original,
      pending_config: [{ family: 'mcp', kind: 'added', server: 'beta' }],
    })
    runtime.observeConfig({ alpha: ENDPOINT })
    expect(await port.list(undefined, ['1-2'])).toEqual(original)
  })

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
    expect((await port.list('alpha')).servers[0].tools.map((tool) => tool.name)).toEqual(['echo'])
  })

  it('starts a server that failed its first start', async () => {
    const linked = linkedFactoryOf([{ name: 'alpha', register: registerEcho }])
    let attempts = 0
    const transport: McpTransportFactory = (launch) => {
      attempts += 1
      if (attempts === 1) throw new Error('the first start fails')
      return linked.factory(launch)
    }
    const runtime = await createHostMcpRuntime({ alpha: ENDPOINT }, { transport, environment: {} })
    cleanups.push(() => closeLinkedServers(linked))
    cleanups.push(async () => {
      await runtime.close().catch(() => undefined)
    })
    const port = createHostMcpPort({ runtime })

    const error: unknown = expect.objectContaining({ code: 'mcp_unavailable' })
    expect(runtime.listServers()).toEqual([
      {
        name: 'alpha',
        status: 'failed',
        error,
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
      // oxlint-disable-next-line no-await-in-loop -- exercise each refusal against the same runtime without overlapping reloads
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
