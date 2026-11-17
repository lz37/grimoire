import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { recordingLogger } from 'sigil/testing'
import { afterEach, describe, expect, it } from 'vitest'
import { z } from 'zod'

import { createHostMcpPort } from '#dsh-grimoire/mcp/host'
import { createHostMcpRuntime } from '#dsh-grimoire/mcp/runtime'
import { createHostResultProvider } from '#dsh-grimoire/result/index'

import { factoryOf, linkServer } from './support.js'

import type { CallToolResult } from '@modelcontextprotocol/client'
import type { McpServer } from '@modelcontextprotocol/server'
import type { McpResult } from 'sigil'
import type { LogLine } from 'sigil/testing'

import type { HostMcpAdapter } from '#dsh-grimoire/mcp/host'
import type { HostMcpRuntime } from '#dsh-grimoire/mcp/runtime'
import type { HostResultProvider } from '#dsh-grimoire/result/index'

import type { TestServer } from './support.js'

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
