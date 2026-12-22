import { CONTRACTS, evaluateTarget, MemoryAgentAccessStore, parseTarget } from 'arcanist'
import { describe, expect, it, vi } from 'vitest'

import { ActivationLedger, ActivationTable } from '#dsh-grimoire/host/activation'
import { createSubagentTool } from '#dsh-grimoire/host/subagent'
import { createWaitPort, HostBroker } from '#dsh-grimoire/host/wait'

import type { UserMessage } from '@deepseek-ai/dsh-llm'
import type { SubagentActivationSpec, SubagentResult } from '@deepseek-ai/dsh-subagent'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { SigilHub } from 'sigil'

import type { SubagentParent } from '#dsh-grimoire/host/subagent'

interface FakeParent extends SubagentParent {
  readonly injected: UserMessage[]
  readonly wakes: UserMessage[]
  status: 'idle' | 'running'
}

function fakeParent(id: string, status: 'idle' | 'running' = 'idle'): FakeParent {
  const injected: UserMessage[] = []
  const wakes: UserMessage[] = []
  return {
    id,
    status,
    session: { id },
    injected,
    wakes,
    inject(message) {
      injected.push(message)
    },
    followup(message) {
      wakes.push(message)
    },
  }
}

/** The body reads only the calling Agent and the cancellation signal. */
function execFor(parent: FakeParent, signal: AbortSignal): ToolRunContext {
  return { agent: parent, signal } as unknown as ToolRunContext
}

interface Harness {
  readonly tool: ReturnType<typeof createSubagentTool>
  readonly access: MemoryAgentAccessStore
  readonly ledger: ActivationLedger
  readonly broker: HostBroker
  readonly starts: SubagentActivationSpec[]
  resolve(result: SubagentResult): void
  reject(error: unknown): void
  setParent(parent: FakeParent | undefined): void
}

function harness(options: {
  readonly parent: FakeParent
  readonly failingStart?: Error
  readonly locate?: (
    name: string,
  ) =>
    | { readonly kind: 'unique'; readonly node: string; readonly path: string }
    | { readonly kind: 'unknown' }
}): Harness {
  const access = new MemoryAgentAccessStore()
  const ledger = new ActivationLedger()
  const broker = new HostBroker()
  const starts: SubagentActivationSpec[] = []
  const deferred = Promise.withResolvers<SubagentResult>()
  let agent: FakeParent | undefined = options.parent

  const tool = createSubagentTool({
    service: () => ({
      async startActivation(spec) {
        starts.push(spec)
        if (options.failingStart !== undefined) throw options.failingStart
        const childId = spec.childId
        if (childId === undefined) throw new Error('the wrapper must reserve a child id')
        return {
          childId,
          name: String(childId),
          result: deferred.promise,
          dispose: async () => {},
        }
      },
    }),
    agents: {
      // The wrapper looks the parent up by its durable id, then requires the
      // exact instance it started under.
      get: (id) => (id === options.parent.id ? agent : undefined),
    },
    access,
    ledger,
    activations: new ActivationTable(),
    broker,
    ...(options.locate === undefined ? {} : { locateWorkspace: options.locate }),
    log: () => {},
  })

  return {
    tool,
    access,
    ledger,
    broker,
    starts,
    resolve: deferred.resolve,
    reject: deferred.reject,
    setParent: (parent) => {
      agent = parent
    },
  }
}

const ARGS = { description: 'read the docs', prompt: 'do the task', permissions: {} }

describe('subagent wrapper: schema', () => {
  it('uses the declared catalog name, description, and parameter schema', () => {
    const h = harness({ parent: fakeParent('parent') })

    const contract = CONTRACTS.find(({ adapter }) => adapter === 'subagent.start')
    expect(h.tool.name).toBe(contract?.name)
    expect(h.tool.description).toBe(contract?.description)
    expect(h.tool.parameters).toMatchObject({
      required: contract?.parameters.required,
      properties: {
        default_target: contract?.parameters.properties.default_target,
        permissions: {
          type: 'object',
          additionalProperties: false,
          properties: {
            allow: { type: 'array', items: { type: 'string' } },
            deny: { type: 'array', items: { type: 'string' } },
          },
        },
      },
    })
  })
})

