import { describe, expect, it, vi } from 'vitest'

import { toDshTool } from '#dsh-grimoire/adapter/tool'

import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import type {
  AdviceOffer,
  AdviceProvider,
  AdviceSeam,
  Advisory,
  Json,
  Produced,
  ToolAdvisory,
  ToolContract,
  ToolContext,
  ToolSpec,
} from 'arcanist'

import type { ContextFor } from '#dsh-grimoire/adapter/tool'

const offer: AdviceOffer = {
  tool: 'workspace',
  node: 'alpha',
  nodeId: 'node-1',
  workspace: 'proj',
  trigger: 'mutation',
}

/* oxlint-disable typescript/no-unsafe-type-assertion -- only the registry can mint the branded execution token. */
const exec = {
  signal: new AbortController().signal,
  agent: { id: 'agent-1' },
} as unknown as ToolRunContext
/* oxlint-enable typescript/no-unsafe-type-assertion */

function note(kind: string, order: number): Advisory {
  return {
    kind,
    order,
    render: () => `${kind} text`,
    fields: () => ({ kind }),
  }
}

function declared(kind: string, delivery: 'sync' | 'async'): ToolAdvisory {
  return {
    kind,
    delivery,
    occurrence: 'conditional',
    trigger: 'test',
    condition: 'test',
    carries: 'retry_matches',
    wakeIdle: false,
  }
}

function contract(name: string, advisories: readonly ToolAdvisory[]): ToolContract {
  return {
    name,
    description: `${name} description`,
    adapter: name,
    execution: 'sync',
    executionParameter: null,
    interruptible: false,
    resultable: false,
    nextSelectable: false,
    parameters: { type: 'object', additionalProperties: false, properties: {}, required: [] },
    advisories,
    targetKinds: [],
    selectorProfiles: [],
  }
}

function spec(
  name: string,
  options: { contract?: ToolContract; produced?: Produced } = {},
): ToolSpec {
  const produced = options.produced ?? { value: {}, text: 'body' }
  return {
    name,
    description: name,
    parameters: { type: 'object', properties: {} },
    ...(options.contract === undefined ? {} : { contract: options.contract }),
    execute: async () => produced,
  }
}

function contextFor(advice: AdviceSeam): ContextFor {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- this tool reads only the advice seam.
  return () => ({ advice }) as unknown as ToolContext
}

function seam(provider: AdviceProvider): AdviceSeam {
  return { provider, offers: [offer] }
}

interface Canonical {
  readonly content: readonly { readonly type: string; readonly text?: string }[]
  readonly advisories: readonly { readonly kind: string; readonly fields: Json }[]
}

async function run(tool: ToolSpec, collect: AdviceProvider['collect']): Promise<Canonical> {
  const definition = toDshTool(tool, contextFor(seam({ collect })), () => {})
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- assertions below validate the two canonical fields this test reads.
  return (await definition.execute({}, exec)) as Canonical
}

describe('advice eligibility', () => {
  it('keeps the legacy table for a spec without a contract', async () => {
    const provider = vi.fn(async () => [note('lsp-config', 10)])

    const canonical = await run(spec('workspace'), provider)

    expect(provider).toHaveBeenCalledTimes(1)
    expect(canonical.advisories.map((advisory) => advisory.kind)).toEqual(['lsp-config'])
  })

  it('keeps the legacy table closed for an unlisted name without a contract', async () => {
    const provider = vi.fn(async () => [note('lsp-config', 10)])

    const canonical = await run(spec('read'), provider)

    expect(provider).not.toHaveBeenCalled()
    expect(canonical.advisories).toEqual([])
  })

  it('collects when the contract declares a sync advisory, whatever the name', async () => {
    const provider = vi.fn(async () => [note('retry', 10)])

    const canonical = await run(
      spec('read', { contract: contract('read', [declared('retry', 'sync')]) }),
      provider,
    )

    expect(provider).toHaveBeenCalledTimes(1)
    expect(canonical.advisories.map((advisory) => advisory.kind)).toEqual(['retry'])
  })

  it('collects nothing when the contract declares only async advice', async () => {
    const provider = vi.fn(async () => [note('lsp-config', 10)])

    const canonical = await run(
      spec('workspace', { contract: contract('workspace', [declared('lsp-config', 'async')]) }),
      provider,
    )

    expect(provider).not.toHaveBeenCalled()
    expect(canonical.advisories).toEqual([])
  })

  it('drops a collected kind the contract does not declare as sync', async () => {
    const provider = vi.fn(async () => [note('lsp-config', 10), note('retry', 5)])

    const canonical = await run(
      spec('edit', { contract: contract('edit', [declared('lsp-config', 'sync')]) }),
      provider,
    )

    expect(canonical.advisories.map((advisory) => advisory.kind)).toEqual(['lsp-config'])
  })

  it('orders produced and collected advice together by order', async () => {
    const provider = vi.fn(async () => [note('retry', 10)])
    const produced: Produced = {
      value: {},
      text: 'body',
      advisories: [note('lsp-config', 20)],
    }

    const canonical = await run(
      spec('edit', {
        contract: contract('edit', [declared('retry', 'sync'), declared('lsp-config', 'sync')]),
        produced,
      }),
      provider,
    )

    expect(canonical.content).toEqual([
      { type: 'text', text: 'body' },
      { type: 'text', text: '\n\nretry text' },
      { type: 'text', text: '\n\nlsp-config text' },
    ])
    expect(canonical.advisories.map((advisory) => advisory.kind)).toEqual(['retry', 'lsp-config'])
  })
})
