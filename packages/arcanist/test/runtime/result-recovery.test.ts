import { SigilError } from 'sigil'
import { describe, expect, it, vi } from 'vitest'

import { isRecord } from '#arcanist/domain/json'

import {
  IDLE_MS,
  LIFETIME_MS,
  failureOf,
  hostProvider,
  makeAccess,
  makeHarness,
  readPage,
  shellResult,
  shellStarted,
  storedPath,
  storedShell,
  testClock,
  testIndex,
} from './result-index-fixture.js'

import type { ResultInfo, ResultListResult } from 'sigil'

import type { HostResultPort } from '#arcanist/ports/types'

import type { Harness } from './result-index-fixture.js'

const EMPTY_PAGE = { text: '', first_line: 1, last_line: 1, total_lines: 1, truncated: false }

function sealedRow(id: string, at: number): ResultInfo {
  return { id, bytes: 21, lines: 2, closed: true, created_s: at, last_read_s: at }
}

function reportWorkspace(h: Harness) {
  h.routes['workspace.status'] = () => ({
    ...h.workspaces.get('alpha')?.[0],
    status: 'running',
    lifecycle: 'open',
    holder_count: 1,
    lsp: [],
    mcp: [],
    page: EMPTY_PAGE,
  })
  return h.listWorkspaces()
}

