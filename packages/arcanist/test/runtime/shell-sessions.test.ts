import {
  CAPABILITY_SCOPED_RELOAD,
  CAPABILITY_SHELL_SESSION_BASH,
  METHOD_RELOAD_COMMIT,
  METHOD_RELOAD_PREVIEW,
  METHOD_SHELL_RELEASE,
  METHOD_SHELL_RUN,
  METHOD_SHELL_START,
  METHOD_WORKSPACE_LIST,
  REASON_SHELL_QUEUE_STALE,
  REASON_SHELL_STATE_LOST,
  SigilError,
} from 'sigil'
import { describe, expect, it } from 'vitest'

import { MemoryAgentAccessStore } from '#arcanist/domain/access'
import { isRecord } from '#arcanist/domain/json'
import { ProgramSession, programValue } from '#arcanist/program/session'
import { ProgramBudget } from '#arcanist/runtime/budget'
import { createArcanist } from '#arcanist/runtime/compose'

import { rpcFixture } from '../support/rpc.js'
import { unusedWait } from '../support/wait.js'

import type { ReloadCommitResult, ReloadPreviewResult, RequestBinding, ShellRunResult } from 'sigil'

import type { Arcanist, RuntimePorts, ShellLink } from '#arcanist/runtime/types'
import type { CallContext } from '#arcanist/tools/spec'

interface Request {
  readonly generation: number
  readonly method: string
  readonly params: Record<string, unknown>
  readonly binding?: RequestBinding
  readonly agent?: string
}

function answer({ method, params }: Request): unknown {
  const session =
    typeof params.session === 'string'
      ? { workdir: typeof params.workdir === 'string' ? params.workdir : '/srv/repo/src' }
      : undefined
  if (method === METHOD_SHELL_RELEASE) return {}
  if (method === METHOD_SHELL_START) return { id: 'job-1', workdir: '/work', resolved_as: 'bash' }
  if (method !== METHOD_SHELL_RUN) throw new Error(`unexpected shell method ${method}`)
  const output = {
    stdout: 'done\r\n',
    stderr: '',
    exit_code: 7,
    signal: null,
    ...(session ? { session } : {}),
  }
  const result: ShellRunResult = {
    resolved_as: 'bash',
    tail: { stdout: 'done\n', stderr: '' },
    facts: {
      bytes_seen: 6,
      bytes_kept: 6,
      total_lines: 1,
      head_dropped: false,
      partial_first_line: false,
      source_complete: true,
      exit_code: 7,
    },
    ...(session === undefined ? {} : { session }),
    ...(params.program_bytes === undefined
      ? {}
      : { program: { status: 'complete', value: output } }),
  }
  return result
}

