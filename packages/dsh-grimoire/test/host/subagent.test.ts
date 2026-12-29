import { Context, getTraceable, symbols } from '@deepseek-ai/cordis'
import { HarnessError } from '@deepseek-ai/dsh-llm'
import { buildSessionHeader, SessionId } from '@deepseek-ai/dsh-session'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { ToolStep } from '@deepseek-ai/dsh-tools/pipeline'
import {
  ActivationLedger,
  CONTRACTS,
  evaluateTarget,
  MemoryAgentAccessStore,
  parseTarget,
} from 'arcanist'
import { describe, expect, it } from 'vitest'

import { createSubagentTools } from '#dsh-grimoire/host/subagent'
import { createWaitPort, HostBroker } from '#dsh-grimoire/host/wait'

import { sessionFixture } from '../support/session.js'

import { runWaitTool } from './wait-fixture.js'

import type { Agent, ModelSelection } from '@deepseek-ai/dsh-agent'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import type {
  SubagentActivationSpec,
  SubagentProvider,
  SubagentResult,
} from '@deepseek-ai/dsh-subagent'
import type { ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { AgentAccess, WorkspaceLocation } from 'arcanist'
import type { SigilHub } from 'sigil'

const tracing = new Context()

interface FakeParent {
  readonly id: string
  readonly session: Agent['session']
  readonly injected: UserMessage[]
  readonly wakes: UserMessage[]
  status: 'idle' | 'running'
  inject(message: UserMessage): void
  followup(message: UserMessage): void
  readonly ctx: unknown
  readonly model: { current(): ModelSelection }
  toolsChanged(): void
}

function discoveryTool(): ToolDefinition {
  return defineTool({
    name: 'list_subagent_models',
    description: 'List authorized models',
    parameters: {},
    output: { schema: { type: 'string' }, render: (_args, text) => [{ type: 'text', text }] },
    execute: () => Promise.resolve('local/child'),
  })
}

function fakeParent(
  id: string,
  status: 'idle' | 'running' = 'idle',
  choices?: {
    readonly discovery: () => ToolDefinition | undefined
    readonly allowed: () => readonly { provider: string; model: string }[] | undefined
    readonly isModelInCatalog?: (provider: string, model: string) => Promise<boolean>
  },
): FakeParent {
  const injected: UserMessage[] = []
  const wakes: UserMessage[] = []
  const changes = new Set<() => void>()
  const llm = { [symbols.tracker]: {}, isModelInCatalog: choices?.isModelInCatalog }
  return {
    id,
    session: sessionFixture(buildSessionHeader(SessionId(id), {})),
    status,
    ctx: {
      on(name: string, listener: () => void) {
        if (name === 'tools/change') changes.add(listener)
        return () => changes.delete(listener)
      },
      get(name: string) {
        if (name === 'subagentModelSelection' && choices) {
          return { allowedRoutes: choices.allowed, defaultRoute: () => undefined }
        }
        if (name === 'llm' && choices?.isModelInCatalog) return getTraceable(tracing, llm)
        return undefined
      },
      tools: {
        get: (name: string) => (name === 'list_subagent_models' ? choices?.discovery() : undefined),
      },
    },
    model: { current: () => ({ provider: 'parent-provider', model: 'parent-model' }) },
    injected,
    wakes,
    inject(message) {
      injected.push(message)
    },
    followup(message) {
      wakes.push(message)
    },
    toolsChanged() {
      for (const change of changes) change()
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
  readonly disposed: string[]
  close(): Promise<void>
  resolve(result: SubagentResult): Promise<void>
  reject(error: unknown): Promise<void>
  setParent(parent: FakeParent | undefined): void
}

const SPAWN_PROVIDER: SubagentProvider = {
  name: 'spawn',
  continuable: true,
  inheritsParentContext: false,
  capabilities: { agentOptions: true, agentPreset: true, depthLimit: true },
}

function harness(options: {
  readonly parent: FakeParent
  readonly failingStart?: Error
  readonly locate?: (name: string) => WorkspaceLocation
  readonly onStart?: (
    id: string,
    policy: AgentAccess | undefined,
    signal: AbortSignal,
  ) => void | Promise<void>
  readonly beforeWrite?: (id: string) => Promise<void>
  readonly canonicalName?: string
  readonly spawnProvider?: () => SubagentProvider
}): Harness {
  const access = new MemoryAgentAccessStore()
  const ledger = new ActivationLedger()
  const broker = new HostBroker()
  const starts: SubagentActivationSpec[] = []
  const disposed: string[] = []
  const deferred = Promise.withResolvers<SubagentResult>()
  const agents = new Map<string, Agent>()
  const releases = new Map<string, () => void>()
  const service = {
    [symbols.tracker]: {},
    getProvider: (name: string) =>
      name === 'spawn' ? (options.spawnProvider?.() ?? SPAWN_PROVIDER) : undefined,
    resolveMaxDepth: () => 1,
    async startActivation(spec: SubagentActivationSpec) {
      starts.push(spec)
      const childId = spec.childId
      if (childId === undefined) throw new Error('the wrapper must reserve a child id')
      await options.onStart?.(childId, access.get(childId), spec.signal)
      if (options.failingStart !== undefined) throw options.failingStart
      return {
        childId,
        name: options.canonicalName ?? 'agent-1',
        result: deferred.promise,
        dispose() {
          disposed.push(childId)
          deferred.resolve({ stopReason: 'aborted', output: [] })
          return Promise.resolve()
        },
      }
    },
  }
  const tools = createSubagentTools({
    service: () => getTraceable(tracing, service),
    agents,
    access,
    admit: (childId) => ({
      isOpen: () => true,
      async write(policy) {
        await options.beforeWrite?.(childId)
        await access.registerManaged(childId, policy)
      },
      dispatched: () => {},
      rollback: () => access.remove(childId),
      close: () => Promise.resolve(),
    }),
    ledger,
    broker,
    locateWorkspace: options.locate ?? (() => ({ kind: 'unknown' })),
    log: () => {},
  })

  function setParent(parent: FakeParent | undefined): void {
    const id = parent?.id ?? options.parent.id
    releases.get(id)?.()
    releases.delete(id)
    if (parent === undefined) {
      agents.delete(id)
    } else {
      // This fixture supplies the Agent fields read by this wrapper and the mode claim.
      const live = parent as unknown as Agent
      agents.set(id, live)
      releases.set(id, tools.claim(live))
    }
  }
  setParent(options.parent)
  const tool = tools.definitions.find(({ name }) => name === 'subagent')
  if (tool === undefined) throw new Error('no managed spawn tool')
  return {
    tool,
    access,
    ledger,
    broker,
    starts,
    disposed,
    close: () => tools.close(),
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
    setParent,
  }
}

const ARGS = { description: 'read the docs', prompt: 'do the task', permissions: {} }

it('returns the native canonical name without confusing it with the activation address', async () => {
  const parent = fakeParent('parent')
  const h = harness({ parent, canonicalName: 'ancestors/reviewer' })
  h.access.registerRoot(parent.id)
  const reply = await h.tool.execute(
    { ...ARGS, name: 'reviewer' },
    execFor(parent, new AbortController().signal),
  )
  const childId = h.starts[0]?.childId
  expect(reply).toEqual({ name: 'ancestors/reviewer', activation_id: childId })
  expect(h.starts[0]?.name).toBe('reviewer')
  expect(h.ledger.get('ancestors/reviewer')).toBeUndefined()
})

it('does not dispatch through a genuinely replaced provider hidden by the same service', async () => {
  const parent = fakeParent('parent')
  let provider = SPAWN_PROVIDER
  const writing = Promise.withResolvers<string>()
  const release = Promise.withResolvers<void>()
  const h = harness({
    parent,
    spawnProvider: () => provider,
    beforeWrite(id) {
      writing.resolve(id)
      return release.promise
    },
  })
  h.access.registerRoot(parent.id)
  const launch = h.tool.execute(ARGS, execFor(parent, new AbortController().signal))
  const id = await writing.promise
  provider = { ...SPAWN_PROVIDER }
  release.resolve()
  await expect(launch).rejects.toMatchObject({
    code: 'upstream_error',
    message: expect.stringContaining('provider changed'),
  })
  expect(h.starts).toEqual([])
  expect(h.access.get(id)).toBeUndefined()
})

it('cancels before publishing, without calling the provider', async () => {
  const parent = fakeParent('parent')
  const h = harness({ parent })
  h.access.registerRoot(parent.id)
  const controller = new AbortController()
  controller.abort()
  await expect(h.tool.execute(ARGS, execFor(parent, controller.signal))).rejects.toMatchObject({
    code: 'cancelled',
    cause: { data: { dispatched: false } },
  })
  expect(h.starts).toEqual([])
})

it('stops the exact resident activation on host unload, with no late parent notice', async () => {
  const parent = fakeParent('parent')
  const h = harness({ parent })
  h.access.registerRoot(parent.id)
  const receipt = (await h.tool.execute(ARGS, execFor(parent, new AbortController().signal))) as {
    activation_id: string
  }
  await h.close()
  expect(h.disposed).toEqual([receipt.activation_id])
  expect(parent.wakes).toEqual([])
  expect(parent.injected).toEqual([])
})

it('selects a discoverable authorized child route and rejects an unlisted one before provider start', async () => {
  const selected = { provider: 'child-provider', model: 'choice' }
  const unlisted = { ...selected, model: 'not-published' }
  const discovery = discoveryTool()
  const parent = fakeParent('parent', 'idle', {
    discovery: () => discovery,
    allowed: () => [selected, unlisted],
    isModelInCatalog: (_provider, model) => Promise.resolve(model === selected.model),
  })
  const h = harness({ parent })
  h.access.registerRoot(parent.id)
  const exec = execFor(parent, new AbortController().signal)
  await expect(h.tool.execute({ ...ARGS, ...unlisted }, exec)).rejects.toMatchObject({
    code: 'target_invalid',
    cause: { data: { reason: 'child_model_unavailable' } },
  })
  expect(h.starts).toEqual([])
  await h.tool.execute({ ...ARGS, ...selected, reasoning_effort: 'medium' }, exec)
  expect(h.starts[0]?.agentOptions).toEqual({ ...selected, reasoningEffort: 'medium' })
})

it('rechecks model authorization after the child access write', async () => {
  const selected = { provider: 'child-provider', model: 'choice' }
  let routes = [selected]
  const discovery = discoveryTool()
  const parent = fakeParent('parent', 'idle', {
    discovery: () => discovery,
    allowed: () => routes,
    isModelInCatalog: () => Promise.resolve(true),
  })
  const writing = Promise.withResolvers<string>()
  const release = Promise.withResolvers<void>()
  const h = harness({
    parent,
    beforeWrite(id) {
      writing.resolve(id)
      return release.promise
    },
  })
  h.access.registerRoot(parent.id)
  const launch = h.tool.execute(
    { ...ARGS, ...selected },
    execFor(parent, new AbortController().signal),
  )
  const id = await writing.promise
  routes = [{ ...selected, model: 'replacement' }]
  release.resolve()
  await expect(launch).rejects.toMatchObject({
    code: 'target_denied',
    cause: { data: { reason: 'child_model_not_allowed' } },
  })
  expect(h.starts).toEqual([])
  expect(h.access.get(id)).toBeUndefined()
})

it('does not authorize a route from discovery mounted after the initiating model step', async () => {
  const selected = { provider: 'local', model: 'child' }
  const discovery = discoveryTool()
  const parent = fakeParent('parent', 'idle', {
    discovery: () => discovery,
    allowed: () => [selected],
    isModelInCatalog: () => Promise.resolve(true),
  })
  const h = harness({ parent })
  h.access.registerRoot(parent.id)
  const exec = execFor(parent, new AbortController().signal)
  if (exec.agent === undefined) throw new Error('fixture is missing its parent agent')
  const toolStep = ToolStep.capture({ getAll: () => [] }, exec.agent)
  const launch = h.tool.execute({ ...ARGS, ...selected }, { ...exec, toolStep })
  await expect(launch).rejects.toBeInstanceOf(HarnessError)
  await expect(launch).rejects.toMatchObject({
    code: 'target_denied',
    cause: { data: { reason: 'child_model_discovery_unavailable' } },
  })
  expect(h.starts).toEqual([])
})

it('cancels an unaccepted startup when its declared discovery entry is replaced', async () => {
  const selected = { provider: 'local', model: 'child' }
  let discovery = discoveryTool()
  const parent = fakeParent('parent', 'idle', {
    discovery: () => discovery,
    allowed: () => [selected],
    isModelInCatalog: () => Promise.resolve(true),
  })
  const entered = Promise.withResolvers<string>()
  const h = harness({
    parent,
    onStart(id, _policy, signal) {
      const stopped = Promise.withResolvers<never>()
      signal.addEventListener('abort', () => stopped.reject(signal.reason), { once: true })
      entered.resolve(id)
      return stopped.promise
    },
  })
  h.access.registerRoot(parent.id)
  const exec = execFor(parent, new AbortController().signal)
  if (exec.agent === undefined) throw new Error('fixture is missing its parent agent')
  const toolStep = ToolStep.capture({ getAll: () => [discovery] }, exec.agent)
  const launch = h.tool.execute({ ...ARGS, ...selected }, { ...exec, toolStep })
  const childId = await entered.promise
  discovery = discoveryTool()
  parent.toolsChanged()
  await expect(launch).rejects.toMatchObject({
    code: 'target_denied',
    cause: { data: { reason: 'child_model_discovery_changed' } },
  })
  expect(h.access.get(childId)).toBeUndefined()
  expect(h.ledger.get(childId)).toBeUndefined()
})

it('lets a new mode generation wait for the old cancelled activation without stale notices', async () => {
  const parent = fakeParent('parent')
  const h = harness({ parent })
  h.access.registerRoot(parent.id)
  const started = (await h.tool.execute(ARGS, execFor(parent, new AbortController().signal))) as {
    activation_id: string
  }
  h.setParent(parent)
  await h.resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'Late answer' }] })
  const port = createWaitPort({
    hub: {
      async request<Result = unknown>(): Promise<Result> {
        throw new Error('no node is addressed by a subagent wait')
      },
    } satisfies Pick<SigilHub, 'request'>,
    ledger: h.ledger,
    broker: h.broker,
  })
  const result = await runWaitTool(port, 'parent', {
    subagents: [started.activation_id],
    timeout_ms: 1000,
  })
  expect(result.value).toMatchObject({
    outcome: 'ready',
    subagents: [{ id: started.activation_id, status: 'failed', stopReason: 'aborted' }],
  })
  expect(parent.wakes).toEqual([])
  expect(parent.injected).toEqual([])
})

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
    ).rejects.toMatchObject({
      code: 'target_denied',
      cause: { data: { reason: 'agent_record_missing' } },
    })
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
    )) as { activation_id: string }
    const unrestrictedPolicy = h.access.get(unrestricted.activation_id)?.permissions ?? {}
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
    )) as { activation_id: string }
    const emptyPolicy = h.access.get(emptyAllow.activation_id)?.permissions ?? {}
    expect(emptyPolicy).toEqual({ allow: [] })
    expect(evaluateTarget(emptyPolicy, parseTarget('node:alpha'))).toBe('deny')

    const narrowed = (await h.tool.execute(
      { ...ARGS, permissions: { allow: ['node:alpha'] } },
      execFor(parent, signal),
    )) as { activation_id: string }
    const narrowedPolicy = h.access.get(narrowed.activation_id)?.permissions ?? {}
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
    )) as { activation_id: string }

    expect(started.activation_id).toMatch(/^session-/u)
    expect(h.starts[0]?.childId).toBe(started.activation_id)
    expect(h.access.get(started.activation_id)?.defaultTarget).toEqual(parseTarget('ws:proj'))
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
    )) as { activation_id: string }
    const child = fakeParent(first.activation_id)
    h.setParent(child)

    await expect(h.tool.execute(ARGS, execFor(child, signal))).rejects.toMatchObject({
      code: 'target_denied',
      cause: { data: { reason: 'permissions_not_subset' } },
    })
    expect(h.starts).toHaveLength(1)
    const grandchild = (await h.tool.execute(
      { ...ARGS, permissions: { allow: ['node:alpha'], deny: ['ws:private'] } },
      execFor(child, signal),
    )) as { activation_id: string }
    expect(h.access.get(grandchild.activation_id)).toEqual({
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
    )) as { activation_id: string }
    expect(h.starts[0]).toMatchObject({
      delivery: 'caller',
      provider: 'spawn',
      childId: started.activation_id,
      parent,
      prompt: [{ type: 'text', text: 'summarise the module' }],
    })

    h.broker.onAnnounce('parent', () => {
      announced.push(h.ledger.get(started.activation_id)?.status)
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
    expect(text).toContain(`[subagent finished] subagent ${started.activation_id}`)
    expect(text).toContain('the module does two things')
    expect(text).toContain('and nothing else')
    expect(parent.injected).toHaveLength(0)
    expect(h.ledger.get(started.activation_id)).toMatchObject({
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
      subagents: [started.activation_id],
      mode: 'any',
      timeout_ms: 1000,
    })
    expect(waited.value).toMatchObject({
      outcome: 'ready',
      subagents: [{ id: started.activation_id, status: 'completed', stopReason: 'completed' }],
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
    )) as { activation_id: string }

    await h.reject(new Error('the child lost its provider'))
    expect(parent.injected).toHaveLength(1)

    const text = (parent.injected[0]?.content ?? [])
      .map((block) => (block.type === 'text' ? block.text : ''))
      .join('\n')
    expect(text).toContain(`[subagent finished] subagent ${started.activation_id}`)
    expect(text).toContain('the child lost its provider')
    expect(parent.wakes).toHaveLength(0)
    expect(h.ledger.get(started.activation_id)?.status).toBe('failed')
  })

  it('does not resurrect a disposed parent or deliver into its reused id', async () => {
    const parent = fakeParent('parent', 'idle')
    const h = harness({ parent })
    await h.access.registerManaged('parent', { permissions: {} })
    const started = (await h.tool.execute(
      { ...ARGS },
      execFor(parent, new AbortController().signal),
    )) as { activation_id: string }

    h.ledger.removeParent('parent')
    h.setParent(undefined)
    const reused = fakeParent('parent', 'idle')
    h.setParent(reused)

    await h.resolve({ output: [{ type: 'text', text: 'late answer' }], stopReason: 'completed' })
    expect(h.ledger.get(started.activation_id)).toBeUndefined()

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
        await h.close()
      }
      publish.resolve()
      expect(await launch).toEqual({ activation_id: id, name: 'agent-1' })
      await h.resolve({ output: [], stopReason: 'completed' })
      expect(h.ledger.get(id)).toBeUndefined()
      expect(h.access.get(id)).toEqual({ permissions: {} })
      expect(h.disposed).toEqual([id])
      expect(parent.wakes).toEqual([])
      expect(reused.wakes).toEqual([])
    },
  )
})