describe('runtime result recovery and lifetime', () => {
  it('keeps same-node local ids isolated across store swaps, including an index restart', async () => {
    let storeId = 'a'.repeat(32)
    const options = {
      store: testIndex(),
      retention: () => ({ idle_ttl_ms: IDLE_MS, max_lifetime_ms: LIFETIME_MS, store_id: storeId }),
    }
    const a = await storedShell(makeHarness(options), 'node:alpha', '2-1')
    storeId = 'b'.repeat(32)
    const h = makeHarness(options)
    const b = await storedShell(h, 'node:alpha', '2-1')
    expect(b.path).not.toBe(a.path)
    h.routes['result.read'] = () => readPage(`1:${storeId}`)
    const read = (path: string) => h.call('read', { target: 'result', path })
    expect(failureOf(await read(a.path))).toMatchObject({ code: 'gone' })
    expect(h.rpcCalls.filter((entry) => entry.method === 'result.read')).toEqual([])
    expect((await read(b.path)).text).toContain(storeId)
    storeId = 'a'.repeat(32)
    expect(failureOf(await read(b.path))).toMatchObject({ code: 'gone' })
    expect((await read(a.path)).text).toContain(storeId)
  })

  it('requires live store proof, but preserves the receipt while the node is offline', async () => {
    const limits = { idle_ttl_ms: IDLE_MS, max_lifetime_ms: LIFETIME_MS }
    const verified = { ...limits, store_id: 'a'.repeat(32) }
    let policy: typeof limits | undefined = verified
    const h = makeHarness({ retention: () => policy })
    const { path } = await storedShell(h, 'node:alpha', '2-1')
    const read = () => h.call('read', { target: 'result', path })
    const list = () => h.call('read', { target: 'result', path: '.' })
    h.nodes.set('alpha', { nodeId: 'alpha-id', online: false })
    expect((await list()).value).toMatchObject({ results: [{ id: path }] })
    h.routes['result.read'] = () => {
      throw new SigilError('node_offline', 'disconnected')
    }
    expect(failureOf(await read())).toMatchObject({ code: 'node_offline' })

    h.nodes.set('alpha', { nodeId: 'alpha-id', online: true, generation: 2 })
    h.rpcCalls.length = 0
    h.routes['result.read'] = () => readPage('1:private output')
    for (policy of [undefined, limits]) {
      // oxlint-disable-next-line no-await-in-loop -- each revoked policy is observed before the next
      expect(failureOf(await read())).toMatchObject({
        code: 'gone',
        data: { reason: 'result_unavailable' },
      })
      // oxlint-disable-next-line no-await-in-loop -- the listing observes the same revoked policy
      expect((await list()).value).toMatchObject({ total: 0 })
      // oxlint-disable-next-line no-await-in-loop -- each inspection refreshes the admission before the next policy
      await h.call('node_info', { target: 'node:alpha' })
    }
    expect(h.rpcCalls).toEqual([])
    const receipt = await h.call('shell', { target: 'node:alpha', command: 'echo ok' })
    expect(receipt.isError).toBeUndefined()
    expect(receipt.execution?.storageError).toBe('result_unavailable')
    expect(receipt.execution?.stored).toBeUndefined()
    policy = verified
    expect((await read()).text).toContain('1:private output')
  })

  it.each([
    { code: 'cancelled', target: 'node:alpha', inspection: 'node_info' },
    { code: 'node_offline', target: 'node:alpha', inspection: 'node_info' },
    { code: 'cancelled', target: 'ws:repo-a', inspection: 'ws_stat' },
  ] as const)(
    'registers only the original interrupted Shell output after $code on $target',
    async ({ code, target, inspection }) => {
      const h = makeHarness({ shellRecovery: true })
      await h.access.registerManaged('sibling', {
        permissions: {
          allow: [
            { kind: 'node', node: 'alpha' },
            { kind: 'workspace', workspace: 'repo-a' },
          ],
        },
      })
      if (inspection === 'ws_stat') await reportWorkspace(h)
      const inspect = (agent = 'parent') => h.call(inspection, { target }, agent)
      const list = (agent = 'parent') => h.call('read', { target: 'result', path: '.' }, agent)
      const at = h.clock.now() / 1000
      const unrelated = sealedRow('4-1', at)
      const interrupted = sealedRow('4-2', at)
      let proof: string | undefined
      let sealed = false
      h.routes['shell.run'] = (_node, params) => {
        if (typeof params.result_submission === 'string') proof = params.result_submission
        throw new SigilError(code, 'terminal answer did not arrive', { delivery: 'sent' })
      }
      h.routes['result.list'] = () => {
        return {
          results: [unrelated],
          total: 1,
          page: EMPTY_PAGE,
          // The exact match is outside the regular catalogue page. A sibling
          // receiving a misrouted answer still cannot register it.
          ...(sealed && proof !== undefined
            ? { submissions: { [proof]: interrupted, ['e'.repeat(32)]: unrelated } }
            : {}),
        }
      }
      await inspect() // Cache the ordinary recovery page on this admission.
      const outcome = await h.call('shell', {
        target,
        command: 'printf partial; sleep 30',
        timeout_ms: 20_000,
      })
      expect(failureOf(outcome)).toMatchObject({ code })
      expect(outcome.text).toContain(inspection)
      if (proof === undefined) throw new Error('the original call did not submit recovery')
      expect(outcome.text).not.toContain(proof)
      if (code === 'node_offline') {
        h.nodes.set('alpha', { nodeId: 'alpha-id', online: true, generation: 2 })
      }
      await inspect() // Cancellation may be answered before the writer closes.
      expect((await list()).value).toMatchObject({ total: 0 })
      sealed = true
      await inspect('sibling')
      expect((await list('sibling')).value).toMatchObject({ total: 0 })
      await inspect()
      const result = await list()
      expect(result.value).toMatchObject({
        total: 1,
        results: [{ closed: true, lines: 2 }],
      })
      if (!isRecord(result.value)) throw new Error('listing value is not a record')
      const results = result.value['results']
      if (!Array.isArray(results)) throw new Error('listing results are not an array')
      const [firstResult] = results
      if (!isRecord(firstResult)) throw new Error('listing result is not a record')
      expect(firstResult['id']).toMatch(/^[0-9a-f]{32}$/u)
      const path = result.text?.match(/\b[0-9a-f]{32}\b/u)?.[0]
      if (path === undefined) throw new Error('the listing did not publish a logical path')
      h.routes['result.read'] = (_node, params) =>
        readPage(params.id === interrupted.id ? '1:original interrupted output' : '1:wrong output')
      expect((await h.call('read', { target: 'result', path })).text).toContain(
        'original interrupted output',
      )
      expect(failureOf(await h.call('read', { target: 'result', path }, 'sibling'))).toMatchObject({
        code: 'gone',
      })
      await inspect()
      expect((await list()).value).toMatchObject({ total: 1, results: [{ id: path }] })
      expect(h.rpcCalls.filter((call) => call.method === 'shell.run')).toHaveLength(1)
    },
  )

  it.each(['store', 'workspace', 'owner'] as const)(
    'refuses first registration across a changed %s',
    async (changed) => {
      let storeId = 'a'.repeat(32)
      const h = makeHarness({
        shellRecovery: true,
        retention: () => ({
          store_id: storeId,
          idle_ttl_ms: IDLE_MS,
          max_lifetime_ms: LIFETIME_MS,
        }),
      })
      const workspace = changed === 'workspace'
      const target = workspace ? 'ws:repo-a' : 'node:alpha'
      let proof: string | undefined
      h.routes['shell.run'] = (_node, params) => {
        if (typeof params.result_submission === 'string') proof = params.result_submission
        throw new SigilError('node_offline', 'interrupted', { delivery: 'sent' })
      }
      if (workspace) await reportWorkspace(h)
      await h.call('shell', { target, command: 'printf old; sleep 30', timeout_ms: 20_000 })
      if (proof === undefined) throw new Error('the original call did not submit recovery')
      const submitted = proof
      const row = sealedRow('4-1', h.clock.now() / 1000)
      h.routes['result.list'] = () => {
        // Invalidate the old inspection's owner while its reply is in flight.
        if (changed === 'owner') h.retireShellOwner('parent')
        return { results: [row], total: 1, page: EMPTY_PAGE, submissions: { [submitted]: row } }
      }
      if (changed === 'store') {
        storeId = 'b'.repeat(32)
        h.nodes.set('alpha', { nodeId: 'alpha-id', online: true, generation: 2 })
      } else if (workspace) {
        h.workspaces.set('alpha', [
          { name: 'repo-a', path: '/roots/alpha/repo-a', registration: 'replacement' },
        ])
        await h.listWorkspaces()
      }
      await h.call(workspace ? 'ws_stat' : 'node_info', { target })
      expect((await h.call('read', { target: 'result', path: '.' })).value).toMatchObject({
        total: 0,
      })
    },
  )

  it('does not recover a healthy inline reply or a Shell call that was not sent', async () => {
    const h = makeHarness({ shellRecovery: true })
    const proofs: string[] = []
    h.routes['shell.run'] = (_node, params) => {
      if (typeof params.result_submission === 'string') proofs.push(params.result_submission)
      if (params.command === 'unsent') {
        throw new SigilError('node_offline', 'not sent', { delivery: 'unsent' })
      }
      return shellResult()
    }
    const shell = (command: string) =>
      h.call('shell', { target: 'node:alpha', command, timeout_ms: 20_000 })
    expect((await shell('inline')).execution?.stored).toBeUndefined()
    expect(failureOf(await shell('unsent'))).toMatchObject({ code: 'node_offline' })
    expect(h.rpcCalls.map((call) => call.method)).toEqual(['shell.run', 'shell.run'])
    const row = sealedRow('4-1', h.clock.now() / 1000)
    h.routes['result.list'] = () => ({
      results: [row],
      total: 1,
      page: EMPTY_PAGE,
      submissions: Object.fromEntries(proofs.map((proof) => [proof, row])),
    })
    await h.call('node_info', { target: 'node:alpha' })
    expect((await h.call('read', { target: 'result', path: '.' })).value).toMatchObject({
      total: 0,
    })
  })

  it('reconciles a sealed stream once per connection without restarting the host', async () => {
    const h = makeHarness()
    const path = storedPath(
      await h.call('shell', {
        target: 'node:alpha',
        command: 'lost-notice',
        run_in_background: true,
      }),
    )
    const inspect = () => h.call('node_info', { target: 'node:alpha' })
    const list = () => h.call('read', { target: 'result', path: '.' })
    const created = h.clock.now() / 1000
    let closed = false
    h.routes['result.list'] = () => ({
      results: [
        {
          id: 'lost-notice',
          bytes: 21,
          lines: 3,
          closed,
          created_s: created,
          last_read_s: created,
        },
      ],
    })
    await inspect()
    closed = true
    await inspect()
    expect((await list()).value).toMatchObject({ results: [{ id: path, closed: false }] })
    h.nodes.set('alpha', { nodeId: 'alpha-id', online: true, generation: 2 })
    await inspect()
    await inspect()
    expect((await list()).value).toMatchObject({
      total: 1,
      results: [{ id: path, closed: true, bytes: 21, lines: 3 }],
    })
    expect(h.rpcCalls.filter((call) => call.method === 'result.list')).toHaveLength(2)
  })

  it.each(['reply', 'failure'])(
    'ignores a late metadata %s from the previous connection',
    async (late) => {
      const h = makeHarness()
      const started = Promise.withResolvers<void>()
      const release = Promise.withResolvers<void>()
      const inspect = () => h.call('node_info', { target: 'node:alpha' })
      h.routes['result.list'] = async () => {
        started.resolve()
        await release.promise
        if (late === 'failure') throw new SigilError('node_offline', 'disconnected')
        const at = h.clock.now() / 1000 - 1
        return {
          results: [
            { id: 'stale', bytes: 3, lines: 1, closed: true, created_s: at, last_read_s: at },
          ],
        }
      }
      const previous = inspect()
      await started.promise
      h.nodes.set('alpha', { nodeId: 'alpha-id', online: true, generation: 2 })
      h.routes['result.list'] = () => ({ results: [] })
      await inspect()
      release.resolve()
      await previous
      await inspect()
      expect((await h.call('read', { target: 'result', path: '.' })).value).toMatchObject({
        total: 0,
      })
      expect(h.rpcCalls.filter((call) => call.method === 'result.list')).toHaveLength(2)
    },
  )

  it('retries a delayed reply rejected by a transient node replacement', async () => {
    const h = makeHarness()
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const inspect = () => h.call('node_info', { target: 'node:alpha' })
    h.routes['result.list'] = async () => {
      started.resolve()
      await release.promise
      const at = h.clock.now() / 1000 - 1
      return {
        results: [
          { id: 'stale', bytes: 3, lines: 1, closed: true, created_s: at, last_read_s: at },
        ],
      }
    }
    const previous = inspect()
    await started.promise
    h.nodes.set('alpha', { nodeId: 'alpha-id', online: false })
    release.resolve()
    await previous
    h.nodes.set('alpha', { nodeId: 'alpha-id', online: true })
    await inspect()
    expect(h.rpcCalls.filter((call) => call.method === 'result.list')).toHaveLength(2)
  })

  it('anchors lifetime at foreground spill, not at the much later shell reply', async () => {
    const harness = makeHarness()
    const created = harness.clock.now() / 1000
    harness.routes['shell.run'] = () => {
      const result = shellResult('spilled')
      return { ...result, facts: { ...result.facts, created_s: created } }
    }
    harness.clock.advance(LIFETIME_MS - 500)
    const receipt = await harness.call('shell', { target: 'node:alpha', command: 'echo done' })
    const path = storedPath(receipt)
    harness.clock.advance(501)
    expect(failureOf(await harness.call('read', { target: 'result', path }))).toMatchObject({
      code: 'gone',
    })
    expect(harness.rpcCalls.filter((entry) => entry.method === 'result.read')).toEqual([])
  })

  it('reconciles a sealed stream after restart without reissuing a path or refreshing idle time', async () => {
    const store = testIndex()
    const clock = testClock()
    const first = makeHarness({ store, clock })
    first.routes['shell.start'] = () => shellStarted('lost-notice')
    const path = storedPath(
      await first.call('shell', {
        target: 'node:alpha',
        command: 'exit 0',
        run_in_background: true,
      }),
    )
    const created = clock.now() / 1000
    clock.advance(IDLE_MS - 500)
    const second = makeHarness({ store, clock })
    second.routes['result.list'] = () => ({
      results: [
        {
          id: 'lost-notice',
          bytes: 17,
          lines: 2,
          closed: true,
          created_s: created,
          last_read_s: created,
        },
      ],
    })
    await second.call('node_info', { target: 'node:alpha' })
    const list = () => second.call('read', { target: 'result', path: '.' })
    expect((await list()).value).toMatchObject({
      total: 1,
      results: [{ id: path, closed: true, bytes: 17, lines: 2 }],
    })
    clock.advance(501)
    expect((await list()).value).toMatchObject({ total: 0 })
  })

  it('expires closed entries after one hour idle while a read renews the idle window', async () => {
    const harness = makeHarness()
    const closed = await storedShell(harness, 'node:alpha', 'idle-closed')
    harness.routes['result.read'] = () => readPage('1:closed-page')

    harness.clock.advance(IDLE_MS - 10 * 60_000)
    const firstRead = await harness.call('read', { target: 'result', path: closed.path })
    expect(firstRead.text).toContain('1:closed-page')

    harness.clock.advance(20 * 60_000)
    const renewed = await harness.call('read', { target: 'result', path: closed.path })
    expect(renewed.text).toContain('1:closed-page')

    harness.clock.advance(IDLE_MS + 1)
    harness.rpcCalls.length = 0
    const listed = await harness.call('read', { target: 'result', path: '.' })
    expect(listed.value).toMatchObject({ total: 0, results: [] })
    const expired = await harness.call('read', { target: 'result', path: closed.path })
    expect(failureOf(expired)).toMatchObject({
      code: 'gone',
      data: { reason: 'result_unavailable' },
    })
    expect(harness.rpcCalls).toEqual([])

    harness.routes['shell.run'] = () => shellResult('idle-closed')
    const repeat = await harness.call('shell', {
      target: 'node:alpha',
      command: 'echo ok',
      timeout_ms: 20_000,
    })
    expect(repeat.execution?.stored).toBeUndefined()
    expect(repeat.execution?.storageError).toBe('result_unavailable')
    expect(repeat.text).not.toContain('read { target: "result"')
  })

  it('expires open entries at the absolute lifetime without extending them by reading', async () => {
    const harness = makeHarness()
    harness.routes['shell.start'] = () => shellStarted('open-job')
    const started = await harness.call('shell', {
      target: 'node:alpha',
      command: 'sleep 10',
      run_in_background: true,
      timeout_ms: 20_000,
    })
    const path = storedPath(started)
    harness.routes['result.read'] = () => readPage('1:running', undefined, false)

    harness.clock.advance(LIFETIME_MS - 10 * 60_000)
    const read = await harness.call('read', { target: 'result', path })
    expect(read.text).toContain('1:running')

    harness.clock.advance(11 * 60_000)
    harness.rpcCalls.length = 0
    const listed = await harness.call('read', { target: 'result', path: '.' })
    expect(listed.value).toMatchObject({ total: 0, results: [] })
    const expired = await harness.call('read', { target: 'result', path })
    expect(failureOf(expired)).toMatchObject({
      code: 'gone',
      data: { reason: 'result_unavailable' },
    })
    expect(harness.rpcCalls).toEqual([])
  })

  it('does not renew a closed entry’s idle window merely by listing it', async () => {
    const harness = makeHarness()
    const closed = await storedShell(harness, 'node:alpha', 'list-no-renew')
    harness.clock.advance(IDLE_MS - 5 * 60_000)
    const listed = await harness.call('read', { target: 'result', path: '.' })
    expect(listed.value).toMatchObject({ total: 1 })

    harness.clock.advance(6 * 60_000)
    const hidden = await harness.call('read', { target: 'result', path: '.' })
    expect(hidden.value).toMatchObject({ total: 0, results: [] })
    const gone = await harness.call('read', { target: 'result', path: closed.path })
    expect(failureOf(gone)).toMatchObject({ code: 'gone', data: { reason: 'result_unavailable' } })
  })

  it('retires a definite provider miss and never resurrects the retired address', async () => {
    const harness = makeHarness()
    const result = await storedShell(harness, 'node:alpha', 'retire-local')
    harness.routes['result.read'] = () => {
      throw new SigilError('gone', 'result gone', { data: { reason: 'result_unavailable' } })
    }
    const missed = await harness.call('read', { target: 'result', path: result.path })
    expect(failureOf(missed)).toMatchObject({
      code: 'gone',
      data: { reason: 'result_unavailable' },
    })

    let calls = 0
    harness.routes['result.read'] = () => {
      calls += 1
      return readPage('1:should-not-answer')
    }
    const retired = await harness.call('read', { target: 'result', path: result.path })
    expect(failureOf(retired)).toMatchObject({
      code: 'gone',
      data: { reason: 'result_unavailable' },
    })
    expect(calls).toBe(0)

    harness.routes['shell.run'] = () => shellResult('retire-local')
    const repeat = await harness.call('shell', {
      target: 'node:alpha',
      command: 'echo ok',
      timeout_ms: 20_000,
    })
    expect(repeat.execution?.stored).toBeUndefined()
    expect(repeat.execution?.storageError).toBe('result_unavailable')
    expect(repeat.text).not.toContain('read { target: "result"')
    expect(calls).toBe(0)
  })

  it('recovers persisted entries after a restart once the original binding is mirrored again', async () => {
    const access = makeAccess()
    const store = testIndex()
    const clock = testClock()
    const first = makeHarness({ access, store, clock })
    await first.listWorkspaces()
    const node = await storedShell(first, 'node:alpha', 'restart-node')
    const workspace = await storedShell(first, 'ws:repo-a', 'restart-workspace')

    const second = makeHarness({ access, store, clock })
    second.routes['result.read'] = () => readPage('1:after-restart')
    const nodeRead = await second.call('read', { target: 'result', path: node.path })
    expect(nodeRead.text).toContain('1:after-restart')
    const beforeList = await second.call('read', { target: 'result', path: '.' })
    expect(beforeList.value).toMatchObject({ total: 1 })

    await second.listWorkspaces()
    const listed = await second.call('read', { target: 'result', path: '.' })
    expect(listed.value).toMatchObject({ total: 2 })
    expect(listed.text).toContain(node.path)
    expect(listed.text).toContain(workspace.path)
    const workspaceRead = await second.call('read', {
      target: 'result',
      path: workspace.path,
    })
    expect(workspaceRead.text).toContain('1:after-restart')
  })

  it('does not claim pre-start provider metadata and never overwrites a sibling owner snapshot', async () => {
    const access = makeAccess()
    await access.registerManaged('child', {
      permissions: { allow: [{ kind: 'node', node: 'alpha' }] },
    })
    const store = testIndex()
    const clock = testClock()
    const started = Math.floor(clock.now() / 1000)
    const items = Array.from({ length: 66 }, (_, index) => ({
      id: `import-${index}`,
      bytes: 10 + index,
      lines: 2,
      created_s: index === 2 ? started : index === 3 ? started - 25 * 3_600 : started - 3_600,
      last_read_s: started - 60,
      closed: true,
    }))
    const listedPage: ResultListResult = {
      results: items,
      total: items.length,
      page: { text: '', first_line: 1, last_line: 1, total_lines: 1, truncated: false },
    }
    const harness = makeHarness({ access, store, clock })
    const parent = await storedShell(harness, 'node:alpha', 'parent-owned', 'parent')
    const parentRows = store.entries.get('parent')?.slice()
    expect(parentRows).toHaveLength(1)
    harness.rpcCalls.length = 0
    harness.routes['result.list'] = () => listedPage

    const inspected = await harness.call('node_info', { target: 'node:alpha' }, 'child')
    expect(inspected.isError).toBeUndefined()
    expect(harness.rpcCalls).toMatchObject([
      {
        node: 'alpha',
        method: 'result.list',
        params: { selector: ['-64'] },
        options: {
          agent: 'child',
          deadlineMs: 2_000,
          binding: { node_id: 'alpha-id' },
        },
      },
    ])
    expect(harness.rpcCalls.some((call) => call.method === 'result.read')).toBe(false)

    const listed = await harness.call('read', { target: 'result', path: '.' }, 'child')
    expect(listed.value).toMatchObject({ total: 0, results: [] })
    const parentList = await harness.call('read', { target: 'result', path: '.' }, 'parent')
    expect(parentList.value).toMatchObject({ total: 1 })
    expect(parentList.text).toContain(parent.path)
    expect(store.entries.get('parent')).toEqual(parentRows)
    expect(store.entries.get('child')).toBeUndefined()

    harness.rpcCalls.length = 0
    const repeatedInspect = await harness.call('node_info', { target: 'node:alpha' }, 'child')
    expect(repeatedInspect.isError).toBeUndefined()
    const repeatedList = await harness.call('read', { target: 'result', path: '.' }, 'child')
    expect(repeatedList.value).toMatchObject({ total: 0, results: [] })
    expect(harness.rpcCalls).toEqual([])

    const restarted = makeHarness({ access, store, clock })
    restarted.routes['result.list'] = () => listedPage
    const restartedInspect = await restarted.call('node_info', { target: 'node:alpha' }, 'child')
    expect(restartedInspect.isError).toBeUndefined()
    expect(restarted.rpcCalls.filter((call) => call.method === 'result.list')).toHaveLength(1)
    expect(store.entries.get('parent')).toEqual(parentRows)
    expect(store.entries.get('child')).toBeUndefined()
  })

  it('does not claim pre-start host metadata and inspects global only on the first host session', async () => {
    const clock = testClock()
    const started = Math.floor(clock.now() / 1000)
    const hostList = vi.fn<HostResultPort['list']>(async () => ({
      results: [
        {
          id: 'host-import',
          bytes: 33,
          lines: 4,
          created_s: started - 3_600,
          last_read_s: started - 60,
          closed: true,
        },
        {
          id: 'host-post',
          bytes: 1,
          lines: 1,
          created_s: started,
          last_read_s: started - 1,
          closed: true,
        },
      ],
      total: 2,
      page: { text: '', first_line: 1, last_line: 1, total_lines: 1, truncated: false },
    }))
    const hostRead = vi.fn<HostResultPort['read']>(async () => readPage('1:recovered-host'))
    const store = testIndex()
    const harness = makeHarness({ store, clock, hostResults: hostProvider(hostRead, hostList) })

    const inspected = await harness.call('node_info', { target: 'global' })
    expect(inspected.isError).toBeUndefined()
    expect(hostList.mock.calls).toEqual([['parent', ['-64']]])
    expect(hostRead).not.toHaveBeenCalled()
    const listed = await harness.call('read', { target: 'result', path: '.' })
    expect(listed.value).toMatchObject({ total: 0, results: [] })
    expect(store.entries.size).toBe(0)

    const repeated = await harness.call('node_info', { target: 'global' })
    expect(repeated.isError).toBeUndefined()
    const repeatedList = await harness.call('read', { target: 'result', path: '.' })
    expect(repeatedList.value).toMatchObject({ total: 0, results: [] })
    expect(hostList).toHaveBeenCalledTimes(1)
    expect(hostRead).not.toHaveBeenCalled()
  })

  it('reconciles an issued open result even when the source grant is withdrawn during inspection', async () => {
    const harness = makeHarness()
    harness.routes['shell.start'] = () => shellStarted('revoked-recovery')
    const started = await harness.call('shell', {
      target: 'node:alpha',
      command: 'sleep 10',
      run_in_background: true,
      timeout_ms: 20_000,
    })
    const path = storedPath(started)
    const created = Math.floor(harness.clock.now() / 1000)
    harness.rpcCalls.length = 0
    harness.routes['result.list'] = async () => {
      await harness.access.registerManaged('parent', {
        permissions: { deny: [{ kind: 'node', node: 'alpha' }] },
      })
      return {
        results: [
          {
            id: 'revoked-recovery',
            bytes: 24,
            lines: 3,
            closed: true,
            created_s: created,
            last_read_s: created,
          },
        ],
        total: 1,
        page: { text: '', first_line: 1, last_line: 1, total_lines: 1, truncated: false },
      }
    }

    const inspected = await harness.call('node_info', { target: 'node:alpha' })
    expect(inspected.isError).toBeUndefined()
    expect((await harness.call('read', { target: 'result', path: '.' })).value).toMatchObject({
      total: 1,
      results: [{ id: path, closed: true, bytes: 24, lines: 3 }],
    })
    harness.routes['result.read'] = () => readPage('1:after-revocation')
    const read = await harness.call('read', { target: 'result', path })
    expect(read.text).toContain('1:after-revocation')
  })

  it('maps a transient stale registration to public gone without retiring the result', async () => {
    const harness = makeHarness()
    const result = await storedShell(harness, 'node:alpha', 'transient-read')
    harness.routes['result.read'] = () => {
      throw new SigilError('precondition_failed', 'workspace registration moved', {
        data: { reason: 'stale_registration' },
      })
    }

    const transient = await harness.call('read', { target: 'result', path: result.path })
    expect(failureOf(transient)).toMatchObject({
      code: 'gone',
      data: { reason: 'result_unavailable' },
    })
    const stillListed = await harness.call('read', { target: 'result', path: '.' })
    expect(stillListed.value).toMatchObject({ total: 1 })

    harness.routes['result.read'] = () => readPage('1:after-stale-restore')
    const restored = await harness.call('read', { target: 'result', path: result.path })
    expect(restored.text).toContain('1:after-stale-restore')
  })

  it('honours registry retention and refuses an early finish whose completion predates its idle deadline', async () => {
    const retentionNodes: string[] = []
    const harness = makeHarness({
      retention: (nodeId) => {
        retentionNodes.push(nodeId)
        return { store_id: 'a'.repeat(32), idle_ttl_ms: 1_000, max_lifetime_ms: 5_000 }
      },
    })
    const closed = await storedShell(harness, 'node:alpha', 'retention-idle')
    harness.clock.advance(1_500)
    const afterIdle = await harness.call('read', { target: 'result', path: '.' })
    expect(afterIdle.value).toMatchObject({ total: 0, results: [] })
    const missedIdle = await harness.call('read', { target: 'result', path: closed.path })
    expect(failureOf(missedIdle)).toMatchObject({
      code: 'gone',
      data: { reason: 'result_unavailable' },
    })

    harness.routes['shell.start'] = () => shellStarted('retention-life')
    const open = await harness.call('shell', {
      target: 'node:alpha',
      command: 'sleep 10',
      run_in_background: true,
      timeout_ms: 20_000,
    })
    const openPath = storedPath(open)
    harness.clock.advance(5_001)
    const afterLife = await harness.call('read', { target: 'result', path: '.' })
    expect(afterLife.value).toMatchObject({ total: 0, results: [] })
    const missedLife = await harness.call('read', { target: 'result', path: openPath })
    expect(failureOf(missedLife)).toMatchObject({
      code: 'gone',
      data: { reason: 'result_unavailable' },
    })

    harness.routes['shell.start'] = () => shellStarted('late-finish')
    const late = await harness.call('shell', {
      target: 'node:alpha',
      command: 'sleep 10',
      run_in_background: true,
      timeout_ms: 20_000,
    })
    const latePath = storedPath(late)
    const completed = await harness.arcanist.finishJob('parent', 'alpha', 'alpha-id', {
      id: 'late-finish',
      bytes: 20,
      lines: 2,
      completed_ms: harness.clock.now() - 1_500,
    })
    expect(completed).toBeUndefined()
    const duplicate = await harness.arcanist.finishJob('parent', 'alpha', 'alpha-id', {
      id: 'late-finish',
      bytes: 20,
      lines: 2,
      completed_ms: harness.clock.now() - 1_500,
    })
    expect(duplicate).toBeUndefined()
    const listed = await harness.call('read', { target: 'result', path: '.' })
    expect(listed.value).toMatchObject({ total: 0, results: [] })
    const unreadable = await harness.call('read', { target: 'result', path: latePath })
    expect(failureOf(unreadable)).toMatchObject({
      code: 'gone',
      data: { reason: 'result_unavailable' },
    })
    expect(retentionNodes).toContain('alpha-id')
  })

  it('settles an early job notice after start admission and never issues an address from a job id alone', async () => {
    const harness = makeHarness()
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    harness.routes['shell.start'] = async () => {
      started.resolve()
      await release.promise
      return shellStarted('early-job')
    }
    const startCall = harness.call('shell', {
      target: 'node:alpha',
      command: 'sleep 10',
      run_in_background: true,
      timeout_ms: 20_000,
    })
    await started.promise
    let settled = false
    const finished = harness.arcanist
      .finishJob('parent', 'alpha', 'alpha-id', {
        id: 'early-job',
        bytes: 24,
        lines: 4,
        completed_ms: harness.clock.now(),
      })
      .then((value) => {
        settled = true
        return value
      })
    await Promise.resolve()
    expect(settled).toBe(false)
    expect(harness.index.load('parent')).toEqual([])

    release.resolve()
    const startAnswer = await startCall
    const startPath = storedPath(startAnswer)
    expect(await finished).toBe(startPath)
    expect(settled).toBe(true)
    const listed = await harness.call('read', { target: 'result', path: '.' })
    expect(listed.value).toMatchObject({
      total: 1,
      results: [{ id: startPath, bytes: 24, lines: 4, closed: true }],
    })

    const orphan = await harness.arcanist.finishJob('parent', 'alpha', 'alpha-id', {
      id: 'never-started',
      bytes: 1,
      lines: 1,
    })
    expect(orphan).toBeUndefined()
    expect(harness.index.load('parent')).toHaveLength(1)
  })
})