describe('subagent wrapper: policy', () => {
  it('refuses child permissions that exceed the parent before any startup', async () => {
    const parent = fakeParent('parent')
    const h = harness({ parent })
    await h.access.registerManaged('parent', {
      permissions: { allow: [parseTarget('node:alpha')] },
    })

    await expect(
      h.tool.execute(
        {
          ...ARGS,
          permissions: { allow: ['node:beta'] },
        },
        execFor(parent, new AbortController().signal),
      ),
    ).rejects.toMatchObject({ code: 'target_denied' })
    expect(h.starts).toHaveLength(0)
  })

  it('keeps omitted allow, empty allow, and a narrowed subset distinct', async () => {
    const parent = fakeParent('parent')
    const h = harness({ parent })
    const signal = new AbortController().signal

    await h.access.registerManaged('parent', { permissions: {} })
    const unrestricted = (await h.tool.execute(
      { ...ARGS, permissions: {} },
      execFor(parent, signal),
    )) as { subagentId: string }
    const unrestrictedPolicy = h.access.get(unrestricted.subagentId)?.permissions ?? {}
    expect(unrestrictedPolicy).toEqual({})
    expect(evaluateTarget(unrestrictedPolicy, parseTarget('node:alpha'))).toBe('allow')

    await h.access.registerManaged('parent', {
      permissions: { allow: [parseTarget('node:alpha')] },
    })
    await expect(
      h.tool.execute({ ...ARGS, permissions: {} }, execFor(parent, signal)),
    ).rejects.toMatchObject({ code: 'target_denied' })
    expect(h.starts).toHaveLength(1)

    const emptyAllow = (await h.tool.execute(
      { ...ARGS, permissions: { allow: [] } },
      execFor(parent, signal),
    )) as { subagentId: string }
    const emptyPolicy = h.access.get(emptyAllow.subagentId)?.permissions ?? {}
    expect(emptyPolicy).toEqual({ allow: [] })
    expect(evaluateTarget(emptyPolicy, parseTarget('node:alpha'))).toBe('deny')

    const narrowed = (await h.tool.execute(
      { ...ARGS, permissions: { allow: ['node:alpha'] } },
      execFor(parent, signal),
    )) as { subagentId: string }
    const narrowedPolicy = h.access.get(narrowed.subagentId)?.permissions ?? {}
    expect(narrowedPolicy).toEqual({ allow: [parseTarget('node:alpha')] })
    expect(evaluateTarget(narrowedPolicy, parseTarget('node:alpha'))).toBe('allow')
    expect(evaluateTarget(narrowedPolicy, parseTarget('node:beta'))).toBe('deny')
  })

  it('refuses a default target the child policy does not allow', async () => {
    const parent = fakeParent('parent')
    const h = harness({ parent })
    await h.access.registerManaged('parent', { permissions: {} })

    await expect(
      h.tool.execute(
        {
          ...ARGS,
          default_target: 'node:alpha',
          permissions: { deny: ['node:alpha'] },
        },
        execFor(parent, new AbortController().signal),
      ),
    ).rejects.toMatchObject({ code: 'target_denied' })
    expect(h.starts).toHaveLength(0)
  })

  it('resolves a workspace default target against the node-scoped permission', async () => {
    const parent = fakeParent('parent')
    const h = harness({
      parent,
      locate: () => ({ kind: 'unique', node: 'alpha', path: '/srv/proj' }),
    })
    await h.access.registerManaged('parent', {
      permissions: { allow: [parseTarget('node:alpha')] },
    })

    const started = (await h.tool.execute(
      {
        ...ARGS,
        default_target: 'ws:proj',
        permissions: { allow: ['node:alpha'] },
      },
      execFor(parent, new AbortController().signal),
    )) as { subagentId: string }

    expect(started.subagentId).toMatch(/^session-/u)
    expect(h.starts[0]?.childId).toBe(started.subagentId)
    expect(h.access.get(started.subagentId)?.defaultTarget).toEqual(parseTarget('ws:proj'))
  })

  it('registers the child policy before startup and removes it on a failed start', async () => {
    const parent = fakeParent('parent')
    const h = harness({ parent, failingStart: new Error('provider unavailable') })
    await h.access.registerManaged('parent', { permissions: {} })

    await expect(
      h.tool.execute({ ...ARGS }, execFor(parent, new AbortController().signal)),
    ).rejects.toThrow('provider unavailable')

    expect(h.starts).toHaveLength(1)
    const childId = h.starts[0]?.childId
    expect(childId).toBeDefined()
    expect(h.access.get(String(childId))).toBeUndefined()
    expect(h.ledger.get(String(childId))).toBeUndefined()
  })
})

