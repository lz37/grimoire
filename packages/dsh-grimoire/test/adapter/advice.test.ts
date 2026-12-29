import {
  ADVICE_DEADLINE_MS,
  CONTRACTS,
  LspConfig,
  LspDiagnostics,
  LspDiagnosticsAdvice,
  OPERATIONS,
  createContractTools,
} from 'arcanist'
import { describe, expect, it, vi } from 'vitest'

import { toDshTool } from '#dsh-grimoire/adapter/tool'

import type { Logger } from '@deepseek-ai/cordis'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import type {
  AdviceInput,
  AdviceProvider,
  AdviceSeam,
  Advisory,
  LspConfigData,
  Produced,
  ResolvedTarget,
  ToolContext,
  ToolSpec,
} from 'arcanist'

import type { ContextFor } from '#dsh-grimoire/adapter/tool'
import type { RemoteLink } from '#dsh-grimoire/tools/link'

const ROOT = '/home/zero/proj'
const RESULT_PATH = `${ROOT}/main.rs`

const exec = {
  signal: new AbortController().signal,
  agent: { id: 'agent-1' },
} as unknown as ToolRunContext

const data: LspConfigData = {
  node: 'alpha',
  workspace: 'proj',
  path: '.lsp.json',
  mode: 'create-file',
  missing: ['rust-analyzer'],
  example: [
    {
      groups: ['rust-analyzer'],
      servers: ['rust-analyzer'],
      text: '{"servers":{"rust-analyzer":{"command":"rust-analyzer"}}}',
    },
  ],
}

/** One advisory with the shape a declared family carries. */
const diagnostics = new LspDiagnostics({
  path: RESULT_PATH,
  version: 7,
  server: 'ts',
  diagnostics: [],
})

/** The one target every call in this file addresses. */
const TARGET: ResolvedTarget = { kind: 'workspace', node: 'alpha', workspace: 'proj' }

/**
 * The real flat specs, composed from the catalog exactly as the plugin does.
 *
 * The stages are pinned rather than resolved: these tests are about an advisory
 * riding one call's result, and the target the plugin would have resolved is
 * already the one every offer names. Composition still runs the catalog's own
 * adapter/required-name checks, so a drifted catalog fails here too.
 */
const SPECS = createContractTools(
  CONTRACTS.filter((contract) => !contract.adapter.startsWith('subagent.')),
  { resolveTarget: () => TARGET, authorizeTarget: () => TARGET },
  OPERATIONS,
)

/** The real tools, by name. */
function spec(name: string): ToolSpec {
  const found = SPECS.find((candidate) => candidate.name === name)
  if (found === undefined) throw new Error(`no ${name} tool`)
  return found
}

/**
 * A context the real `write` runs on: it reads the access policy, the binding table and
 * the filesystem source, and nothing else.
 */
function writeContext(produced: Produced, advice?: AdviceSeam): ToolContext {
  const answer = async (): Promise<Produced> => produced
  return {
    agentId: 'agent-1',
    signal: new AbortController().signal,
    log: () => {},
    bindings: {
      nodesFor: () => ['alpha'],
      root: () => ROOT,
    },
    fs: {
      read: answer,
      write: answer,
      edit: answer,
      delete: answer,
      glob: answer,
      grep: answer,
    },
    ...(advice === undefined ? {} : { advice }),
  } as unknown as ToolContext
}

/** The offer the core records for this mutation. */
function mutationOffer(): AdviceSeam['offers'][number] {
  return {
    tool: 'write',
    node: 'alpha',
    nodeId: 'n1',
    workspace: 'proj',
    path: RESULT_PATH,
    workspacePath: 'main.rs',
    trigger: 'mutation',
    // The node's own receipt: this document was queued for `ts` at version 7.
    lsp: [{ server: 'ts', version: 7 }],
  }
}

/** The logger every advice provider in this file is built with. */
const log = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
} as unknown as Logger

/** A link that refuses every request, which is how a gone node answers. */
const goneLink: RemoteLink = {
  async request() {
    throw new Error('node is gone')
  },
}

