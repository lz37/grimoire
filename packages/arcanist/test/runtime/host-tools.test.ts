import { afterEach, describe, expect, it, vi } from 'vitest'

import { ProgramBudget } from '#arcanist/runtime/budget'
import { Foreground } from '#arcanist/runtime/foreground'
import { createHostTools } from '#arcanist/runtime/host-tools'

import type {
  HostDispatch,
  HostToolPort,
  HostToolRegistration,
  HostToolResult,
} from '#arcanist/runtime/host-tools'
import type { CallContext } from '#arcanist/tools/spec'

const root: CallContext = {
  agentId: 'test-root',
  signal: new AbortController().signal,
  log: () => {},
}

function fixture(names: readonly string[], dispatch: HostToolPort['dispatch']) {
  const mounted = new Map<string, HostToolRegistration>()
  for (const name of names) {
    mounted.set(name, { name, token: name, managed: false, description: name, parameters: {} })
  }
  return {
    mounted,
    host: createHostTools({
      active: () => true,
      inRequest: () => true,
      isRoot: (call) => call.agentId === root.agentId,
      lookup: (_call, name) => mounted.get(name),
      dispatch,
    }),
  }
}

afterEach(() => {
  vi.useRealTimers()
})

describe('batch host tools', () => {
  it('offers only mounted tools, clips remote methods, and refuses ungated replacements', async () => {
    const dispatch = vi.fn<HostToolPort['dispatch']>(async () => ({ value: 'started' }))
    const { host, mounted } = fixture(
      [
        'todo_write',
        'get_goal',
        'create_goal',
        'list_agents',
        'send_message',
        'list_subagent_models',
        'subagent',
        'subagent_fork',
        'ask_user_question',
        'session_search',
        'session_event_read',
        'session_send_message',
        'list_session',
        'list_workspace',
        'web_fetch',
        'code_mode',
        'bash',
      ],
      dispatch,
    )
    expect(host.list(root).map(({ name }) => name)).toEqual([
      'todo_write',
      'get_goal',
      'create_goal',
      'list_agents',
      'send_message',
      'list_subagent_models',
      'session_search',
    ])
    expect(host.list(root, 'ws:build').map(({ name }) => name)).toEqual([
      'todo_write',
      'get_goal',
      'list_agents',
      'send_message',
    ])
    await expect(host.invoke(root, 'subagent', {})).rejects.toMatchObject({ code: 'target_denied' })
    await expect(host.invoke(root, 'create_goal', {}, 'ws:build')).rejects.toMatchObject({
      code: 'target_denied',
    })
    await expect(host.invoke(root, 'session_event_read', {})).rejects.toMatchObject({
      code: 'target_denied',
    })
    await expect(host.invoke(root, 'session_send_message', {})).rejects.toMatchObject({
      code: 'target_denied',
    })
    await expect(
      host.invoke(root, 'send_message', { agent: 'other' }, 'ws:build'),
    ).rejects.toMatchObject({ code: 'target_denied' })
    expect(dispatch).not.toHaveBeenCalled()

    mounted.set('subagent_fork', {
      name: 'subagent_fork',
      token: 'managed',
      managed: true,
      description: 'Fork',
      parameters: {},
    })
    expect(await host.invoke(root, 'subagent_fork', {}, undefined, 'managed')).toMatchObject({
      value: 'started',
    })
  })

  it('redacts canonical host state before delivering it to a node', async () => {
    const goal = {
      id: 'private-goal',
      objective: 'host private objective',
      blockedReason: { message: 'private' },
      phase: 'active',
      revision: 2,
      roundsStarted: 1,
      maxGoalRounds: 5,
    }
    const { host } = fixture(
      ['get_goal', 'list_agents', 'send_message'],
      async ({ method }): Promise<HostToolResult> => {
        if (method.name === 'get_goal') return { value: { goal, activation: 'armed' } }
        if (method.name === 'send_message') return { value: { messageId: 'private-inbox-id' } }
        return {
          value: {
            running: 3,
            limit: 6,
            agents: [
              { name: 'lead', description: 'private root info', status: 'running' },
              { name: 'private-peer', status: 'inactive' },
            ],
          },
        }
      },
    )
    expect((await host.invoke(root, 'get_goal', {})).value).toEqual({ goal, activation: 'armed' })
    expect((await host.invoke(root, 'get_goal', {}, 'ws:build')).value).toEqual({
      goal: { phase: 'active', revision: 2, roundsStarted: 1, maxGoalRounds: 5 },
      activation: 'armed',
    })
    expect((await host.invoke(root, 'list_agents', {}, 'ws:build')).value).toEqual({
      agents: [{ name: 'lead', status: 'running' }],
    })
    expect((await host.invoke(root, 'send_message', { agent: 'lead' }, 'ws:build')).value).toEqual({
      delivered: true,
    })
  })

  it('rechecks the original registration after the shared budget queue', async () => {
    const dispatch = vi.fn<HostToolPort['dispatch']>(async () => ({ value: null }))
    const { host, mounted } = fixture(['todo_write'], dispatch)
    const budget = new ProgramBudget({
      maxCalls: 10,
      maxBytes: 1000,
      perAgent: 1,
      perNode: 1,
      perService: 1,
    })
    const occupied = await budget.acquire({ agent: root.agentId })
    const call = { ...root, program: { maxBytes: 500, budget } }
    const [method] = host.list(call)
    if (method === undefined) throw new Error('todo tool must be discoverable')
    const result = expect(
      host.invoke(call, method.name, {}, undefined, method.token),
    ).rejects.toMatchObject({
      code: 'precondition_failed',
      data: { reason: 'stale_registration', dispatched: false },
    })
    mounted.set(method.name, { ...method, managed: false, token: 'replacement' })
    occupied.release()
    await result
    expect(dispatch).not.toHaveBeenCalled()
    expect((await host.invoke(call, method.name, {}, undefined, 'replacement')).value).toBeNull()
  })

  it('returns typed errors without handing a node private native diagnostics', async () => {
    const privateDetail = 'private provider response'
    const { host } = fixture(['get_goal', 'todo_write'], async ({ method }) =>
      method.name === 'get_goal'
        ? { error: { code: 'APPROVAL_REJECTED', message: privateDetail } }
        : { error: { code: 'INVALID_ARGS', message: privateDetail } },
    )
    await expect(host.invoke(root, 'get_goal', {}, 'ws:build')).rejects.toMatchObject({
      code: 'target_denied',
      message: 'Host tool approval was not granted',
      data: { tool_code: 'APPROVAL_REJECTED' },
    })
    await expect(host.invoke(root, 'todo_write', {}, 'ws:build')).rejects.toMatchObject({
      code: 'bad_frame',
      message: 'Invalid host tool arguments',
    })
  })

  it('refuses a large result rather than emitting a partial payload or retrying a write', async () => {
    const dispatch = vi.fn<HostToolPort['dispatch']>(async () => ({
      value: { todos: ['secret'.repeat(200)] },
    }))
    const { host } = fixture(['todo_write'], dispatch)
    await expect(
      host.invoke({ ...root, program: { maxBytes: 20 } }, 'todo_write', {}),
    ).rejects.toMatchObject({
      code: 'result_too_large',
      message: 'Host tool result exceeds the program byte limit',
    })
    expect(dispatch).toHaveBeenCalledTimes(1)
  })
})