function fixture(options: Pick<RuntimePorts, 'shellCommands' | 'beforeAgentUse'> = {}) {
  const access = new MemoryAgentAccessStore()
  access.registerRoot('agent')
  access.registerRoot('child')
  const requests: Request[] = []
  let reply = answer
  let registration = 'workspace-1'
  const reload: { preview: ReloadPreviewResult; commit: ReloadCommitResult } = {
    preview: {
      revision: 'reload-1',
      configuration: 'cfg-1',
      affected: [],
      notify_agents: [],
    },
    commit: {
      registration_id: 'workspace-1',
      affected: [],
      notify_agents: [],
      outcomes: [{ component: 'shell', status: 'reset' }],
    },
  }
  const link = (generation: number, resident: boolean): ShellLink => {
    const rpc = rpcFixture((_node, method, params, requestOptions) => {
      if (!isRecord(params)) throw new Error('shell RPC expects an object')
      const request: Request = {
        generation,
        method,
        params,
        agent: requestOptions?.agent,
        binding: requestOptions?.binding,
      }
      requests.push(request)
      if (method === METHOD_RELOAD_PREVIEW) return reload.preview
      if (method === METHOD_RELOAD_COMMIT) return reload.commit
      return reply(request)
    })
    return {
      generation,
      lifetime: new AbortController().signal,
      supports: (feature) =>
        resident &&
        (feature === CAPABILITY_SHELL_SESSION_BASH || feature === CAPABILITY_SCOPED_RELOAD),
      request: (method, params, { agent, binding, deadlineMs, signal }) =>
        rpc.request('alpha', method, params, { agent, binding, deadlineMs, signal }),
    }
  }
  let current = link(1, true)
  const core = createArcanist({
    ...options,
    access,
    shellLink: (id) => (id === 'alpha-id' ? current : undefined),
    rpc: rpcFixture((_node, method) => {
      if (method !== METHOD_WORKSPACE_LIST)
        throw new Error(`unexpected non-shell request ${method}`)
      return {
        workspaces: [
          {
            name: 'repo',
            path: '/srv/repo',
            registration,
            lifecycle: 'open',
            status: 'running',
            holder_count: 1,
            lsp: [],
            mcp: [],
          },
        ],
      }
    }),
    registry: {
      list: async () => [{ name: 'alpha', nodeId: 'alpha-id', online: true }],
      info: async () => ({ name: 'alpha', nodeId: 'alpha-id', online: true }),
      nodeId: (name) => (name === 'alpha' ? 'alpha-id' : undefined),
    },
    global: {
      async list() {
        return []
      },
      async read() {
        throw new Error('unexpected global read')
      },
      async write() {
        throw new Error('unexpected global write')
      },
      async delete() {
        throw new Error('unexpected global delete')
      },
    },
    image: {
      async read() {
        throw new Error('unexpected image read')
      },
    },
    wait: unusedWait,
    clock: { now: () => 0 },
    metrics: { observe: () => {} },
  })
  const instance = {}
  const call: CallContext = {
    agentId: 'agent',
    agentInstance: instance,
    signal: new AbortController().signal,
    log: () => {},
  }
  core.claimShellAgent(call.agentId, instance)
  const tools = new Map(core.toolSpecs.map((tool) => [tool.name, tool]))
  function invoke(name: string, args: object, context = call) {
    const tool = tools.get(name)
    if (tool === undefined) throw new Error(`missing ${name} tool`)
    return tool.execute(args, core.contextFor(context))
  }
  return {
    core,
    access,
    requests,
    call,
    reload,
    invoke,
    run: (args: object, context?: CallContext) =>
      invoke('shell', { target: 'node:alpha', ...args }, context),
    reconnect(generation: number, resident = true) {
      current = link(generation, resident)
    },
    registerWorkspace(value: string) {
      registration = value
      return invoke('ws_ls', {})
    },
    replyWith(handler: typeof reply) {
      reply = handler
    },
  }
}

function budget(): ProgramBudget {
  return new ProgramBudget({
    maxBytes: 8_192,
    maxCalls: 10,
    perAgent: 1,
    perNode: 1,
    perService: 1,
  })
}

const node = 'node:alpha'
const storedState = { workdir: '/srv/repo/src' }

function programRunner(core: Arcanist, call: CallContext, limiter: ProgramBudget) {
  const sdk = new ProgramSession(core)
  const context = { ...call, program: { maxBytes: 1_024, budget: limiter } }
  return (command: string, args: object = {}) =>
    sdk.invoke(context, {
      target: node,
      handle: 0,
      method: 'shell',
      args: { command, ...args },
    })
}