const writeArgs = { path: 'main.rs', content: 'fn main() {}\n' }

/**
 * Advice rides the result the tool returns, and never changes it.
 *
 * The adapter is where a call's recorded facts meet the canonical outcome, so
 * this is the only place that can show three properties at once: the value and
 * content are exactly what the tool produced, the advisory is attached to the
 * same result, and a provider that fails or overruns its budget is invisible to
 * the tool. The tool used here is the real `write`, so the path a model calls is
 * the path these assertions cover.
 */
describe('advice at the result exit', () => {
  it('attaches the advisory beside an unchanged value', async () => {
    const value = { path: RESULT_PATH, operation: 'created', version: 'v1', workspace: 'proj' }
    const seen: AdviceInput[] = []
    const provider: AdviceProvider = {
      async collect(input: AdviceInput) {
        seen.push(input)
        return [new LspConfig({ text: 'LSP CONFIG EXAMPLE', data })]
      },
    }
    const contextFor: ContextFor = () =>
      writeContext({ value, text: `wrote ${RESULT_PATH}` }, { provider, offers: [mutationOffer()] })

    const tool = toDshTool(spec('write'), contextFor, () => {})
    const outcome = (await tool.execute(writeArgs, exec)) as {
      value: unknown
      content: unknown
      advisories: unknown
    }

    expect(outcome.value).toEqual(value)
    // The sentence and the structured half come from the same advisory: the model
    // reads the text, the caller reads `advisories`.
    expect(outcome.content).toEqual([
      { type: 'text', text: `wrote ${RESULT_PATH}` },
      { type: 'text', text: '\n\nLSP CONFIG EXAMPLE' },
    ])
    expect(outcome.advisories).toEqual([
      {
        kind: 'lsp-config',
        fields: {
          node: 'alpha',
          workspace: 'proj',
          path: '.lsp.json',
          mode: 'create-file',
          missing: ['rust-analyzer'],
          example: [
            {
              groups: ['rust-analyzer'],
              servers: ['rust-analyzer'],
              text: '{"servers":{"rust-analyzer":{"command":"rust-analyzer"}}}',
            },
          ],
        },
      },
    ])
    // The provider is asked with the call's own facts and a budget.
    expect(seen).toEqual([
      {
        ...mutationOffer(),
        agentId: 'agent-1',
        signal: expect.any(AbortSignal),
        deadlineMs: ADVICE_DEADLINE_MS,
      },
    ])
  })

  it('orders the advisories it appends by their own order', async () => {
    const provider: AdviceProvider = {
      async collect() {
        // The contract carries only the families it declares, and their own
        // order decides placement: config (10) is collected before diagnostics
        // (5) here on purpose.
        return [new LspConfig({ text: 'LSP CONFIG EXAMPLE', data }), diagnostics]
      },
    }
    const contextFor: ContextFor = () =>
      writeContext({ value: { path: RESULT_PATH } }, { provider, offers: [mutationOffer()] })

    const tool = toDshTool(spec('write'), contextFor, () => {})
    const outcome = (await tool.execute(writeArgs, exec)) as {
      advisories: readonly { readonly kind: string }[]
    }

    expect(outcome.advisories.map((advisory) => advisory.kind)).toEqual([
      'lsp-diagnostics',
      'lsp-config',
    ])
  })

  it('keeps the tool successful when the provider rejects', async () => {
    const logged: string[] = []
    const provider: AdviceProvider = {
      async collect() {
        throw new Error('provider exploded')
      },
    }
    const contextFor: ContextFor = () =>
      writeContext(
        { value: { path: RESULT_PATH }, text: 'wrote it' },
        { provider, offers: [mutationOffer()] },
      )

    const tool = toDshTool(spec('write'), contextFor, (message) => logged.push(message))
    const outcome = (await tool.execute(writeArgs, exec)) as {
      value: unknown
      advisories: unknown
      isError: boolean
    }

    expect(outcome.value).toEqual({ path: RESULT_PATH })
    expect(outcome.advisories).toEqual([])
    expect(outcome.isError).toBe(false)
    expect(logged.join('\n')).toContain('provider exploded')
  })

  it('returns without the advice when the provider overruns its budget', async () => {
    vi.useFakeTimers()
    try {
      const provider: AdviceProvider = {
        collect: () => Promise.withResolvers<readonly Advisory[]>().promise,
      }
      const contextFor: ContextFor = () =>
        writeContext({ value: { path: RESULT_PATH } }, { provider, offers: [mutationOffer()] })
      const tool = toDshTool(spec('write'), contextFor, () => {})

      const pending = tool.execute(writeArgs, exec)
      await vi.advanceTimersByTimeAsync(ADVICE_DEADLINE_MS)
      const outcome = (await pending) as {
        value: unknown
        advisories: unknown
      }

      expect(outcome.value).toEqual({ path: RESULT_PATH })
      expect(outcome.advisories).toEqual([])
    } finally {
      vi.useRealTimers()
    }
  })

  it('asks nothing for a tool whose result never carries advice', async () => {
    const calls: AdviceInput[] = []
    const provider: AdviceProvider = {
      async collect(input: AdviceInput) {
        calls.push(input)
        return [new LspConfig({ text: 'LSP CONFIG EXAMPLE', data })]
      },
    }
    const contextFor: ContextFor = () =>
      writeContext(
        { value: { entries: [] }, text: 'entries' },
        { provider, offers: [mutationOffer()] },
      )

    const tool = toDshTool(spec('read'), contextFor, () => {})
    const outcome = (await tool.execute({ path: '.' }, exec)) as {
      advisories: unknown
    }

    expect(calls).toHaveLength(0)
    expect(outcome.advisories).toEqual([])
  })

  it('keeps today’s result when no provider is mounted', async () => {
    const contextFor: ContextFor = () => writeContext({ value: { path: RESULT_PATH } })

    const tool = toDshTool(spec('write'), contextFor, () => {})
    const outcome = (await tool.execute(writeArgs, exec)) as {
      value: unknown
      content: unknown
      advisories: unknown
    }

    expect(outcome.value).toEqual({ path: RESULT_PATH })
    expect(outcome.content).toEqual([])
    expect(outcome.advisories).toEqual([])
  })

  it('places the mutation diagnostics ahead of the configuration suggestion', async () => {
    // The provider hands them back in the other order on purpose: the advisory's
    // own order decides where it sits, never the order it was collected in.
    const provider: AdviceProvider = {
      async collect() {
        return [
          new LspConfig({ text: 'LSP CONFIG EXAMPLE', data }),
          new LspDiagnostics({
            path: RESULT_PATH,
            version: 7,
            server: 'ts',
            diagnostics: [
              {
                severity: 1,
                level: 'error',
                range: { start: { line: 0, character: 0 }, end: { line: 0, character: 4 } },
                message: 'cannot find name',
              },
            ],
          }),
        ]
      },
    }
    const contextFor: ContextFor = () =>
      writeContext(
        { value: { path: RESULT_PATH }, text: 'wrote it' },
        { provider, offers: [mutationOffer()] },
      )

    const tool = toDshTool(spec('write'), contextFor, () => {})
    const outcome = (await tool.execute(writeArgs, exec)) as {
      value: unknown
      content: readonly { readonly type: string; readonly text?: string }[]
      advisories: readonly { readonly kind: string }[]
    }

    expect(outcome.value).toEqual({ path: RESULT_PATH })
    expect(outcome.advisories.map((advisory) => advisory.kind)).toEqual([
      'lsp-diagnostics',
      'lsp-config',
    ])
    // The sentence order follows the same decision as the structured order.
    expect(outcome.content.map((part) => part.text)).toEqual([
      'wrote it',
      expect.stringContaining('LSP DIAGNOSTICS'),
      '\n\nLSP CONFIG EXAMPLE',
    ])
  })

  it('keeps answered diagnostics when another server spends the advice budget', async () => {
    vi.useFakeTimers()
    try {
      const link: RemoteLink = {
        async request<Result = unknown>(method: string, params: unknown): Promise<Result> {
          if (method !== 'lsp.diagnostics') throw new Error(`unexpected ${method}`)
          const server =
            typeof params === 'object' && params !== null && 'server' in params
              ? params.server
              : undefined
          if (server !== 'ts') return Promise.withResolvers<never>().promise
          return {
            workspace: 'proj',
            path: RESULT_PATH,
            version: 7,
            servers: [
              {
                server: 'ts',
                diagnostics: [
                  {
                    range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
                    severity: 1,
                    message: 'answered',
                  },
                ],
              },
            ],
          } as Result
        },
      }
      const provider = new LspDiagnosticsAdvice({ link: () => link, log })
      const value = { path: RESULT_PATH, version: 'v1', workspace: 'proj' }
      const offer: AdviceSeam['offers'][number] = {
        ...mutationOffer(),
        lsp: [
          { server: 'ts', version: 7 },
          { server: 'slow', version: 7 },
        ],
      }
      const contextFor: ContextFor = () =>
        writeContext({ value, text: `wrote ${RESULT_PATH}` }, { provider, offers: [offer] })
      const tool = toDshTool(spec('write'), contextFor, () => {})
      const pending = tool.execute(writeArgs, exec)
      await vi.advanceTimersByTimeAsync(0)
      await vi.advanceTimersByTimeAsync(ADVICE_DEADLINE_MS)

      const outcome = (await pending) as {
        value: unknown
        advisories: readonly { readonly kind: string; readonly fields: unknown }[]
        isError: boolean
      }

      expect(outcome.value).toEqual(value)
      expect(outcome.isError).toBe(false)
      expect(outcome.advisories).toHaveLength(1)
      expect(outcome.advisories[0]?.kind).toBe('lsp-diagnostics')
      expect(outcome.advisories[0]?.fields).toMatchObject({
        path: RESULT_PATH,
        version: 7,
        server: 'ts',
      })
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps the write successful when the diagnostics advice cannot reach the node', async () => {
    const provider = new LspDiagnosticsAdvice({ link: () => goneLink, log })
    const value = { path: RESULT_PATH, version: 'v1', workspace: 'proj' }
    const contextFor: ContextFor = () =>
      writeContext({ value, text: `wrote ${RESULT_PATH}` }, { provider, offers: [mutationOffer()] })

    const tool = toDshTool(spec('write'), contextFor, () => {})
    const outcome = (await tool.execute(writeArgs, exec)) as {
      value: unknown
      content: unknown
      advisories: unknown
      isError: boolean
    }

    expect(outcome.value).toEqual(value)
    expect(outcome.content).toEqual([{ type: 'text', text: `wrote ${RESULT_PATH}` }])
    expect(outcome.advisories).toEqual([])
    expect(outcome.isError).toBe(false)
  })

  it('never asks for diagnostics on delete', async () => {
    const calls: AdviceInput[] = []
    const provider: AdviceProvider = {
      async collect(input: AdviceInput) {
        calls.push(input)
        return [
          new LspDiagnostics({
            path: RESULT_PATH,
            version: 7,
            server: 'ts',
            diagnostics: [
              {
                severity: 1,
                level: 'error',
                range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
                message: 'never delivered',
              },
            ],
          }),
        ]
      },
    }
    const contextFor: ContextFor = () =>
      writeContext(
        { value: { path: RESULT_PATH, count: 1 }, text: `deleted 1 entries under ${RESULT_PATH}` },
        { provider, offers: [mutationOffer()] },
      )

    const tool = toDshTool(spec('delete'), contextFor, () => {})
    const outcome = (await tool.execute({ path: 'main.rs' }, exec)) as {
      advisories: unknown
      isError: boolean
    }

    // A removed document has no version to diagnose, so no advisory family is
    // declared for `delete` and the provider is never consulted.
    expect(calls).toHaveLength(0)
    expect(outcome.advisories).toEqual([])
    expect(outcome.isError).toBe(false)
  })
})
