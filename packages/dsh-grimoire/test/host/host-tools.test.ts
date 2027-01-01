import { AsyncLocalStorage } from 'node:async_hooks'

import { Context } from '@deepseek-ai/cordis'
import { HarnessError, ToolCallId } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import ToolsService, { defineTool } from '@deepseek-ai/dsh-tools'
import { NativeToolRegistry, ToolStep } from '@deepseek-ai/dsh-tools/pipeline'
import { expect, it, onTestFinished } from 'vitest'

import { captureHostToolContext, createDshHostTools } from '#dsh-grimoire/host/host-tools'

import { asHostAgent, toolExecution } from '../support/plugin.js'

import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { AskUserQuestionAnswer } from '@deepseek-ai/dsh-user-questions/types'
import type { CallContext, ExecutionWindow } from 'arcanist'

async function fixture() {
  const ctx = new Context()
  const initiator = new AsyncLocalStorage<Agent | undefined>()
  const agents = new Map<SessionId, Agent>()
  ctx.reflect.provide('systemPrompt', { tools: () => {} })
  ctx.reflect.provide('agents', {
    get: (id: SessionId) => agents.get(id),
    list: () => [...agents.values()],
    currentInitiator: () => initiator.getStore(),
    withoutInitiator: <T>(run: () => T) => initiator.run(undefined, run),
  })
  const fiber = await ctx.plugin(ToolsService)
  const removeRoot = ctx.tools.setRoot(new NativeToolRegistry())
  onTestFinished(async () => {
    removeRoot()
    await fiber.dispose()
  })

  const managed = new Set<ToolDefinition>()
  const host = createDshHostTools(ctx, {
    isRoot: (id) => id === 'root',
    isManaged: (tool) => managed.has(tool),
  })
  const root = asHostAgent({ ctx, id: SessionId('root'), status: 'running' })
  const child = asHostAgent({ ctx, id: SessionId('child'), status: 'running' })
  agents.set(root.id, root)
  agents.set(child.id, child)

  function capture(agent: Agent, execution?: ExecutionWindow) {
    const exec = { ...toolExecution(agent), toolStep: ToolStep.capture(ctx.tools, agent) }
    const lease = initiator.run(agent, () => captureHostToolContext(exec))
    const call: CallContext = {
      agentId: agent.id,
      agentInstance: agent,
      hostContext: lease.context,
      signal: exec.signal,
      log: () => {},
      execution,
    }
    onTestFinished(() => lease.close())
    return { call, step: exec.toolStep, close: () => lease.close() }
  }

  return { ctx, host, root, child, capture, managed, agents, initiator }
}

function todo(writes: Map<string, string>) {
  return defineTool({
    name: 'todo_write',
    description: 'Replace the calling agent todos',
    host: 'independent',
    parameters: { task: { type: 'string', required: true } },
    output: {
      schema: { type: 'json' },
      render: () => [{ type: 'text', text: 'private presentation text' }],
    },
    async execute({ task }, exec) {
      if (exec.agent === undefined) throw new Error('missing owning agent')
      writes.set(exec.agent.id, task)
      return { counts: { pending: 1, inProgress: 0, completed: 0 }, todos: [task] }
    },
  })
}

it('uses the native approval pipeline and isolates callers in both routes', async () => {
  const { ctx, host, root, child, capture } = await fixture()
  const writes = new Map<string, string>()
  ctx.tools.register(todo(writes))
  const saved = capture(root)
  const delegated = capture(child)
  ctx.on(
    'tools/pre-execute',
    async (exec, next) => {
      if (exec.agent !== child) return next()
      return { kind: 'ask', reason: 'private approval detail' }
    },
    { global: true },
  )

  expect(writes.size).toBe(0)
  const [method] = host.list(saved.call)
  expect(method?.name).toBe('todo_write')
  expect(writes.size).toBe(0)
  expect(
    (await host.invoke(saved.call, 'todo_write', { task: 'first' }, undefined, method?.token))
      .value,
  ).toEqual({
    counts: { pending: 1, inProgress: 0, completed: 0 },
    todos: ['first'],
  })
  expect(
    (await host.invoke(saved.call, 'todo_write', { task: 'second' }, 'ws:compile')).value,
  ).toEqual({
    counts: { pending: 1, inProgress: 0, completed: 0 },
  })
  await expect(
    host.invoke(delegated.call, 'todo_write', { task: 'child task' }, 'ws:compile'),
  ).rejects.toMatchObject({
    code: 'target_denied',
    data: { tool_code: 'APPROVAL_UNAVAILABLE' },
  })
  expect(writes).toEqual(new Map([[root.id, 'second']]))
  await expect(
    host.invoke({ ...saved.call, agentId: child.id, agentInstance: child }, 'todo_write', {
      task: 'borrow',
    }),
  ).rejects.toMatchObject({ code: 'target_denied' })
})