async function waitForUser(
  { interact, signal }: HostDispatch,
  outcome: Promise<HostToolResult>,
  opened: () => void,
  requestedMs?: number,
): Promise<HostToolResult> {
  const card = interact(signal, requestedMs)
  try {
    return await card.wait(() => {
      opened()
      return outcome
    })
  } finally {
    card.close()
  }
}

describe('batch interaction budget', () => {
  it('pauses every enclosing foreground wait while continuing to consume hard time', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
    const handoff = vi.fn()
    const outer = new Foreground({ waitMs: 50, timeoutMs: 2000, handoff })
    const shell = new Foreground({ waitMs: 25, timeoutMs: 1500, parent: outer, handoff })
    outer.start()
    shell.start()
    await vi.advanceTimersByTimeAsync(10)
    const answer = Promise.withResolvers<HostToolResult>()
    const opened = Promise.withResolvers<void>()
    const { host } = fixture(['ask_user_question'], (request) =>
      waitForUser(request, answer.promise, opened.resolve),
    )
    const invocation = host.invoke(
      { ...root, execution: shell },
      'ask_user_question',
      {},
      'ws:build',
    )
    await opened.promise
    await vi.advanceTimersByTimeAsync(100)
    expect(handoff).not.toHaveBeenCalled()
    expect(shell.remainingMs).toBeLessThan(1400)
    answer.resolve({ value: { answers: [{ id: 'confirm', selected: [], custom: 'yes' }] } })
    expect((await invocation).value).toEqual({
      answers: [{ id: 'confirm', selected: [], custom: 'yes' }],
    })
    await vi.advanceTimersByTimeAsync(15)
    expect(shell.background).toBe(true)
    expect(outer.background).toBe(false)
    shell.close()
    outer.close()
  })

  it('times out an unanswered card without resuming it or returning a pending identity', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
    const execution = new Foreground({ waitMs: 20, timeoutMs: 1000, handoff: vi.fn() })
    execution.start()
    const answer = Promise.withResolvers<HostToolResult>()
    const opened = Promise.withResolvers<void>()
    const { host } = fixture(['ask_user_question'], (request) =>
      waitForUser(request, answer.promise, opened.resolve, 15),
    )
    const timed = expect(
      host.invoke({ ...root, execution }, 'ask_user_question', {}),
    ).rejects.toMatchObject({
      code: 'interaction_timeout',
    })
    await opened.promise
    await vi.advanceTimersByTimeAsync(15)
    await timed
    answer.resolve({ value: { answers: [{ id: 'late', selected: ['yes'] }] } })
    expect(execution.background).toBe(false)
    const pending = fixture(['ask_user_question'], async () => ({
      value: { pending: true, callId: 'private-call' },
    }))
    await expect(
      pending.host.invoke({ ...root, execution }, 'ask_user_question', {}),
    ).rejects.toMatchObject({
      code: 'interaction_timeout',
      message: 'The question expired before the user answered',
    })
    execution.close()
  })

  it('does not dispatch a question after the foreground was lost or from a delegated caller', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
    const execution = new Foreground({ waitMs: 20, timeoutMs: 1000, handoff: vi.fn() })
    execution.start()
    const dispatch = vi.fn<HostToolPort['dispatch']>(async () => ({ value: null }))
    const { host } = fixture(['ask_user_question'], dispatch)
    await expect(
      host.invoke({ ...root, execution, agentId: 'delegated' }, 'ask_user_question', {}),
    ).rejects.toMatchObject({ code: 'interaction_unavailable' })
    await vi.advanceTimersByTimeAsync(20)
    await expect(
      host.invoke({ ...root, execution }, 'ask_user_question', {}),
    ).rejects.toMatchObject({ code: 'interaction_unavailable' })
    expect(dispatch).not.toHaveBeenCalled()
    execution.close()
  })
})
