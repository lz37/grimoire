import { CAPABILITY_SCOPED_RELOAD, METHOD_RELOAD_COMMIT, METHOD_RELOAD_PREVIEW } from 'sigil'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { MemoryAgentAccessStore } from '#arcanist/domain/access'
import { isRecord } from '#arcanist/domain/json'

import { rpcFixture } from '../support/rpc.js'

import { composedRuntime } from './target-stages-fixture.js'

import type { ReloadCommitResult, ReloadPreviewResult } from 'sigil'

function affected(agent: string) {
  return {
    agent,
    impacts: [{ component: 'mcp' as const, server: `svc-${agent}` }],
  }
}

function setup() {
  const access = new MemoryAgentAccessStore()
  const instances = new Map<string, object>()
  const notices: { to: string; text: string }[] = []
  const state: ReloadPreviewResult = {
    configuration: 'first',
    revision: '1',
    affected: [affected('bob')],
    notify_agents: [],
  }
  const accepted: string[] = []
  let barrier: Promise<void> | undefined
  let previews = 0
  const { call, arcanist } = composedRuntime(access, {
    reload: {
      reloadNotice(to, instance, text) {
        if (instances.get(to) !== instance) return false
        notices.push({ to, text })
        return true
      },
      sameTree: (x, y) => x !== 'other' && y !== 'other',
      global: {
        async previewReload() {
          previews += 1
          await barrier
          return state
        },
        async reload(server, { consent }) {
          if (!consent) throw new Error('unfenced reload')
          consent.admit()
          accepted.push(consent.revision)
          return [{ server: server ?? 'shared', status: 'running', action: 'restarted' }]
        },
      },
    },
  })
  for (const id of ['alice', 'bob', 'charlie', 'other']) {
    const instance = {}
    instances.set(id, instance)
    access.registerRoot(id)
    arcanist.claimShellAgent(id, instance)
  }
  const reload = (options = {}, signal?: AbortSignal) =>
    call('reload', { target: 'global', ...options }, 'alice', {
      agentInstance: instances.get('alice'),
      ...(signal ? { signal } : {}),
    })
  async function ask(signal?: AbortSignal) {
    const response = await reload({ reason: 'Rotate private endpoint', timeout_ms: 6000 }, signal)
    if (!isRecord(response.value) || typeof response.value.request !== 'string')
      throw new Error(response.text)
    return response.value.request
  }
  const reply = (id: string, request: string, decision = 'approve', options = {}) =>
    call('reload_reply', { request, decision, ...options }, id, {
      agentInstance: instances.get(id),
    })
  return {
    arcanist,
    access,
    state,
    accepted,
    notices,
    instances,
    reload,
    ask,
    reply,
    pause: () => {
      const deferred = Promise.withResolvers<void>()
      barrier = deferred.promise
      return deferred.resolve
    },
    previews: () => previews,
  }
}

afterEach(() => vi.useRealTimers())