it('rejects a changed tool at the actual native body lookup and never dispatches a replacement', async () => {
  const { ctx, host, root, capture } = await fixture()
  const writes = new Map<string, string>()
  const remove = ctx.tools.register(todo(writes))
  const old = capture(root)
  const [method] = host.list(old.call)
  if (method === undefined) throw new Error('expected the original tool')
  const queued = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  const unhook = ctx.on(
    'tools/execute',
    async (_exec, next) => {
      queued.resolve()
      await resume.promise
      return next()
    },
    { global: true },
  )

  const outcome = expect(
    host.invoke(old.call, method.name, { task: 'stale' }, undefined, method.token),
  ).rejects.toMatchObject({
    code: 'precondition_failed',
    data: { reason: 'stale_registration' },
  })
  await queued.promise
  remove()
  ctx.tools.register(todo(writes))
  resume.resolve()
  await outcome
  unhook()
  expect(writes.size).toBe(0)
  expect(host.list(old.call)).toEqual([])
  const fresh = capture(root)
  await expect(
    host.invoke(fresh.call, method.name, { task: 'stale again' }, undefined, method.token),
  ).rejects.toMatchObject({ code: 'precondition_failed' })
  await host.invoke(fresh.call, method.name, { task: 'new' })
  expect(writes).toEqual(new Map([[root.id, 'new']]))
})

it('invalidates a token when the same definition is registered again', async () => {
  const { ctx, host, root, capture } = await fixture()
  const writes = new Map<string, string>()
  const definition = todo(writes)
  const remove = ctx.tools.register(definition)
  const { call } = capture(root)
  const [method] = host.list(call)
  if (method === undefined) throw new Error('expected the original tool')

  remove()
  ctx.tools.register(definition)
  await expect(
    host.invoke(call, method.name, { task: 'old' }, undefined, method.token),
  ).rejects.toMatchObject({
    code: 'precondition_failed',
    data: { reason: 'stale_registration', dispatched: false },
  })
  expect(writes.size).toBe(0)
  await host.invoke(call, method.name, { task: 'current' })
  expect(writes).toEqual(new Map([[root.id, 'current']]))
})

it('retires a saved method when native conditional visibility withdraws it silently', async () => {
  const { ctx, host, root, capture } = await fixture()
  const writes = new Map<string, string>()
  const definition = todo(writes)
  let offered = true
  ctx.tools.include({
    get: (name) => (offered && name === definition.name ? definition : undefined),
    getAll: () => (offered ? [definition] : []),
  })
  const { call } = capture(root)
  const [method] = host.list(call)
  if (method === undefined) throw new Error('expected the original tool')
  offered = false
  expect(host.list(call)).toEqual([])
  offered = true
  await expect(
    host.invoke(call, method.name, { task: 'old' }, undefined, method.token),
  ).rejects.toMatchObject({
    code: 'precondition_failed',
    data: { reason: 'stale_registration', dispatched: false },
  })
  expect(writes.size).toBe(0)
  await host.invoke(call, method.name, { task: 'current' })
  expect(writes.get(root.id)).toBe('current')
})