describe('foreground shell authority', () => {
  it('shares one resident route with Code Mode but does not lend it to a different Agent, fresh or job', async () => {
    const h = fixture()
    await h.registerWorkspace('workspace-1')
    const direct = await h.run({ target: 'ws:repo', command: 'cd src' })
    expect(direct.text).toContain('Shell cwd: "/srv/repo/src"')
    const sdk = new ProgramSession(h.core)
    const output = await sdk.invoke(h.call, {
      handle: 0,
      target: 'ws:repo',
      method: 'shell',
      args: { command: 'pwd' },
    })
    expect(programValue(output)).toEqual({
      stdout: 'done\r\n',
      stderr: '',
      exit_code: 7,
      signal: null,
      session: storedState,
    })
    const [first, next] = h.requests
    expect(first?.binding).toEqual({
      node_id: 'alpha-id',
      workspace: 'repo',
      registration: 'workspace-1',
    })
    expect(next?.binding).toEqual(first?.binding)
    expect(first?.params.session).toEqual(expect.any(String))
    expect(next?.params.session).toEqual(first?.params.session)

    const child = {}
    h.core.claimShellAgent('child', child)
    await h.run(
      { target: 'ws:repo', command: 'pwd' },
      { ...h.call, agentId: 'child', agentInstance: child },
    )
    expect(h.requests[2]?.params.session).not.toEqual(first?.params.session)
    const fresh = await h.run({ target: 'ws:repo', command: 'pwd', fresh: true })
    expect(fresh.value).not.toHaveProperty('session')
    expect(h.requests[3]?.params).toHaveProperty('fresh', true)
    expect(h.requests[3]?.params).not.toHaveProperty('session')
    await h.run({ command: 'job', run_in_background: true, fresh: true })
    expect(h.requests[4]?.method).toBe(METHOD_SHELL_START)
    for (const field of ['session', 'fresh', 'timeout_ms'])
      expect(h.requests[4]?.params).not.toHaveProperty(field)
    await h.run({ target: 'ws:repo', command: 'pwd' })
    expect(h.requests[5]?.params.session).toBe(first?.params.session)
  })

  it('retires the old incarnation before a queued command and refuses an old caller with a reused id', async () => {
    const h = fixture()
    await h.run({ command: 'initial-state' })
    const oldSession = h.requests[0]?.params.session
    const limiter = budget()
    const hold = await limiter.acquire({ agent: 'agent' })
    try {
      const waiting = h.run(
        { command: 'must-not-run', workdir: '/work' },
        {
          ...h.call,
          program: { maxBytes: 1_024, budget: limiter },
        },
      )
      // The old dsh Agent disappears while its permission row and stable id remain reusable.
      const replacement = {}
      h.core.claimShellAgent('agent', replacement)
      await expect(waiting).resolves.toMatchObject({ isError: true })
      expect(h.requests.map(({ method }) => method)).toEqual([
        METHOD_SHELL_RUN,
        METHOD_SHELL_RELEASE,
      ])
      expect(h.requests[1]).toMatchObject({ agent: 'agent', params: { session: oldSession } })
      await expect(h.run({ command: 'old-caller' })).resolves.toMatchObject({
        value: { code: 'target_denied', data: { reason: 'shell_authority_ended' } },
      })
      await h.run({ command: 'new-caller' }, { ...h.call, agentInstance: replacement })
      expect(h.requests[2]?.params.session).toEqual(expect.any(String))
      expect(h.requests[2]?.params.session).not.toBe(oldSession)
    } finally {
      hold.release()
      limiter.close()
    }
  })

  it('never transmits an admitted call onto a replacement link or silently uses the replacement cwd', async () => {
    const h = fixture()
    await h.run({ command: 'initialize' })
    const limiter = budget()
    const held = await limiter.acquire({ agent: 'agent' })
    const pending = h.run(
      { command: 'old-explicit', workdir: '/work' },
      {
        ...h.call,
        program: { maxBytes: 1_024, budget: limiter },
      },
    )
    h.reconnect(2)
    held.release()
    await expect(pending).resolves.toMatchObject({ isError: true })
    const omitted = await h.run({ command: 'old-cwd-dependent' })
    expect(omitted.value).toMatchObject({
      code: 'precondition_failed',
      data: { reason: REASON_SHELL_STATE_LOST },
    })
    expect(omitted.text).toContain('Supply an explicit workdir')
    expect(h.requests).toHaveLength(1)
    const rebuilt = await h.run({ command: 'new-workdir', workdir: '/work' })
    expect(rebuilt.value).toMatchObject({
      session: { workdir: '/work', reset: 'the node connection changed' },
    })
    expect(h.requests[1]?.generation).toBe(2)
    expect((await h.run({ command: 'new-cwd' })).isError).toBeUndefined()
    limiter.close()
  })

  it('withdraws host-queued work after a node-side reset, even with explicit cwd', async () => {
    const h = fixture()
    const reset = 'the workspace environment changed'
    const entered = Promise.withResolvers<void>()
    const finish = Promise.withResolvers<void>()
    h.replyWith(async (request) => {
      if (request.params.command !== 'discover-reset') return answer(request)
      entered.resolve()
      await finish.promise
      throw new SigilError('precondition_failed', reset, {
        delivery: 'answered',
        data: { reason: REASON_SHELL_STATE_LOST, session: { workdir: '/work', reset } },
      })
    })
    await h.run({ command: 'initialize' })
    const observing = h.run({ command: 'discover-reset' })
    await entered.promise
    const waiting = h.run({ command: 'stale-write', workdir: '/work' })
    finish.resolve()
    await observing
    await expect(waiting).resolves.toMatchObject({
      value: { data: { reason: REASON_SHELL_QUEUE_STALE, reset } },
    })
    expect(h.requests.map(({ params }) => params.command)).toEqual(['initialize', 'discover-reset'])
    const refused = await h.run({ command: 'previous-dir' })
    expect(refused.value).toMatchObject({
      code: 'precondition_failed',
      data: { reason: REASON_SHELL_STATE_LOST, session: { workdir: '/work', reset } },
    })
    const sdk = new ProgramSession(h.core)
    const result = await sdk.invoke(h.call, {
      target: node,
      handle: 0,
      method: 'shell',
      args: { command: 'rebuild', workdir: '/work' },
    })
    expect(programValue(result)).toMatchObject({ session: { workdir: '/work', reset } })
  })

  it('does not run in a reopened workspace without a new directory decision', async () => {
    const h = fixture()
    await h.registerWorkspace('workspace-1')
    const workspace = 'ws:repo'
    await h.run({ target: workspace, command: 'cd src' })
    await h.registerWorkspace('workspace-2')
    expect((await h.run({ target: workspace, command: 'must-not-run' })).value).toMatchObject({
      data: { reason: REASON_SHELL_STATE_LOST },
    })
    expect(h.requests).toHaveLength(1)
    const rebuilt = await h.run({ target: workspace, command: 'pwd', workdir: '.' })
    expect(rebuilt.text).toContain('the workspace registration changed')
    expect(h.requests[1]).toMatchObject({
      method: METHOD_SHELL_RELEASE,
      params: { session: h.requests[0]?.params.session },
    })
    expect(h.requests[2]?.binding).toMatchObject({ registration: 'workspace-2' })
  })

  it('reserves foreground order before bridge discovery without holding fresh calls', async () => {
    const catalog = Promise.withResolvers<void>()
    const continueCatalog = Promise.withResolvers<void>()
    let opening = 0
    const h = fixture({
      async shellCommands() {
        if (++opening === 1) {
          catalog.resolve()
          await continueCatalog.promise
        }
        return undefined
      },
    })
    const first = h.run({ command: 'first' })
    await catalog.promise
    const second = h.run({ command: 'second' })
    await h.run({ command: 'isolated', fresh: true })
    expect(h.requests.map(({ params }) => params.command)).toEqual(['isolated'])
    continueCatalog.resolve()
    await Promise.all([first, second])
    expect(h.requests.map(({ params }) => params.command)).toEqual(['isolated', 'first', 'second'])
  })

  it('rechecks target grants before sending the next accepted command', async () => {
    const entered = Promise.withResolvers<void>()
    const finish = Promise.withResolvers<void>()
    const h = fixture()
    h.replyWith(async (request) => {
      if (request.params.command === 'first') {
        entered.resolve()
        await finish.promise
      }
      return answer(request)
    })
    const running = h.run({ command: 'first' })
    await entered.promise
    const queued = h.run({ command: 'must-not-run' })
    await h.access.registerManaged('agent', { permissions: { allow: [] } })
    finish.resolve()
    expect((await running).isError).toBeUndefined()
    expect((await queued).value).toMatchObject({ code: 'target_denied' })
    expect(h.requests.map(({ params }) => params.command)).toEqual(['first'])
  })

  it('retires an uncertain exchange without retiring other targets or retrying it', async () => {
    const h = fixture()
    await h.registerWorkspace('workspace-1')
    const workspace = 'ws:repo'
    await h.run({ command: 'node-state' })
    await h.run({ target: workspace, command: 'workspace-state' })
    h.replyWith((request) => {
      if (request.params.command === 'uncertain')
        throw new SigilError('cancelled', 'stopped waiting', { delivery: 'sent' })
      return answer(request)
    })
    const interrupted = await h.run({ target: workspace, command: 'uncertain' })
    expect(interrupted.execution?.recovery).toBe('unknown')
    const wsSession = h.requests[1]?.params.session
    expect(h.requests[3]).toMatchObject({
      method: METHOD_SHELL_RELEASE,
      params: { session: wsSession },
    })
    expect((await h.run({ target: workspace, command: 'must-not-run' })).value).toMatchObject({
      data: { reason: REASON_SHELL_STATE_LOST },
    })
    await h.run({ command: 'node-state-still-available' })
    expect(h.requests[4]?.params.session).toBe(h.requests[0]?.params.session)
    await h.run({ target: workspace, command: 'explicit-rebuild', workdir: '.' })
    expect(h.requests[5]?.params.session).not.toBe(wsSession)
    expect(h.requests.filter(({ params }) => params.command === 'uncertain')).toHaveLength(1)
  })

  it('withdraws an unpublished shell if its Agent leaves the mode during bridge preparation', async () => {
    const entering = Promise.withResolvers<AbortSignal>()
    const continueOpening = Promise.withResolvers<void>()
    let closed = false
    const h = fixture({
      async shellCommands({ signal }) {
        entering.resolve(signal)
        await continueOpening.promise
        return {
          commands: { channel: 'old-channel', names: [] },
          close: () => {
            closed = true
          },
        }
      },
    })
    const run = h.run({ command: 'must-not-run' })
    const signal = await entering.promise
    h.core.releaseShellAgent(h.call.agentId)
    expect(signal.aborted).toBe(true)
    continueOpening.resolve()
    await expect(run).resolves.toMatchObject({ value: { code: 'target_denied' } })
    expect(closed).toBe(true)
    expect(h.requests).toEqual([])
  })

  it('charges time waiting in the Code Mode queue and does not start an expired command', async () => {
    const h = fixture()
    const limiter = budget()
    const held = await limiter.acquire({ agent: 'agent' })
    try {
      const expired = await h.run(
        { command: 'must-not-run', timeout_ms: 10 },
        {
          ...h.call,
          program: { maxBytes: 1_024, budget: limiter },
        },
      )
      expect(expired.value).toMatchObject({ code: 'timeout', data: { dispatched: false } })
      expect(expired.execution?.recovery).toBe('not_dispatched')
      expect(h.requests).toEqual([])
    } finally {
      held.release()
      limiter.close()
    }
  })

  it.each(['fresh', 'legacy'] as const)(
    'admits a no-queue %s shell call and withdraws the waiting call when sealed before yielding',
    async (kind) => {
      const h = fixture()
      const args = kind === 'fresh' ? { fresh: true } : {}
      if (kind === 'legacy') h.reconnect(2, false)
      const limiter = budget()
      const send = programRunner(h.core, h.call, limiter)
      try {
        const first = send('first', args)
        const waiting = send('waiting', args)
        limiter.sealAdmission()
        const [admitted, withdrawn] = await Promise.all([first, waiting])
        expect(admitted.isError).toBeUndefined()
        expect(programValue(admitted)).toMatchObject({ stdout: 'done\r\n' })
        expect(withdrawn.isError).toBe(true)
        expect(withdrawn.value).toMatchObject({
          code: 'cancelled',
          data: { reason: 'closed', dispatched: false },
        })
        expect(h.requests.map(({ params }) => params.command)).toEqual(['first'])
      } finally {
        limiter.close()
      }
    },
  )

  it('admits the first resident same-lane shell and sends no later command after an immediate seal', async () => {
    const h = fixture()
    const limiter = budget()
    const send = programRunner(h.core, h.call, limiter)
    try {
      const first = send('first')
      const later = send('later')
      limiter.sealAdmission()
      const [admitted, refused] = await Promise.all([first, later])
      expect(admitted.isError).toBeUndefined()
      expect(programValue(admitted)).toMatchObject({ stdout: 'done\r\n' })
      expect(refused.isError).toBe(true)
      expect(refused.value).toMatchObject({
        code: 'cancelled',
        data: { reason: 'closed', dispatched: false },
      })
      expect(h.requests.map(({ params }) => params.command)).toEqual(['first'])
    } finally {
      limiter.close()
    }
  })

  it('does not opt in to wire persistence on a legacy v4 connection', async () => {
    const h = fixture()
    h.reconnect(2, false)
    const first = await h.run({ command: 'one-shot' })
    expect(first.text).toContain('Shell state is not retained')
    await h.run({ command: 'explicit-one-shot', fresh: true })
    expect(h.requests).toHaveLength(2)
    for (const { params } of h.requests) {
      expect(params).not.toHaveProperty('session')
      expect(params).not.toHaveProperty('fresh')
    }
  })

  it('fences queued shell bridge preparation across a selective reset and acknowledges loss', async () => {
    const entered = Promise.withResolvers<void>()
    const gate = Promise.withResolvers<void>()
    let opens = 0
    const h = fixture({
      async shellCommands() {
        if (++opens === 2) {
          entered.resolve()
          await gate.promise
        }
        return undefined
      },
    })
    await h.run({ command: 'initialize' })
    const oldSession = h.requests[0]?.params.session
    const pending = h.run({ command: 'old-relative' })
    await entered.promise
    const reloaded = await h.invoke('reload', {
      target: 'node:alpha',
      component: 'shell',
      timeout_ms: 2_000,
    })
    expect(reloaded.isError).toBeUndefined()
    expect(h.requests.filter(({ method }) => method === METHOD_RELOAD_COMMIT)).toHaveLength(1)
    gate.resolve()
    expect((await pending).value).toMatchObject({
      code: 'precondition_failed',
      data: { reason: REASON_SHELL_QUEUE_STALE },
    })
    expect(h.requests.some(({ params }) => params.command === 'old-relative')).toBe(false)
    expect(h.requests.some(({ method }) => method === METHOD_SHELL_RELEASE)).toBe(true)
    const lost = await h.run({ command: 'omitted-workdir' })
    expect(lost.value).toMatchObject({
      code: 'precondition_failed',
      data: { reason: REASON_SHELL_STATE_LOST },
    })
    expect(lost.text).toContain('the shell was reloaded')
    const rebuilt = await h.run({ command: 'explicit-workdir', workdir: '/work' })
    expect(rebuilt.isError).toBeUndefined()
    expect(rebuilt.value).toMatchObject({
      session: { workdir: '/work', reset: 'the shell was reloaded' },
    })
    const runs = h.requests.filter(({ method }) => method === METHOD_SHELL_RUN)
    expect(runs.at(-1)?.params.session).not.toBe(oldSession)
  })

  it('retires every workspace holder shell route on an acknowledged full reload', async () => {
    const h = fixture()
    await h.registerWorkspace('workspace-1')
    const child = {}
    h.core.claimShellAgent('child', child)
    const childCall: CallContext = { ...h.call, agentId: 'child', agentInstance: child }
    await h.run({ target: 'ws:repo', command: 'agent-state' })
    await h.run({ target: 'ws:repo', command: 'child-state' }, childCall)
    const before = h.requests
      .filter(({ method }) => method === METHOD_SHELL_RUN)
      .map(({ params }) => String(params.session))
    h.reload.commit = {
      registration_id: 'workspace-2',
      affected: [],
      notify_agents: ['child'],
      outcomes: [
        { component: 'env', status: 'reset' },
        { component: 'shell', status: 'reset' },
      ],
    }
    const reloaded = await h.invoke('reload', {
      target: 'ws:repo',
      component: 'all',
      timeout_ms: 2_000,
    })
    expect(reloaded.isError).toBeUndefined()
    expect(h.requests.filter(({ method }) => method === METHOD_SHELL_RELEASE)).toHaveLength(2)
    const lostRuns = await Promise.all([
      h.run({ target: 'ws:repo', command: 'omitted-agent' }, h.call),
      h.run({ target: 'ws:repo', command: 'omitted-child' }, childCall),
    ])
    for (const lost of lostRuns) {
      expect(lost.value).toMatchObject({
        code: 'precondition_failed',
        data: { reason: REASON_SHELL_STATE_LOST },
      })
      expect(lost.text).toContain('the workspace registration changed')
    }
    const rebuilt = await h.run({ target: 'ws:repo', command: 'rebuild', workdir: '.' })
    expect(rebuilt.isError).toBeUndefined()
    const runs = h.requests.filter(({ method }) => method === METHOD_SHELL_RUN)
    const last = runs.at(-1)
    expect(last?.binding).toMatchObject({ registration: 'workspace-2' })
    expect(before).not.toContain(last?.params.session)
  })

  it('holds direct shell admission behind the host usage gate and rechecks binding', async () => {
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    let calls = 0
    const h = fixture({
      async beforeAgentUse(agent, nodeAlias, signal) {
        calls += 1
        expect(agent).toBe('agent')
        expect(nodeAlias).toBe('alpha')
        expect(signal.aborted).toBe(false)
        entered.resolve()
        await release.promise
      },
    })
    await h.registerWorkspace('workspace-1')
    const pending = h.run({ target: 'ws:repo', command: 'must-not-run' })
    await entered.promise
    expect(h.requests).toEqual([])
    await h.registerWorkspace('workspace-2')
    release.resolve()
    const outcome = await pending
    expect(outcome.isError).toBe(true)
    expect(outcome.value).toMatchObject({
      code: 'precondition_failed',
      data: { reason: 'stale_registration' },
    })
    expect(h.requests).toEqual([])
    expect(calls).toBe(1)
  })
})