describe('reload coordination', () => {
  it('never widens invalid combinations to the entire target', async () => {
    const { reload, notices, accepted } = setup()
    for (const input of [
      { server: 'svc-bob' },
      { component: 'all', server: 'svc-bob' },
      { component: 'shell' },
      { component: 'lsp' },
      { component: 'mcp', server: ' ' },
      { component: 'mcp', server: '*' },
      { component: 'env' },
      { timeout_ms: 0 },
      { timeout_ms: 2147478648 },
      { target: undefined },
    ]) {
      // oxlint-disable-next-line no-await-in-loop -- each invalid combination is rejected before the next
      expect((await reload(input)).isError, JSON.stringify(input)).toBe(true)
    }
    expect(notices).toEqual([])
    expect(accepted).toEqual([])
  })

  it('gives only impact facts before asking, recomputes them on retry, and skips a vanished impact', async () => {
    const { reload, state, notices, accepted } = setup()
    for (const input of [{}, { reason: '   ' }]) {
      // oxlint-disable-next-line no-await-in-loop -- each invalid reason previews before the next
      const response = await reload(input)
      expect(response.value).toMatchObject({
        code: 'precondition_failed',
        data: {
          reason: 'reload_reason_required',
          affected_agents: 1,
          affected_resources: ['mcp:svc-bob'],
        },
      })
    }
    expect(notices).toEqual([])
    expect(accepted).toEqual([])
    state.affected = []
    expect((await reload({ reason: 'Done' })).value).toMatchObject({
      status: 'completed',
      outcomes: [{ server: 'shared', status: 'restarted' }],
    })
    expect(notices).toEqual([])
    expect(accepted).toEqual(['1'])
  })

  it('requires every actual voter, addresses their own impacts and does not treat defer as a vote', async () => {
    const { state, accepted, ask, notices, reply } = setup()
    state.affected.push(affected('charlie'))
    const id = await ask()
    expect(notices.map(({ to }) => to)).toEqual(['bob', 'charlie'])
    expect(notices[0].text).toContain('mcp:svc-bob')
    expect(notices[0].text).not.toContain('charlie')
    expect(notices[1].text).not.toContain('svc-bob')
    expect((await reply('other', id)).isError).toBe(true)
    expect((await reply('alice', id)).isError).toBe(true)
    expect((await reply('bob', id, 'defer', { reason: ' ' })).isError).toBe(true)
    expect((await reply('bob', id, 'reject')).isError).toBe(true)
    expect((await reply('bob', id, 'approve', { retry_after_ms: 100 })).isError).toBe(true)
    expect(
      (await reply('bob', id, 'defer', { reason: 'busy', retry_after_ms: 300 })).value,
    ).toMatchObject({ status: 'deferred' })
    expect(notices.at(-1)?.text).toContain('busy')
    for (let index = 0; index < 2; index++) {
      // oxlint-disable-next-line no-await-in-loop -- each approval answer settles before the next reply
      expect((await reply('charlie', id)).value).toMatchObject({ status: 'approved' })
    }
    expect((await reply('charlie', id, 'reject', { reason: 'too late' })).isError).toBe(true)
    expect(accepted).toEqual([])
    state.revision = 'updated'
    await reply('bob', id)
    await vi.waitFor(() => expect(notices.at(-1)?.text).toContain(`[reload ${id}] completed`))
    expect((await reply('bob', id)).isError).toBe(true)
    expect(accepted).toEqual(['updated'])
  })

  it('anonymizes both directions across roots and terminates on a single rejection', async () => {
    const { state, accepted, ask, notices, reply } = setup()
    state.affected.push(affected('other'))
    const id = await ask()
    expect(notices[1].text).not.toMatch(/alice|private endpoint/u)
    await reply('other', id, 'reject', { reason: 'private reason' })
    expect(notices.at(-1)?.to).toBe('alice')
    expect(notices.at(-1)?.text).toContain('rejected')
    expect(notices.at(-1)?.text).not.toContain('private reason')
    expect((await reply('bob', id)).isError).toBe(true)
    expect(accepted).toEqual([])
  })

  it('does not extend five minutes on defer or on a suggestion to wait', async () => {
    vi.useFakeTimers()
    const { accepted, ask, notices, reply } = setup()
    const id = await ask()
    await vi.advanceTimersByTimeAsync(299_999)
    await reply('bob', id, 'defer', { reason: 'not ready', retry_after_ms: 5000 })
    await vi.advanceTimersByTimeAsync(1)
    expect(notices.at(-1)?.text).toContain('expired')
    expect((await reply('bob', id)).isError).toBe(true)
    expect(accepted).toEqual([])
  })

  it.each(['changed configuration', 'revoked', 'aborted', 'released', 'restarted'])(
    'never submits stale consent when %s during the final preview',
    async (fault) => {
      const { arcanist, access, instances, accepted, ask, reply, state, pause } = setup()
      const stop = new AbortController()
      const id = await ask(stop.signal)
      const resume = pause()
      await reply('bob', id)
      if (fault === 'changed configuration') state.configuration = 'another endpoint'
      if (fault === 'revoked') await access.remove('alice')
      if (fault === 'aborted') stop.abort()
      if (fault === 'released') arcanist.releaseShellAgent('alice', instances.get('alice'))
      if (fault === 'restarted') arcanist.disposeShellAgents()
      resume()
      await vi.waitFor(async () => expect((await reply('bob', id)).isError).toBe(true))
      expect(accepted).toEqual([])
    },
  )

  it('reissues consent for an additional resource user without applying old replies to the new request', async () => {
    const { accepted, ask, notices, state, reply, pause } = setup()
    const id = await ask()
    const resume = pause()
    await reply('bob', id)
    state.affected.push(affected('charlie'))
    resume()
    await vi.waitFor(() => expect(notices.at(-1)?.text).toContain('impact changed'))
    const request = notices.at(-1)?.text.split('pending ')[1]
    if (!request) throw new Error('missing replacement request')
    expect((await reply('charlie', id)).isError).toBe(true)
    await reply('charlie', request)
    expect(accepted).toEqual([])
    await reply('bob', request)
    await vi.waitFor(() => expect(accepted).toEqual(['1']))
  })

  it('keeps the original caller abort across a changed-impact reissue', async () => {
    const { accepted, ask, notices, state, reply, pause } = setup()
    const stop = new AbortController()
    const id = await ask(stop.signal)
    const resume = pause()
    await reply('bob', id)
    state.affected.push(affected('charlie'))
    resume()
    await vi.waitFor(() => expect(notices.at(-1)?.text).toContain('impact changed'))
    const request = notices.at(-1)?.text.split('pending ')[1]
    if (!request) throw new Error('missing replacement request')
    stop.abort()
    await vi.waitFor(() => expect(notices.at(-1)?.text).toContain(`[reload ${request}] cancelled`))
    expect((await reply('bob', request)).isError).toBe(true)
    expect((await reply('charlie', request)).isError).toBe(true)
    expect(accepted).toEqual([])
  })

  it('requires fresh consent when a generation changes without changing the visible impact', async () => {
    const { accepted, ask, notices, state, reply, pause } = setup()
    state.affected = [
      { ...affected('bob'), impacts: [{ component: 'shell', generation: 'gen-1' }] },
    ]
    const id = await ask()
    expect(notices[0]?.text).toContain('shell')
    expect(notices[0]?.text).not.toContain('gen-1')
    const resume = pause()
    await reply('bob', id)
    state.affected = [
      { ...affected('bob'), impacts: [{ component: 'shell', generation: 'gen-2' }] },
    ]
    resume()
    await vi.waitFor(() => expect(notices.at(-1)?.text).toContain('impact changed'))
    const request = notices.at(-1)?.text.split('pending ')[1]
    if (!request) throw new Error('missing replacement request')
    expect(request).not.toBe(id)
    expect((await reply('bob', id)).isError).toBe(true)
    expect(accepted).toEqual([])
    await reply('bob', request)
    await vi.waitFor(() => expect(accepted).toEqual(['1']))
  })

  it('holds a vanished voter, then commits after confirmed release removes its dependency', async () => {
    const { arcanist, instances, accepted, ask, notices, state, reply, previews } = setup()
    const id = await ask()
    const before = previews()
    arcanist.releaseShellAgent('bob', instances.get('bob'))
    await vi.waitFor(() => expect(previews()).toBeGreaterThan(before))
    expect(accepted).toEqual([])
    expect(notices.some(({ text }) => text.includes('not submitted'))).toBe(false)
    expect((await reply('bob', id)).isError).toBe(true)
    state.affected = []
    arcanist.releaseConfirmed('bob', instances.get('bob'))
    await vi.waitFor(() => expect(accepted).toEqual(['1']))
    await vi.waitFor(() => expect(notices.at(-1)?.text).toContain(`[reload ${id}] completed`))
  })

  it('holds a vanished voter until the original expiry when the dependency remains', async () => {
    vi.useFakeTimers()
    const { arcanist, instances, accepted, ask, notices } = setup()
    await ask()
    arcanist.releaseShellAgent('bob', instances.get('bob'))
    await vi.advanceTimersByTimeAsync(10)
    expect(accepted).toEqual([])
    await vi.advanceTimersByTimeAsync(300_000)
    expect(notices.at(-1)?.text).toContain('expired')
  })

  it('observes accepted node reload completion past caller timeout and refreshes registration once', async () => {
    const access = new MemoryAgentAccessStore()
    const instances = new Map<string, object>()
    const notices: Array<{ readonly to: string; readonly text: string }> = []
    let preview: ReloadPreviewResult = {
      revision: 'rev-1',
      configuration: 'cfg-1',
      affected: [],
      notify_agents: ['charlie'],
    }
    const commit = Promise.withResolvers<ReloadCommitResult>()
    const requests: Array<{
      readonly method: string
      readonly params: unknown
      readonly deadline?: number
    }> = []
    const rpc = rpcFixture((_node, method, params, options) => {
      requests.push({
        method,
        params,
        ...(options?.deadlineMs === undefined ? {} : { deadline: options.deadlineMs }),
      })
      if (method === METHOD_RELOAD_PREVIEW) return preview
      if (method === METHOD_RELOAD_COMMIT) return commit.promise
      throw new Error(`unexpected ${method}`)
    })
    const link = {
      generation: 1,
      lifetime: new AbortController().signal,
      supports: (capability: string) => capability === CAPABILITY_SCOPED_RELOAD,
      request: <Result>(method: string, params: unknown, options?: { deadlineMs?: number }) =>
        rpc.request<Result>('alpha', method, params, options),
    }
    const { call, arcanist } = composedRuntime(access, {
      reload: {
        reloadNotice(to, instance, text) {
          if (instances.get(to) !== instance) return false
          notices.push({ to, text })
          return true
        },
        shellLink: (nodeId) => (nodeId === 'alpha-id' ? link : undefined),
      },
    })
    for (const id of ['alice', 'charlie']) {
      const instance = {}
      instances.set(id, instance)
      access.registerRoot(id)
      arcanist.claimShellAgent(id, instance)
    }
    const listed = await call('ws_ls', { target: 'node:alpha' }, 'alice')
    expect(listed.isError).toBeUndefined()
    const pending = call(
      'reload',
      { target: 'ws:repo', component: 'all', timeout_ms: 25 },
      'alice',
      { agentInstance: instances.get('alice') },
    )
    const answer = await pending
    expect(answer.value).toMatchObject({ code: 'timeout', data: { reason: 'reload_in_progress' } })
    expect(requests.filter(({ method }) => method === METHOD_RELOAD_COMMIT)).toHaveLength(1)
    const commitRequest = requests.find(({ method }) => method === METHOD_RELOAD_COMMIT)
    expect(commitRequest?.deadline).toBeGreaterThan(25)
    expect(
      isRecord(commitRequest?.params) &&
        typeof commitRequest.params.timeout_ms === 'number' &&
        commitRequest.params.timeout_ms > 0,
    ).toBe(true)
    commit.resolve({
      registration_id: 'registration-2',
      affected: [],
      notify_agents: ['charlie'],
      outcomes: [{ component: 'mcp', server: 'svc', status: 'restarted' }],
    })
    await vi.waitFor(() =>
      expect(arcanist.locateWorkspace('repo', 'alpha-id')).toMatchObject({
        kind: 'unique',
        registration: 'registration-2',
      }),
    )
    await vi.waitFor(() => expect(notices.filter(({ to }) => to === 'charlie')).toHaveLength(1))
    const charlie = notices.find(({ to }) => to === 'charlie')
    expect(charlie?.text).toContain('[workspace reloaded] ws:repo: completed')
    expect(notices.filter(({ to }) => to === 'alice')).toHaveLength(1)
    preview = { ...preview, revision: 'rev-2' }
    expect(requests.filter(({ method }) => method === METHOD_RELOAD_COMMIT)).toHaveLength(1)
    expect(notices.filter(({ to }) => to === 'charlie')).toHaveLength(1)
  })
})