it('keeps the foreground through a real pipeline approval and releases it before dispatch', async () => {
  const { ctx, host, root, capture } = await fixture()
  let held = false
  const execution: ExecutionWindow = {
    background: false,
    remainingMs: 5000,
    start() {},
    interact() {
      held = true
      return () => {
        held = false
      }
    },
  }
  const opened = Promise.withResolvers<void>()
  const approved = Promise.withResolvers<'allowed-once'>()
  ctx.reflect.provide('approval', {
    request() {
      opened.resolve()
      return approved.promise
    },
  })
  ctx.on('tools/pre-execute', async () => ({ kind: 'ask' }), { global: true })
  const writes = new Map<string, string>()
  const definition = todo(writes)
  ctx.tools.register({
    ...definition,
    execute(args, exec) {
      if (held) throw new Error('the approval already settled; foreground should be released')
      return definition.execute(args, exec)
    },
  })
  const { call } = capture(root, execution)
  const result = host.invoke(call, definition.name, { task: 'approved' })
  await opened.promise
  expect(held).toBe(true)
  expect(writes.size).toBe(0)
  approved.resolve('allowed-once')
  await result
  expect(held).toBe(false)
  expect(writes.get(root.id)).toBe('approved')
})

it('forwards an authoritative nested turn conclusion to the original dsh call', async () => {
  const { ctx, host, root, initiator } = await fixture()
  ctx.tools.register(
    defineTool({
      name: 'todo_write',
      description: 'Conclude after reporting',
      host: 'independent',
      parameters: {},
      output: { schema: { type: 'json' }, render: () => [] },
      async execute(_args, exec) {
        exec.concludeTurn()
        return null
      },
    }),
  )
  ctx.tools.register(
    defineTool({
      name: 'code_mode',
      description: 'Run the enclosing request',
      parameters: {},
      output: { schema: { type: 'json' }, render: () => [] },
      async execute(_args, exec) {
        const captured = captureHostToolContext(exec)
        try {
          await host.invoke(
            {
              agentId: root.id,
              agentInstance: root,
              signal: exec.signal,
              log: () => {},
              hostContext: captured.context,
            },
            'todo_write',
            {},
          )
          return null
        } finally {
          captured.close()
        }
      },
    }),
  )
  const batch = await initiator.run(root, () =>
    ctx.tools.execute({
      agent: root,
      signal: new AbortController().signal,
      toolStep: ToolStep.capture(ctx.tools, root),
      calls: [{ id: ToolCallId('outer'), type: 'tool-call', name: 'code_mode', arguments: '{}' }],
    }),
  )
  expect(batch.results[0]?.result.isError).toBe(false)
  expect(batch.concluded).toBe(true)
})

it('allows a detached Todo without restoring the original driver or borrowing the new Agent', async () => {
  const { ctx, host, root, capture, agents, initiator } = await fixture()
  const writes = new Map<string, string>()
  ctx.tools.register(todo(writes))
  ctx.tools.register(
    defineTool({
      name: 'get_goal',
      description: 'Read the goal in the active native driver',
      host: 'independent',
      parameters: {},
      output: { schema: { type: 'json' }, render: () => [] },
      async execute(_args, exec) {
        if (ctx.agents.currentInitiator() !== exec.agent) throw new Error('driver was lost')
        return { goal: null }
      },
    }),
  )
  const saved = capture(root)
  expect(initiator.getStore()).toBeUndefined()
  expect((await host.invoke(saved.call, 'get_goal', {})).value).toEqual({ goal: null })
  saved.close()
  ctx.on(
    'tools/pre-execute',
    (_exec, next) => {
      if (ctx.agents.currentInitiator() !== undefined)
        throw new Error('detached call reused a driver')
      return next()
    },
    { global: true },
  )
  await expect(host.invoke(saved.call, 'get_goal', {})).rejects.toMatchObject({
    code: 'target_denied',
  })
  await host.invoke(saved.call, 'todo_write', { task: 'detached' }, 'node:build')
  expect(writes).toEqual(new Map([[root.id, 'detached']]))
  agents.set(root.id, asHostAgent({ ctx, id: root.id, status: 'running' }))
  await expect(
    host.invoke(saved.call, 'todo_write', { task: 'not my Agent' }),
  ).rejects.toMatchObject({ code: 'target_denied' })
  expect(writes).toEqual(new Map([[root.id, 'detached']]))
})

