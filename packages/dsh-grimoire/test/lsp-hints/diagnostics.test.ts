import { METHOD_LSP_DIAGNOSTICS, METHOD_WORKSPACE_STATUS } from 'sigil'
import { describe, expect, it, vi } from 'vitest'

import { createLspAdvice } from '#dsh-grimoire/lsp-hints/runtime'

import type { Logger } from '@deepseek-ai/cordis'
import type { AdviceInput, Advisory } from 'arcanist'
import type { LinkRequestOptions } from 'sigil'

import type { RemoteLink } from '#dsh-grimoire/tools/link'

const ROOT = '/home/zero/proj'
const FILE = `${ROOT}/src/a.ts`

/** One request a scripted node received. */
interface SeenRequest {
  readonly method: string
  readonly params: Record<string, unknown>
  readonly options: LinkRequestOptions
}

/** A record view of a wire value, for the fields a test script reads. */
function recordOf(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? { ...(value as Record<string, unknown>) }
    : {}
}

/** A node that answers exactly what a test scripted, and records every request. */
class ScriptedLink implements RemoteLink {
  readonly seen: SeenRequest[] = []
  readonly #answers: Readonly<Record<string, (params: Record<string, unknown>) => unknown>>

  constructor(
    answers: Readonly<Record<string, (params: Record<string, unknown>) => unknown>> = {},
  ) {
    this.#answers = answers
  }

  async request<Result = unknown>(
    method: string,
    params: unknown,
    options: LinkRequestOptions,
  ): Promise<Result> {
    const fields = recordOf(params)
    this.seen.push({ method, params: fields, options })
    const answer = this.#answers[method]
    if (answer === undefined) throw new Error(`no ${method} on this node`)
    return (await answer(fields)) as Result
  }
}

const log = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
} as unknown as Logger

/** One diagnostic as a language server publishes it. */
function diagnostic(
  severity: number | undefined,
  message: string,
  extra: Readonly<Record<string, unknown>> = {},
): Record<string, unknown> {
  return {
    range: { start: { line: 2, character: 4 }, end: { line: 2, character: 8 } },
    ...(severity === undefined ? {} : { severity }),
    message,
    code: 'TS2322',
    source: 'ts',
    ...extra,
  }
}

/** One `lsp.diagnostics` answer for the server that was asked. */
function answer(
  version: number,
  server: string,
  diagnostics: readonly unknown[],
  extra: Readonly<Record<string, unknown>> = {},
): Record<string, unknown> {
  return {
    workspace: 'proj',
    path: FILE,
    version,
    servers: [{ server, diagnostics, total: diagnostics.length, truncated: false, ...extra }],
  }
}

/** The offer one successful mutation records. */
function offer(overrides: Partial<AdviceInput> = {}): AdviceInput {
  return {
    tool: 'write',
    node: 'alpha',
    nodeId: 'node-1',
    workspace: 'proj',
    path: FILE,
    workspacePath: 'src/a.ts',
    trigger: 'mutation',
    agentId: 'agent-1',
    signal: new AbortController().signal,
    deadlineMs: 5_000,
    lsp: [{ server: 'ts', version: 7 }],
    ...overrides,
  }
}

describe('diagnostics beside the configuration advice', () => {
  /** The registration pair `createLspAdvice` expects from its owner. */
  function compose(link: RemoteLink): {
    collect: (input: AdviceInput) => Promise<readonly Advisory[]>
  } {
    const advice = createLspAdvice({
      enabled: true,
      log,
      link: () => link,
      onAgentDisposed: () => undefined,
      onAgentCompacted: () => undefined,
    })
    return { collect: (input) => advice.provider.collect(input) }
  }

  it('keeps diagnostics when the configuration probe finds nothing', async () => {
    const link = new ScriptedLink({
      [METHOD_LSP_DIAGNOSTICS]: () => answer(7, 'ts', [diagnostic(1, 'still reported')]),
      // The configuration probe reads the workspace root and finds no answer, so
      // it contributes nothing — which must not remove the diagnostics.
      [METHOD_WORKSPACE_STATUS]: () => {
        throw new Error('status unavailable')
      },
    })

    const advisories = await compose(link).collect(offer())

    expect(advisories.map((advisory) => advisory.kind)).toEqual(['lsp-diagnostics'])
  })

  it('does not hold answered diagnostics behind a slow configuration probe', async () => {
    vi.useFakeTimers()
    try {
      const link = new ScriptedLink({
        [METHOD_LSP_DIAGNOSTICS]: (params) => {
          const server = String(params['server'])
          if (server === 'ts') return answer(7, server, [diagnostic(1, 'still reported')])
          return Promise.withResolvers<never>().promise
        },
        [METHOD_WORKSPACE_STATUS]: () => Promise.withResolvers<never>().promise,
      })
      const pending = compose(link).collect(offer({ deadlineMs: 100 }))

      await vi.advanceTimersByTimeAsync(100)

      const advisories = await pending
      expect(advisories).toHaveLength(1)
      expect(advisories[0]?.kind).toBe('lsp-diagnostics')
    } finally {
      vi.useRealTimers()
    }
  })

  it('never lets a diagnostics failure suppress the configuration probe', async () => {
    const link = new ScriptedLink({
      [METHOD_LSP_DIAGNOSTICS]: () => {
        throw new Error('diagnostics unavailable')
      },
      [METHOD_WORKSPACE_STATUS]: () => ({ name: 'proj', path: ROOT, status: 'stopped', lsp: [] }),
    })

    // Both families answer the same offer. The failing one contributes nothing,
    // the other still runs its own probe, and the call itself never rejects.
    await expect(compose(link).collect(offer())).resolves.toEqual([])
    expect(link.seen.map((request) => request.method)).toContain(METHOD_LSP_DIAGNOSTICS)
    expect(link.seen.map((request) => request.method)).toContain(METHOD_WORKSPACE_STATUS)
  })
})
