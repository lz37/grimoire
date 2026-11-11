import { ADVICE_DEADLINE_MS, LspConfig, createTools } from 'arcanist'
import { describe, expect, it, vi } from 'vitest'

import { toDshTool } from '#dsh-grimoire/adapter/tool'

import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import type {
  AdviceInput,
  AdviceProvider,
  AdviceSeam,
  Advisory,
  Json,
  LspConfigData,
  Produced,
  ToolContext,
  ToolSpec,
} from 'arcanist'

import type { ContextFor } from '#dsh-grimoire/adapter/tool'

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

/** One advisory of another family, for the ordering assertion. */
class Note implements Advisory {
  readonly kind: string
  readonly order: number

  constructor(kind: string, order: number) {
    this.kind = kind
    this.order = order
  }

  render(): string {
    return this.kind
  }

  fields(): Json {
    return { kind: this.kind }
  }
}

/** The real tools, by name. */
function spec(name: string): ToolSpec {
  const found = createTools().find((candidate) => candidate.name === name)
  if (found === undefined) throw new Error(`no ${name} tool`)
  return found
}

/**
 * A context the real `write` runs on: it reads the anchor, the binding table and
 * the filesystem source, and nothing else.
 */
function writeContext(produced: Produced, advice?: AdviceSeam): ToolContext {
  const answer = async (): Promise<Produced> => produced
  return {
    agentId: 'agent-1',
    signal: new AbortController().signal,
    log: () => {},
    anchor: { node: 'alpha', workspace: 'proj' },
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
    trigger: 'mutation',
  }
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
      { type: 'text', text: 'LSP CONFIG EXAMPLE' },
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
        return [new LspConfig({ text: 'LSP CONFIG EXAMPLE', data }), new Note('note', 1)]
      },
    }
    const contextFor: ContextFor = () =>
      writeContext({ value: { path: RESULT_PATH } }, { provider, offers: [mutationOffer()] })

    const tool = toDshTool(spec('write'), contextFor, () => {})
    const outcome = (await tool.execute(writeArgs, exec)) as {
      advisories: readonly { readonly kind: string }[]
    }

    expect(outcome.advisories.map((advisory) => advisory.kind)).toEqual(['note', 'lsp-config'])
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
})