describe('subagent wrapper: completion', () => {
  it('wakes an idle parent exactly once with the complete final text', async () => {
    const parent = fakeParent('parent', 'idle')
    const h = harness({ parent })
    await h.access.registerManaged('parent', { permissions: {} })
    const announcements: number[] = []
    h.broker.onAnnounce('parent', () => announcements.push(1))

    const started = (await h.tool.execute(
      { ...ARGS, prompt: 'summarise the module' },
      execFor(parent, new AbortController().signal),
    )) as { subagentId: string }
    expect(h.starts[0]).toMatchObject({
      delivery: 'caller',
      provider: 'spawn',
      childId: started.subagentId,
      parent,
      prompt: [{ type: 'text', text: 'summarise the module' }],
    })

    h.resolve({
      output: [
        { type: 'text', text: 'the module does two things' },
        { type: 'text', text: 'and nothing else' },
      ],
      stopReason: 'completed',
    })
    await vi.waitFor(() => expect(parent.wakes).toHaveLength(1))

    const text = (parent.wakes[0]?.content ?? [])
      .map((block) => (block.type === 'text' ? block.text : ''))
      .join('\n')
    expect(text).toContain(`[subagent finished] subagent ${started.subagentId}`)
    expect(text).toContain('the module does two things')
    expect(text).toContain('and nothing else')
    expect(parent.injected).toHaveLength(0)
    expect(h.ledger.get(started.subagentId)).toMatchObject({
      status: 'completed',
      stopReason: 'completed',
      delivered: true,
    })
    expect(announcements).toHaveLength(1)

    // A wait reads the same row and never delivers the completion again.
    const port = createWaitPort({
      hub: {
        async request<Result = unknown>(): Promise<Result> {
          throw new Error('no node is addressed by a subagent wait')
        },
      } satisfies Pick<SigilHub, 'request'>,
      ledger: h.ledger,
      broker: h.broker,
    })
    const waited = await port.settle({
      agentId: 'parent',
      jobs: [],
      subagents: [started.subagentId],
      mode: 'any',
      timeoutMs: 1000,
      signal: new AbortController().signal,
    })
    expect(waited.outcome).toBe('ready')
    expect(waited.subagents).toEqual([
      { id: started.subagentId, status: 'completed', stopReason: 'completed' },
    ])
    expect(parent.wakes).toHaveLength(1)
    expect(parent.injected).toHaveLength(0)
  })

  it('delivers a failure diagnostic and does not start a second turn for a busy parent', async () => {
    const parent = fakeParent('parent', 'running')
    const h = harness({ parent })
    await h.access.registerManaged('parent', { permissions: {} })

    const started = (await h.tool.execute(
      { ...ARGS },
      execFor(parent, new AbortController().signal),
    )) as { subagentId: string }

    h.resolve({ output: [], stopReason: 'error', diagnostic: 'the child lost its provider' })
    await vi.waitFor(() => expect(parent.injected).toHaveLength(1))

    const text = (parent.injected[0]?.content ?? [])
      .map((block) => (block.type === 'text' ? block.text : ''))
      .join('\n')
    expect(text).toContain(`[subagent finished] subagent ${started.subagentId}`)
    expect(text).toContain('the child lost its provider')
    expect(parent.wakes).toHaveLength(0)
    expect(h.ledger.get(started.subagentId)?.status).toBe('failed')
  })

  it('does not resurrect a disposed parent or deliver into its reused id', async () => {
    const parent = fakeParent('parent', 'idle')
    const h = harness({ parent })
    await h.access.registerManaged('parent', { permissions: {} })
    const started = (await h.tool.execute(
      { ...ARGS },
      execFor(parent, new AbortController().signal),
    )) as { subagentId: string }

    h.ledger.removeParent('parent')
    h.setParent(undefined)
    const reused = fakeParent('parent', 'idle')
    h.setParent(reused)

    h.resolve({ output: [{ type: 'text', text: 'late answer' }], stopReason: 'completed' })
    await vi.waitFor(() => expect(h.ledger.get(started.subagentId)).toBeUndefined())

    expect(reused.wakes).toHaveLength(0)
    expect(reused.injected).toHaveLength(0)
    expect(parent.wakes).toHaveLength(0)
  })
})