it('opens only a live card on the original Agent and leaves direct timed cards unchanged', async () => {
  const { ctx, host, root, capture } = await fixture()
  const question = defineTool({
    name: 'ask_user_question',
    description: 'A timed native question',
    host: 'independent',
    parameters: {
      questions: {
        type: 'array',
        required: true,
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            id: { type: 'string', required: true },
            question: { type: 'string', required: true },
          },
        },
      },
      timeout: { type: 'integer' },
    },
    output: { schema: { type: 'json' }, render: () => [] },
    async execute(args, exec) {
      const answer = await ctx.waterfall(
        'user-questions/request',
        {
          agent: exec.agent,
          questions: args.questions,
          signal: exec.signal,
          wait: { callId: exec.callId, ...(args.timeout === -1 ? {} : { timed: true }) },
        },
        async () => {
          throw new HarnessError('private routing diagnostic', 'NO_PROVIDER')
        },
      )
      // oxlint-disable-next-line oxc/no-map-spread -- clone each answer row so tool output cannot mutate framework state
      return { answers: answer.answers.map((entry) => ({ ...entry })) }
    },
  })
  const removeQuestion = ctx.tools.register(question)
  let holds = 0
  const execution: ExecutionWindow = {
    background: false,
    remainingMs: 1000,
    start() {},
    interact() {
      holds++
      return () => {
        holds--
      }
    },
  }
  const saved = capture(root, execution)
  const requests: Array<{
    agent: Agent | undefined
    key: string | undefined
    question: string | undefined
    holds: number
  }> = []
  const unhook = ctx.on(
    'user-questions/request',
    async (request) => {
      requests.push({
        agent: request.agent,
        key: request.wait?.callId,
        question: request.questions[0]?.question,
        holds,
      })
      return { answers: [{ id: 'confirm', selected: [], custom: 'answer' }] }
    },
    { global: true },
  )

  const args = { questions: [{ id: 'confirm', question: 'Continue?' }], timeout: 9 }
  const reply = await host.invoke(saved.call, question.name, args, 'ws:compile')
  expect(reply.value).toEqual({ answers: [{ id: 'confirm', selected: [], custom: 'answer' }] })
  expect(holds).toBe(0)
  expect(requests[0]).toEqual({
    agent: root,
    key: undefined,
    question: 'Your answer will be sent to the script on "ws:compile".\n\nContinue?',
    holds: 1,
  })
  const direct = ToolCallId('direct-ask')
  const batch = await ctx.tools.execute({
    agent: root,
    signal: saved.call.signal,
    toolStep: saved.step,
    calls: [
      { id: direct, type: 'tool-call', name: question.name, arguments: JSON.stringify(args) },
    ],
  })
  expect(batch.results[0]?.result.isError).toBe(false)
  expect(requests[1]).toEqual({ agent: root, key: direct, question: 'Continue?', holds: 0 })
  unhook()
  await expect(host.invoke(saved.call, question.name, args)).rejects.toMatchObject({
    code: 'interaction_unavailable',
  })
  expect(holds).toBe(0)

  const dismiss = ctx.on(
    'user-questions/request',
    async () => {
      throw new HarnessError('user dismissed the card', 'ASK_CANCELLED')
    },
    { global: true },
  )
  await expect(host.invoke(saved.call, question.name, args)).rejects.toMatchObject({
    code: 'cancelled',
  })
  expect(holds).toBe(0)
  dismiss()

  const pending = Promise.withResolvers<AbortSignal>()
  const answer = Promise.withResolvers<AskUserQuestionAnswer>()
  ctx.on(
    'user-questions/request',
    async ({ signal }) => {
      if (signal === undefined) throw new Error('missing card signal')
      pending.resolve(signal)
      return answer.promise
    },
    { global: true },
  )
  const revoked = expect(host.invoke(saved.call, question.name, args)).rejects.toMatchObject({
    code: 'precondition_failed',
    data: { reason: 'stale_registration' },
  })
  const signal = await pending.promise
  expect(holds).toBe(1)
  removeQuestion()
  await revoked
  expect(signal.aborted).toBe(true)
  expect(holds).toBe(0)
  answer.resolve({ answers: [{ id: 'confirm', selected: ['late'] }] })
})
