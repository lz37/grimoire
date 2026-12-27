import {
  ActivationLedger,
  CONTRACTS,
  evaluateTarget,
  MemoryAgentAccessStore,
  parseTarget,
} from 'arcanist'
import { describe, expect, it } from 'vitest'

import { createSubagentTool } from '#dsh-grimoire/host/subagent'
import { createWaitPort, HostBroker } from '#dsh-grimoire/host/wait'

import { runWaitTool } from './wait-fixture.js'

import type { UserMessage } from '@deepseek-ai/dsh-llm'
import type { SubagentActivationSpec, SubagentResult } from '@deepseek-ai/dsh-subagent'
import type { ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { AgentAccess, WorkspaceLocation } from 'arcanist'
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
  readonly tool: ToolDefinition
  readonly access: MemoryAgentAccessStore
  readonly ledger: ActivationLedger
  readonly broker: HostBroker
  readonly starts: SubagentActivationSpec[]
  resolve(result: SubagentResult): Promise<void>
  reject(error: unknown): Promise<void>
  setParent(parent: FakeParent | undefined): void
}

function harness(options: {
  readonly parent: FakeParent
  readonly failingStart?: Error
  readonly locate?: (name: string) => WorkspaceLocation
  readonly onStart?: (id: string, policy: AgentAccess | undefined) => void | Promise<void>
}): Harness {
  const access = new MemoryAgentAccessStore()
  const ledger = new ActivationLedger()
  const broker = new HostBroker()
  const starts: SubagentActivationSpec[] = []
  const deferred = Promise.withResolvers<SubagentResult>()
  const agents = new Map([[options.parent.id, options.parent]])

  const tool = createSubagentTool({
    service: () => ({
      async startActivation(spec) {
        starts.push(spec)
        const childId = spec.childId
        if (childId === undefined) throw new Error('the wrapper must reserve a child id')
        await options.onStart?.(childId, access.get(childId))
        if (options.failingStart !== undefined) throw options.failingStart
        return {
          childId,
          name: String(childId),
          result: deferred.promise,
          dispose: async () => {},
        }
      },
    }),
    agents,
    access,
    admit: (childId) => ({
      isOpen: () => true,
      write: (policy) => access.registerManaged(childId, policy),
      dispatched: () => {},
      rollback: () => access.remove(childId),
      close: () => Promise.resolve(),
    }),
    ledger,
    broker,
    locateWorkspace: options.locate ?? (() => ({ kind: 'unknown' })),
    log: () => {},
  })

  return {
    tool,
    access,
    ledger,
    broker,
    starts,
    async resolve(result) {
      deferred.resolve(result)
      await deferred.promise
      // The adapter projects a dsh result before the core observes settlement.
      await Promise.resolve()
    },
    async reject(error) {
      deferred.reject(error)
      await deferred.promise.catch(() => undefined)
      await Promise.resolve()
    },
    setParent(parent) {
      if (parent === undefined) agents.delete(options.parent.id)
      else agents.set(parent.id, parent)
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
  it('refuses a live parent without a durable or root access record', async () => {
    const parent = fakeParent('parent')
    const h = harness({ parent })
    await expect(
      h.tool.execute(ARGS, execFor(parent, new AbortController().signal)),
    ).rejects.toMatchObject({ code: 'target_denied', data: { reason: 'agent_record_missing' } })
    expect(h.starts).toEqual([])
  })

  it('does not borrow the access record of a replacement parent', async () => {
    const parent = fakeParent('parent')
    const h = harness({ parent })
    h.access.registerRoot(parent.id)
    h.setParent(fakeParent(parent.id))
    await expect(
      h.tool.execute(ARGS, execFor(parent, new AbortController().signal)),
    ).rejects.toMatchObject({ code: 'target_denied' })
    expect(h.starts).toEqual([])
  })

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

  it('rejects a result address as an execution default before startup', async () => {
    const parent = fakeParent('parent')
    const h = harness({ parent })
    h.access.registerRoot(parent.id)
    await expect(
      h.tool.execute(
        { ...ARGS, default_target: 'result' },
        execFor(parent, new AbortController().signal),
      ),
    ).rejects.toMatchObject({ code: 'target_invalid' })
    expect(h.starts).toEqual([])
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

  it('lets startup observe only the assigned policy, then removes it on a failed start', async () => {
    const parent = fakeParent('parent')
    const failure = new Error('provider unavailable')
    const seen: (AgentAccess | undefined)[] = []
    const h = harness({
      parent,
      failingStart: failure,
      onStart: (_id, policy) => {
        seen.push(policy)
      },
    })
    h.access.registerRoot('parent')

    await expect(
      h.tool.execute(
        { ...ARGS, default_target: 'node:alpha', permissions: { allow: ['node:alpha'] } },
        execFor(parent, new AbortController().signal),
      ),
    ).rejects.toBe(failure)
    expect(seen).toEqual([
      {
        permissions: { allow: [parseTarget('node:alpha')] },
        defaultTarget: parseTarget('node:alpha'),
      },
    ])

    expect(h.starts).toHaveLength(1)
    const childId = h.starts[0]?.childId
    expect(childId).toBeDefined()
    expect(h.access.get(String(childId))).toBeUndefined()
    expect(h.ledger.get(String(childId))).toBeUndefined()
  })

  it('enforces the managed parent policy at every level without inheriting a default', async () => {
    const root = fakeParent('parent')
    const h = harness({ parent: root })
    h.access.registerRoot(root.id)
    const signal = new AbortController().signal
    const first = (await h.tool.execute(
      { ...ARGS, default_target: 'node:alpha', permissions: { allow: ['node:alpha'] } },
      execFor(root, signal),
    )) as { subagentId: string }
    const child = fakeParent(first.subagentId)
    h.setParent(child)

    await expect(h.tool.execute(ARGS, execFor(child, signal))).rejects.toMatchObject({
      code: 'target_denied',
      data: { reason: 'permissions_not_subset' },
    })
    expect(h.starts).toHaveLength(1)
    const grandchild = (await h.tool.execute(
      { ...ARGS, permissions: { allow: ['node:alpha'], deny: ['ws:private'] } },
      execFor(child, signal),
    )) as { subagentId: string }
    expect(h.access.get(grandchild.subagentId)).toEqual({
      permissions: { allow: [parseTarget('node:alpha')], deny: [parseTarget('ws:private')] },
    })
  })
})

describe('subagent wrapper: completion', () => {
  it('wakes an idle parent exactly once with the complete final text', async () => {
    const parent = fakeParent('parent', 'idle')
    const h = harness({ parent })
    await h.access.registerManaged('parent', { permissions: {} })
    const announced: (string | undefined)[] = []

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

    h.broker.onAnnounce('parent', () => {
      announced.push(h.ledger.get(started.subagentId)?.status)
    })
    await h.resolve({
      output: [
        { type: 'text', text: 'the module does two things' },
        { type: 'text', text: 'and nothing else' },
      ],
      stopReason: 'completed',
    })
    expect(parent.wakes).toHaveLength(1)
    expect(parent.wakes[0]?.source).toMatchObject({
      kind: 'subagent-settled',
      stopReason: 'completed',
    })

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
    expect(announced).toEqual(['completed'])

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
    const waited = await runWaitTool(port, 'parent', {
      subagents: [started.subagentId],
      mode: 'any',
      timeout: 1000,
    })
    expect(waited.value).toMatchObject({
      outcome: 'ready',
      subagents: [{ id: started.subagentId, status: 'completed', stopReason: 'completed' }],
    })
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

    await h.reject(new Error('the child lost its provider'))
    expect(parent.injected).toHaveLength(1)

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

    await h.resolve({ output: [{ type: 'text', text: 'late answer' }], stopReason: 'completed' })
    expect(h.ledger.get(started.subagentId)).toBeUndefined()

    expect(reused.wakes).toHaveLength(0)
    expect(reused.injected).toHaveLength(0)
    expect(parent.wakes).toHaveLength(0)
  })

  it.each(['dispose', 'unload'] as const)(
    'does not attach a child published after parent %s to another runtime',
    async (edge) => {
      const parent = fakeParent('parent')
      const entered = Promise.withResolvers<string>()
      const publish = Promise.withResolvers<void>()
      const h = harness({
        parent,
        onStart: (id) => {
          entered.resolve(id)
          return publish.promise
        },
      })
      h.access.registerRoot(parent.id)
      const launch = h.tool.execute(ARGS, execFor(parent, new AbortController().signal))
      const id = await entered.promise
      const reused = fakeParent('parent')
      if (edge === 'dispose') {
        h.ledger.removeParent(parent.id)
        h.setParent(reused)
      } else {
        h.ledger.close()
      }
      publish.resolve()
      expect(await launch).toEqual({ subagentId: id })
      await h.resolve({ output: [], stopReason: 'completed' })
      expect(h.ledger.get(id)).toBeUndefined()
      expect(h.access.get(id)).toEqual({ permissions: {} })
      expect(parent.wakes).toEqual([])
      expect(reused.wakes).toEqual([])
    },
  )
})
