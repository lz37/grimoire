import { METHOD_LSP_DIAGNOSTICS } from 'sigil'
import { describe, expect, it, vi } from 'vitest'

import { isRecord } from '#arcanist/domain/json'
import {
  LSP_DIAGNOSTICS_MAX_SERVERS,
  LspDiagnosticsAdvice,
} from '#arcanist/runtime/lsp-diagnostics'

import type { AdviceInput } from '#arcanist/runtime/advice'
import type {
  LspDiagnosticsLink,
  LspDiagnosticsRequestOptions,
} from '#arcanist/sources/lsp-diagnostics'
import type { Advisory } from '#arcanist/tools/advisory'

const ROOT = '/home/zero/proj'
const FILE = `${ROOT}/src/a.ts`

/** One request a scripted node received. */
interface SeenRequest {
  readonly method: string
  readonly params: Record<string, unknown>
  readonly options: LspDiagnosticsRequestOptions
}

/** A record view of a wire value, for the fields a test script reads. */
function recordOf(value: unknown): Record<string, unknown> {
  return isRecord(value) ? { ...value } : {}
}

/** A node that answers exactly what a test scripted, and records every request. */
class ScriptedLink implements LspDiagnosticsLink {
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
    options: LspDiagnosticsRequestOptions,
  ): Promise<Result> {
    const fields = recordOf(params)
    this.seen.push({ method, params: fields, options })
    const responder = this.#answers[method]
    if (responder === undefined) throw new Error(`no ${method} on this node`)
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- scripted link answers each method with its fixed DTO
    return (await responder(fields)) as Result
  }
}

const log = {
  debug: () => undefined,
  warn: () => undefined,
}

/** The level names one advisory reports, read the way a caller would. */
function levelsOf(advisory: Advisory | undefined): readonly string[] {
  const fields = advisory?.fields()
  if (typeof fields !== 'object' || fields === null || Array.isArray(fields)) return []
  const diagnostics = fields['diagnostics']
  if (!Array.isArray(diagnostics)) return []
  const levels: string[] = []
  for (const entry of diagnostics) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) continue
    const level = entry['level']
    if (typeof level === 'string') levels.push(level)
  }
  return levels
}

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

/** One provider over one scripted node. */
function providerFor(link: ScriptedLink): LspDiagnosticsAdvice {
  return new LspDiagnosticsAdvice({ link: () => link, log })
}

describe('mutation diagnostics advice', () => {
  it('asks the node for the exact version the mutation queued', async () => {
    const link = new ScriptedLink({
      [METHOD_LSP_DIAGNOSTICS]: () => answer(7, 'ts', [diagnostic(1, 'bad type')]),
    })

    const advisories = await providerFor(link).collect(offer())

    expect(advisories).toHaveLength(1)
    const [asked] = link.seen
    expect(asked?.method).toBe(METHOD_LSP_DIAGNOSTICS)
    expect(asked?.params).toMatchObject({
      workspace: 'proj',
      path: 'src/a.ts',
      server: 'ts',
      version: 7,
    })
    // The wait is inside the collection's own budget, not a second, unbounded one.
    expect(asked?.params['wait_ms']).toBeGreaterThan(0)
    expect(asked?.params['wait_ms']).toBeLessThanOrEqual(5_000)
    expect(asked?.options).toMatchObject({ agent: 'agent-1' })
    expect(asked?.options.deadlineMs).toBeLessThanOrEqual(5_000)
  })

  it('does not re-attribute an outer mutation to a nested workspace', async () => {
    const link = new ScriptedLink({
      [METHOD_LSP_DIAGNOSTICS]: () => answer(7, 'ts', [diagnostic(1, 'outer diagnostic')]),
    })

    const advisories = await providerFor(link).collect(
      offer({
        workspace: 'outer',
        path: '/repo/sub/a.ts',
        workspacePath: 'sub/a.ts',
      }),
    )

    expect(advisories).toHaveLength(1)
    expect(link.seen[0]?.params).toMatchObject({ workspace: 'outer', path: 'sub/a.ts' })
  })

  it('asks nothing when the original workspace-relative path is unavailable', async () => {
    const link = new ScriptedLink({})

    await expect(providerFor(link).collect(offer({ workspacePath: undefined }))).resolves.toEqual(
      [],
    )
    expect(link.seen).toHaveLength(0)
  })

  it('carries error, warning, information and hint alike', async () => {
    const link = new ScriptedLink({
      [METHOD_LSP_DIAGNOSTICS]: () =>
        answer(7, 'ts', [
          diagnostic(1, 'error text'),
          diagnostic(2, 'warning text'),
          diagnostic(3, 'information text'),
          diagnostic(4, 'hint text'),
          // The protocol's default when a server omits the field is an error.
          diagnostic(undefined, 'defaulted text'),
        ]),
    })

    const advisories = await providerFor(link).collect(offer())

    expect(levelsOf(advisories[0])).toEqual(['error', 'warning', 'information', 'hint', 'error'])
    const text = advisories[0]?.render() ?? ''
    expect(text).toContain('error text')
    expect(text).toContain('warning text')
    expect(text).toContain('information text')
    expect(text).toContain('hint text')
  })

  it('keeps the range, severity, code, source and message as structured fields', async () => {
    const published = diagnostic(2, 'unused variable', { code: 'unused', source: 'ts' })
    const link = new ScriptedLink({
      [METHOD_LSP_DIAGNOSTICS]: () =>
        answer(7, 'ts', [
          published,
          diagnostic(1, 'no code', { code: undefined, source: undefined }),
        ]),
    })

    const [advisory] = await providerFor(link).collect(offer())

    expect(advisory?.kind).toBe('lsp-diagnostics')
    expect(advisory?.fields()).toEqual({
      path: FILE,
      version: 7,
      server: 'ts',
      diagnostics: [
        {
          range: { start: { line: 2, character: 4 }, end: { line: 2, character: 8 } },
          severity: 2,
          level: 'warning',
          message: 'unused variable',
          code: 'unused',
          source: 'ts',
        },
        {
          range: { start: { line: 2, character: 4 }, end: { line: 2, character: 8 } },
          severity: 1,
          level: 'error',
          message: 'no code',
        },
      ],
    })
    // The sentence points at the same line the file tools count from.
    expect(advisory?.render()).toContain('3:5-3:9 warning ts[unused]: unused variable')
  })

  it('says nothing when the version has no diagnostics', async () => {
    const link = new ScriptedLink({ [METHOD_LSP_DIAGNOSTICS]: () => answer(7, 'ts', []) })

    await expect(providerFor(link).collect(offer())).resolves.toEqual([])
    expect(link.seen).toHaveLength(1)
  })

  it('dedupes one snapshot per agent and document', async () => {
    const link = new ScriptedLink({
      [METHOD_LSP_DIAGNOSTICS]: (params) =>
        answer(Number(params['version']), 'ts', [diagnostic(1, 'same')]),
    })
    const advice = providerFor(link)

    await expect(advice.collect(offer())).resolves.toHaveLength(1)
    // The same agent, document and snapshot: already said, so nothing is said.
    await expect(advice.collect(offer())).resolves.toEqual([])
    // A different agent has not been told anything yet.
    await expect(advice.collect(offer({ agentId: 'agent-2' }))).resolves.toHaveLength(1)
    // A different version is a different snapshot even with identical text.
    await expect(
      advice.collect(offer({ lsp: [{ server: 'ts', version: 8 }] })),
    ).resolves.toHaveLength(1)
  })

  it('dedupes by the node document, not its target-relative spelling', async () => {
    const link = new ScriptedLink({
      [METHOD_LSP_DIAGNOSTICS]: (params) => ({
        ...answer(7, 'ts', [diagnostic(1, 'same diagnostic')]),
        path: params['workspace'] === 'other' ? '/other/src/a.ts' : FILE,
      }),
    })
    const advice = providerFor(link)
    const relative = offer({ path: 'src/a.ts' })

    const [first] = await advice.collect(relative)
    expect(first?.fields()).toMatchObject({ path: 'src/a.ts' })
    await expect(advice.collect(offer())).resolves.toEqual([])
    await expect(advice.collect({ ...relative, workspace: 'other' })).resolves.toHaveLength(1)
  })

  it('forgets delivered snapshots for one agent or node identity', async () => {
    const link = new ScriptedLink({
      [METHOD_LSP_DIAGNOSTICS]: (params) =>
        answer(7, String(params['server']), [diagnostic(1, 'same')]),
    })
    const advice = providerFor(link)

    await expect(advice.collect(offer())).resolves.toHaveLength(1)
    await expect(advice.collect(offer())).resolves.toEqual([])
    advice.forgetAgent('agent-1')
    await expect(advice.collect(offer())).resolves.toHaveLength(1)
    await expect(advice.collect(offer())).resolves.toEqual([])
    advice.forgetNode('node-1')
    await expect(advice.collect(offer())).resolves.toHaveLength(1)

    // The identity is compared as a value, never split out of a joined key.
    const tricky = offer({ nodeId: 'node\u0000old' })
    await expect(advice.collect(tricky)).resolves.toHaveLength(1)
    await expect(advice.collect(tricky)).resolves.toEqual([])
    advice.forgetNode('node\u0000old')
    await expect(advice.collect(tricky)).resolves.toHaveLength(1)
  })

  it('says nothing when the server already moved past the mutation', async () => {
    const link = new ScriptedLink({
      // The node answered for version 8: a later write owns that list.
      [METHOD_LSP_DIAGNOSTICS]: () => answer(8, 'ts', [diagnostic(1, 'from a later write')]),
    })

    await expect(providerFor(link).collect(offer())).resolves.toEqual([])
  })

  it('never attaches the next write’s diagnostics to an earlier write', async () => {
    const link = new ScriptedLink({
      [METHOD_LSP_DIAGNOSTICS]: (params) => {
        const asked = Number(params['version'])
        // Write B already moved the document to version 8.
        return answer(8, 'ts', [
          diagnostic(1, asked === 7 ? 'belongs to write B' : 'write B error'),
        ])
      },
    })
    const advice = providerFor(link)

    expect(await advice.collect(offer({ lsp: [{ server: 'ts', version: 7 }] }))).toEqual([])
    const [second] = await advice.collect(offer({ lsp: [{ server: 'ts', version: 8 }] }))

    expect(second?.fields()).toMatchObject({ version: 8, server: 'ts' })
    expect(JSON.stringify(second?.fields())).toContain('write B error')
    expect(JSON.stringify(second?.fields())).not.toContain('belongs to write B')
    expect(link.seen.map((request) => request.params['version'])).toEqual([7, 8])
  })

  it('says nothing for a server that reported an error', async () => {
    const link = new ScriptedLink({
      [METHOD_LSP_DIAGNOSTICS]: () =>
        answer(7, 'ts', [], { error: { code: 'lsp_server_error', message: 'not running' } }),
    })

    await expect(providerFor(link).collect(offer())).resolves.toEqual([])
  })

  it('keeps other servers’ diagnostics when one server fails or reports an error', async () => {
    const link = new ScriptedLink({
      [METHOD_LSP_DIAGNOSTICS]: (params) => {
        const server = String(params['server'])
        if (server === 'ts') throw new Error('server unavailable')
        if (server === 'go') {
          return answer(7, server, [], {
            error: { code: 'lsp_server_error', message: 'not running' },
          })
        }
        return answer(7, server, [diagnostic(1, 'py error')])
      },
    })

    const advisories = await providerFor(link).collect(
      offer({
        lsp: [
          { server: 'ts', version: 7 },
          { server: 'go', version: 7 },
          { server: 'py', version: 7 },
        ],
      }),
    )

    expect(link.seen.map((request) => request.params['server'])).toEqual(['ts', 'go', 'py'])
    expect(advisories).toHaveLength(1)
    expect(advisories[0]?.fields()).toMatchObject({ server: 'py', version: 7 })
  })

  it('bounds every server of one mutation by the same collection budget', async () => {
    let now = 0
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now)
    try {
      const link = new ScriptedLink({
        [METHOD_LSP_DIAGNOSTICS]: (params) => {
          now += 3_000
          return answer(7, String(params['server']), [diagnostic(1, 'within budget')])
        },
      })
      const receipts = ['s1', 's2', 's3'].map((server) => ({ server, version: 7 }))

      const advisories = await providerFor(link).collect(
        offer({ deadlineMs: 5_000, lsp: receipts }),
      )

      expect(advisories).toHaveLength(2)
      expect(link.seen.map((request) => request.params['wait_ms'])).toEqual([5_000, 2_000])
      expect(link.seen.map((request) => request.options.deadlineMs)).toEqual([5_000, 2_000])
    } finally {
      clock.mockRestore()
    }
  })

  it('returns diagnostics already collected when a later server uses the rest of the budget', async () => {
    vi.useFakeTimers()
    try {
      const reachedSecond = Promise.withResolvers<void>()
      const link = new ScriptedLink({
        [METHOD_LSP_DIAGNOSTICS]: (params) => {
          const server = String(params['server'])
          if (server === 'ts') return answer(7, server, [diagnostic(1, 'still reported')])
          reachedSecond.resolve()
          return Promise.withResolvers<never>().promise
        },
      })
      const pending = providerFor(link).collect(
        offer({
          deadlineMs: 100,
          lsp: [
            { server: 'ts', version: 7 },
            { server: 'py', version: 7 },
            { server: 'go', version: 7 },
          ],
        }),
      )

      await reachedSecond.promise
      await vi.advanceTimersByTimeAsync(100)

      const advisories = await pending
      expect(advisories).toHaveLength(1)
      expect(advisories[0]?.fields()).toMatchObject({ server: 'ts', version: 7 })
      expect(link.seen.map((request) => request.params['server'])).toEqual(['ts', 'py'])
    } finally {
      vi.useRealTimers()
    }
  })

  it('stops on external cancellation before the deadline and keeps accepted diagnostics', async () => {
    vi.useFakeTimers()
    try {
      const controller = new AbortController()
      const reachedSecond = Promise.withResolvers<void>()
      const link = new ScriptedLink({
        [METHOD_LSP_DIAGNOSTICS]: (params) => {
          const server = String(params['server'])
          if (server === 'ts') return answer(7, server, [diagnostic(1, 'still reported')])
          reachedSecond.resolve()
          return Promise.withResolvers<never>().promise
        },
      })
      const pending = providerFor(link).collect(
        offer({
          deadlineMs: 1_000,
          signal: controller.signal,
          lsp: [
            { server: 'ts', version: 7 },
            { server: 'py', version: 7 },
            { server: 'go', version: 7 },
          ],
        }),
      )

      await reachedSecond.promise
      controller.abort()

      const advisories = await pending
      expect(advisories).toHaveLength(1)
      expect(advisories[0]?.fields()).toMatchObject({ server: 'ts', version: 7 })
      expect(link.seen.map((request) => request.params['server'])).toEqual(['ts', 'py'])
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('stays silent when the request fails, and never asks more servers than the bound', async () => {
    const failing = new ScriptedLink({})
    await expect(providerFor(failing).collect(offer())).resolves.toEqual([])

    const receipts = Array.from({ length: LSP_DIAGNOSTICS_MAX_SERVERS + 4 }, (_value, index) => ({
      server: `s${index}`,
      version: 1,
    }))
    const link = new ScriptedLink({
      [METHOD_LSP_DIAGNOSTICS]: (params) =>
        answer(1, String(params['server']), [diagnostic(1, 'bounded')]),
    })

    const advisories = await providerFor(link).collect(offer({ lsp: receipts }))

    expect(advisories).toHaveLength(LSP_DIAGNOSTICS_MAX_SERVERS)
    expect(link.seen).toHaveLength(LSP_DIAGNOSTICS_MAX_SERVERS)
  })

  it('asks nothing without receipts, outside a mutation, or once the call is cancelled', async () => {
    const link = new ScriptedLink({})
    const advice = providerFor(link)

    await expect(advice.collect(offer({ lsp: [] }))).resolves.toEqual([])
    await expect(advice.collect(offer({ trigger: 'open', lsp: undefined }))).resolves.toEqual([])
    const controller = new AbortController()
    controller.abort()
    await expect(advice.collect(offer({ signal: controller.signal }))).resolves.toEqual([])

    expect(link.seen).toHaveLength(0)
  })
})
