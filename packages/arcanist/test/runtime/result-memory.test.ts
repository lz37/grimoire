import { SigilError } from 'sigil'
import { describe, expect, it, vi } from 'vitest'

import { CoreError } from '#arcanist/domain/errors'
import { isRecord } from '#arcanist/domain/json'
import { parsePermissions } from '#arcanist/domain/permissions'
import { READ_CAPABILITIES } from '#arcanist/selection/capabilities'
import { readLinePage } from '#arcanist/selection/core'

import {
  IDLE_MS,
  LIFETIME_MS,
  failureOf,
  makeAccess,
  makeHarness,
  resultFacts,
  shellResult,
  storedPath,
} from './result-index-fixture.js'

import type { MemoryRequest, MemoryResult } from 'legendlore'
import type { ResultReadResult } from 'sigil'

import type { MemoryAgentAccessStore } from '#arcanist/domain/access'
import type { MemoryBinding, MemoryCall, MemoryPort } from '#arcanist/ports/memory'
import type { HostResultPort, StoredHostResult } from '#arcanist/ports/types'
import type { Produced } from '#arcanist/tools/produced'

const TARGET = 'node:alpha'

function smallResult(items: MemoryResult['items']): MemoryResult {
  return { source: 'local', items: items ?? [] }
}

function item(id: string, text: string, index = 0): NonNullable<MemoryResult['items']>[number] {
  return {
    id,
    revision: `rev-${index}`,
    kind: 'record',
    text,
    time: '2026-01-02T00:00:00Z',
    actions: [],
  }
}

function longItems(): NonNullable<MemoryResult['items']> {
  const text = '\u754c'.repeat(8_000)
  return [
    item('first', `first ${text}`, 1),
    { id: 'second', kind: 'fact', text: `second ${text}`, actions: [] },
  ]
}

function pagedItems(count: number): NonNullable<MemoryResult['items']> {
  return Array.from({ length: count }, (_, index) =>
    item(`i-${String(index).padStart(3, '0')}`, `memory ${'\u754c'.repeat(24)} ${index}`, index),
  )
}

function snapshotBody(result: MemoryResult): string {
  const { items, ...receipt } = result
  return [JSON.stringify(receipt), ...(items ?? []).map((entry) => JSON.stringify(entry))].join(
    '\n',
  )
}

function hostResults() {
  const bodies = new Map<string, string>()
  let nextId = 0
  const store = vi.fn<NonNullable<HostResultPort['store']>>(async (agent, body) => {
    const id = `${++nextId}-snapshot`
    bodies.set(`${agent}\u0000${id}`, body)
    return {
      id,
      bytes: Buffer.byteLength(body),
      lines: body.split('\n').length,
      closed: true,
      source_complete: true,
      head_dropped: false,
      partial_first_line: false,
    } satisfies StoredHostResult
  })
  const read = vi.fn<HostResultPort['read']>(async (agent, id, input) => {
    const body = bodies.get(`${agent}\u0000${id}`)
    if (body === undefined) {
      throw new SigilError('gone', 'no such result', {
        data: { reason: 'result_unavailable' },
        delivery: 'answered',
      })
    }
    const page = readLinePage(body, input.selector, READ_CAPABILITIES['result.read'])
    return {
      text: page.text,
      first_line: page.first_line,
      last_line: page.last_line,
      total_lines: page.total_lines,
      truncated: page.truncated,
      ...(page.next_selector === undefined ? {} : { next_selector: [...page.next_selector] }),
      closed: true,
      facts: resultFacts(page.total_lines),
    } satisfies ResultReadResult
  })
  const list = vi.fn<HostResultPort['list']>(async () => ({
    results: [],
    total: 0,
    page: { text: '', first_line: 1, last_line: 1, total_lines: 0, truncated: false },
  }))
  return { port: { list, read, store } satisfies HostResultPort, store, read }
}

function memoryPort(initial: MemoryResult) {
  let result = initial
  const execute = vi.fn(async (_call: MemoryCall, _request: MemoryRequest) => result)
  const port: MemoryPort = {
    capabilities: { sourceDelete: false },
    canWrite: (agent) => agent === 'parent',
    available: () => true,
    execute,
  }
  return {
    port,
    execute,
    set(next: MemoryResult) {
      result = next
    },
  }
}

function setup(
  result: MemoryResult,
  options: {
    readonly hostResults?: HostResultPort
    readonly access?: MemoryAgentAccessStore
    readonly checkMemorySnapshot?: (bindings: readonly MemoryBinding[]) => void
  } = {},
) {
  const access = options.access ?? makeAccess()
  const host = options.hostResults
  const memory = memoryPort(result)
  const harness = makeHarness({
    access,
    memory: memory.port,
    ...(host === undefined ? {} : { hostResults: host }),
    ...(options.checkMemorySnapshot === undefined
      ? {}
      : { checkMemorySnapshot: options.checkMemorySnapshot }),
  })
  return { harness, memory, access }
}

function identityKey(binding: MemoryBinding): string {
  return JSON.stringify([binding.target, binding.nodeId, binding.root, binding.registration])
}

function identityPort(result: MemoryResult) {
  let version = 'v1'
  const tokens = new Map<string, string>()
  const identity = vi.fn<NonNullable<MemoryPort['identity']>>((binding) =>
    tokens.get(identityKey(binding)),
  )
  const prepare = vi.fn<NonNullable<MemoryPort['prepare']>>(async (binding) => {
    tokens.set(identityKey(binding), `project:${version}`)
    return true
  })
  const execute = vi.fn(async (call: MemoryCall, _request: MemoryRequest) => {
    for (const binding of call.bindings ?? [call]) {
      tokens.set(identityKey(binding), `project:${version}`)
    }
    return result
  })
  const port: MemoryPort = {
    capabilities: { sourceDelete: false },
    canWrite: (agent) => agent === 'parent',
    available: () => true,
    identity,
    prepare,
    execute,
  }
  return {
    port,
    identity,
    prepare,
    execute,
    setVersion(next: string) {
      version = next
    },
  }
}

function resultBody(produced: Produced): string {
  if (!isRecord(produced.value) || typeof produced.value['text'] !== 'string') {
    throw new Error('expected a result page value')
  }
  return produced.value['text']
}

function pathOf(produced: Produced): string {
  const stored = produced.execution?.stored
  if (stored === undefined) throw new Error('expected a stored result receipt')
  return storedPath(produced)
}

describe('recall snapshots across participant bindings', () => {
  it('binds a multi-target snapshot without requiring a global grant and fails closed on revoke', async () => {
    const access = makeAccess()
    await access.registerManaged('parent', {
      permissions: parsePermissions({ allow: ['node:alpha', 'ws:repo-a'] }),
    })
    const host = hostResults()
    const result = smallResult(longItems())
    const { harness, memory } = setup(result, { access, hostResults: host.port })
    await harness.call('ws_ls', { target: 'node:alpha' })

    const recall = await harness.call(
      'recall',
      { targets: ['node:alpha', 'ws:repo-a'], match: 'any' },
      'parent',
    )
    const path = pathOf(recall)
    expect(host.store).toHaveBeenCalledWith('parent', snapshotBody(result))
    expect(recall.execution?.stored).toMatchObject({ target: 'result', path })
    expect(recall.execution?.stored?.selector[0]).toMatch(/^folded:1-\d+$/u)
    expect(recall.execution?.stored?.selector[0]).not.toBe('folded:1-2000')

    // A different Agent cannot read the snapshot even with the same tags.
    await access.registerManaged('sibling', {
      permissions: parsePermissions({ allow: ['node:alpha', 'ws:repo-a'] }),
    })
    const siblingRead = await harness.call('read', { target: 'result', path }, 'sibling')
    expect(failureOf(siblingRead)).toMatchObject({
      code: 'gone',
      data: { reason: 'result_unavailable' },
    })
    expect(host.read).not.toHaveBeenCalled()

    const firstRead = await harness.call('read', { target: 'result', path }, 'parent')
    expect(resultBody(firstRead)).toContain('"id":"first"')
    expect(host.read).toHaveBeenCalledTimes(1)
    const second = await harness.call('read', { target: 'result', path, selector: ['3'] }, 'parent')
    expect(resultBody(second)).toContain('"id":"second","kind":"fact"')
    expect(resultBody(second)).not.toMatch(/revision|"time"|undefined/u)

    // Revoking one participant hides the whole snapshot and its listing before
    // asking the provider for bytes.
    await access.registerManaged('parent', {
      permissions: parsePermissions({ allow: ['ws:repo-a'] }),
    })
    const revoked = await harness.call('read', { target: 'result', path }, 'parent')
    expect(failureOf(revoked)).toMatchObject({
      code: 'gone',
      data: { reason: 'result_unavailable' },
    })
    expect(host.read).toHaveBeenCalledTimes(2)
    const listing = await harness.call('read', { target: 'result', path: '.' }, 'parent')
    expect(listing.value).toMatchObject({ total: 0 })
    expect(listing.text).not.toContain(path)
    expect(memory.execute).toHaveBeenCalledTimes(1)

    // Restoring the participant grant does not require re-running the query.
    await access.registerManaged('parent', {
      permissions: parsePermissions({ allow: ['node:alpha', 'ws:repo-a'] }),
    })
    const restored = await harness.call('read', { target: 'result', path }, 'parent')
    expect(resultBody(restored)).toContain('"id":"first"')
    expect(memory.execute).toHaveBeenCalledTimes(1)
  })

  it('refuses a snapshot when its captured workspace binding changes', async () => {
    const host = hostResults()
    const result = smallResult(longItems())
    const { harness, memory } = setup(result, { hostResults: host.port })
    await harness.call('ws_ls', { target: 'node:alpha' })
    const recall = await harness.call('recall', { targets: ['node:alpha', 'ws:repo-a'] }, 'parent')
    const path = pathOf(recall)
    expect(resultBody(await harness.call('read', { target: 'result', path }))).toContain(
      '"id":"first"',
    )
    host.read.mockClear()
    harness.workspaces.set('alpha', [
      { name: 'repo-a', path: '/roots/alpha/repo-a', registration: 'reg-alpha-2' },
    ])
    await harness.call('ws_ls', { target: 'node:alpha' })
    const stale = await harness.call('read', { target: 'result', path })
    expect(failureOf(stale)).toMatchObject({
      code: 'gone',
      data: { reason: 'result_unavailable' },
    })
    expect(host.read).not.toHaveBeenCalled()
    expect(memory.execute).toHaveBeenCalledTimes(1)
  })

  it('does not release a page when a participant is revoked during the provider read', async () => {
    const access = makeAccess()
    const host = hostResults()
    const result = smallResult(longItems())
    const { harness, memory } = setup(result, { access, hostResults: host.port })
    const recall = await harness.call('recall', { targets: [TARGET] }, 'parent')
    const path = pathOf(recall)
    const originalRead = host.read.getMockImplementation()
    if (originalRead === undefined) throw new Error('missing host read implementation')
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    host.read.mockImplementationOnce(async (agent, id, input) => {
      entered.resolve()
      await release.promise
      return originalRead(agent, id, input)
    })
    const pending = harness.call('read', { target: 'result', path }, 'parent')
    await entered.promise
    await access.registerManaged('parent', {
      permissions: parsePermissions({ allow: ['ws:repo-a'] }),
    })
    release.resolve()
    const answer = await pending
    expect(failureOf(answer)).toMatchObject({
      code: 'gone',
      data: { reason: 'result_unavailable' },
    })
    expect(answer.text).not.toContain('"id":"first"')
    expect(memory.execute).toHaveBeenCalledTimes(1)
  })

  it('refreshes captured physical identities on access and fails closed on a project change', async () => {
    const host = hostResults()
    const identity = identityPort(smallResult(longItems()))
    const harness = makeHarness({ memory: identity.port, hostResults: host.port })
    const recall = await harness.call('recall', { targets: [TARGET] }, 'parent')
    const path = pathOf(recall)
    expect(identity.execute).toHaveBeenCalledTimes(1)
    expect(identity.prepare).not.toHaveBeenCalled()
    expect(harness.index.load('parent')[0]?.snapshot?.bindings[0]?.identity).toBe('project:v1')

    const readable = await harness.call('read', { target: 'result', path }, 'parent')
    expect(resultBody(readable)).toContain('"id":"first"')
    expect(identity.prepare).toHaveBeenCalledTimes(1)
    identity.prepare.mockClear()
    host.read.mockClear()

    identity.setVersion('v2')
    const changed = await harness.call('read', { target: 'result', path }, 'parent')
    expect(failureOf(changed)).toMatchObject({
      code: 'gone',
      data: { reason: 'result_unavailable' },
    })
    expect(host.read).not.toHaveBeenCalled()
    expect(identity.prepare).toHaveBeenCalledTimes(1)
    const listed = await harness.call('read', { target: 'result', path: '.' }, 'parent')
    expect(listed.value).toMatchObject({ total: 0 })

    identity.setVersion('v1')
    const restored = await harness.call('read', { target: 'result', path }, 'parent')
    expect(resultBody(restored)).toContain('"id":"first"')
  })

  it('skips identity probes for providers with no identity hook', async () => {
    const host = hostResults()
    const base = memoryPort(smallResult(longItems()))
    const prepare = vi.fn(async () => true)
    const port: MemoryPort = { ...base.port, prepare }
    const harness = makeHarness({ memory: port, hostResults: host.port })
    const recall = await harness.call('recall', { targets: [TARGET] }, 'parent')
    const path = pathOf(recall)
    const readable = await harness.call('read', { target: 'result', path }, 'parent')
    expect(resultBody(readable)).toContain('"id":"first"')
    expect(prepare).not.toHaveBeenCalled()
  })

  it('revalidates authority after an identity refresh before releasing a snapshot', async () => {
    const access = makeAccess()
    const host = hostResults()
    const identity = identityPort(smallResult(longItems()))
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<boolean>()
    identity.prepare.mockImplementationOnce(async () => {
      entered.resolve()
      return release.promise
    })
    const harness = makeHarness({ access, memory: identity.port, hostResults: host.port })
    const recall = await harness.call('recall', { targets: [TARGET] }, 'parent')
    const path = pathOf(recall)
    const pending = harness.call('read', { target: 'result', path }, 'parent')
    await entered.promise
    await access.registerManaged('parent', {
      permissions: parsePermissions({ allow: ['ws:repo-a'] }),
    })
    release.resolve(true)
    const answer = await pending
    expect(failureOf(answer)).toMatchObject({
      code: 'gone',
      data: { reason: 'result_unavailable' },
    })
    expect(answer.text).not.toContain('"id":"first"')
    expect(host.read).not.toHaveBeenCalled()
  })

  it('refuses to register a snapshot when the activation changes during storage', async () => {
    const host = hostResults()
    const base = memoryPort(smallResult(longItems()))
    let activation = 1
    const port: MemoryPort = {
      ...base.port,
      capture: () => () => {
        if (activation !== 1) throw new CoreError('target_denied', 'No active memory grant.')
      },
    }
    const originalStore = host.store.getMockImplementation()
    if (originalStore === undefined) throw new Error('missing host store implementation')
    host.store.mockImplementationOnce(async (agent, body) => {
      activation = 2
      return originalStore(agent, body)
    })
    const harness = makeHarness({ memory: port, hostResults: host.port })
    const produced = await harness.call('recall', { targets: [TARGET] }, 'parent')
    expect(produced).toMatchObject({
      isError: true,
      value: { code: 'target_denied' },
    })
    expect(harness.index.load('parent')).toEqual([])
    const listing = await harness.call('read', { target: 'result', path: '.' }, 'parent')
    expect(listing.value).toMatchObject({ total: 0 })
  })

  it('applies a per-call snapshot guard to snapshots only and leaves ordinary results readable', async () => {
    let allowed = true
    const guard = vi.fn((_bindings: readonly MemoryBinding[]) => {
      if (!allowed) throw new Error('memory receiver is stale')
    })
    const host = hostResults()
    const { harness } = setup(smallResult(longItems()), {
      hostResults: host.port,
      checkMemorySnapshot: guard,
    })
    const recall = await harness.call('recall', { targets: [TARGET] }, 'parent')
    const snapshotPath = pathOf(recall)
    expect(guard).toHaveBeenCalled()

    harness.routes['shell.run'] = () => shellResult('ordinary')
    const ordinary = await harness.call(
      'shell',
      { target: TARGET, command: 'echo ok', timeout_ms: 20_000 },
      'parent',
    )
    const ordinaryPath = storedPath(ordinary)
    allowed = false
    const ordinaryBefore = guard.mock.calls.length
    const ordinaryRead = await harness.call(
      'read',
      { target: 'result', path: ordinaryPath },
      'parent',
    )
    expect(ordinaryRead.isError).toBeUndefined()
    expect(ordinaryRead.text).toContain('1:page')
    expect(guard).toHaveBeenCalledTimes(ordinaryBefore)

    const staleSnapshot = await harness.call(
      'read',
      { target: 'result', path: snapshotPath },
      'parent',
    )
    expect(failureOf(staleSnapshot)).toMatchObject({
      code: 'gone',
      data: { reason: 'result_unavailable' },
    })
    expect(host.read).not.toHaveBeenCalled()
    const listing = await harness.call('read', { target: 'result', path: '.' }, 'parent')
    expect(listing.text).toContain(ordinaryPath)
    expect(listing.text).not.toContain(snapshotPath)

    allowed = true
    const restored = await harness.call('read', { target: 'result', path: snapshotPath }, 'parent')
    expect(resultBody(restored)).toContain('"id":"first"')
  })

  it('hides and refuses an expired snapshot without reading the provider', async () => {
    const host = hostResults()
    const result = smallResult(longItems())
    const { harness, memory } = setup(result, { hostResults: host.port })
    const recall = await harness.call('recall', { targets: [TARGET] }, 'parent')
    const path = pathOf(recall)
    host.read.mockClear()
    harness.clock.advance(LIFETIME_MS + IDLE_MS)
    const expired = await harness.call('read', { target: 'result', path })
    expect(failureOf(expired)).toMatchObject({
      code: 'gone',
      data: { reason: 'result_unavailable' },
    })
    expect(host.read).not.toHaveBeenCalled()
    const listing = await harness.call('read', { target: 'result', path: '.' })
    expect(listing.value).toMatchObject({ total: 0 })
    expect(memory.execute).toHaveBeenCalledTimes(1)
  })
})

describe('recall snapshot paging and storage failures', () => {
  it('pages the captured UTF-8 snapshot after memory updates without rerunning the query', async () => {
    const host = hostResults()
    const original = smallResult(pagedItems(320))
    const body = snapshotBody(original)
    expect(Buffer.byteLength(body)).toBeGreaterThan(46_000)
    const { harness, memory } = setup(original, { hostResults: host.port })

    const recall = await harness.call('recall', { targets: [TARGET], limit: 320 }, 'parent')
    const path = pathOf(recall)
    expect(memory.execute).toHaveBeenCalledTimes(1)
    expect(host.store).toHaveBeenCalledTimes(1)

    // A subsequent query or edit returns different data; reading the stored
    // snapshot must observe only the captured bytes.
    memory.set(smallResult([item('changed', 'updated memory', 99)]))

    const pages: string[] = []
    let selector: string[] | undefined = ['1-150', 'raw']
    let reads = 0
    while (selector !== undefined) {
      // oxlint-disable-next-line no-await-in-loop -- each page's continuation selects the next page
      const page = await harness.call('read', { target: 'result', path, selector }, 'parent')
      pages.push(resultBody(page))
      reads += 1
      if (reads > 10) throw new Error('result paging did not terminate')
      const value = page.value
      if (!isRecord(value)) throw new Error('expected a page value')
      const next = value['next_selector']
      selector = Array.isArray(next) ? next.map(String) : undefined
    }
    expect(reads).toBeGreaterThan(1)
    expect(pages.join('\n')).toBe(body)
    expect(pages.at(-1)).toContain('"id":"i-319"')
    expect(pages.join('\n')).toContain('\u754c'.repeat(24))
    expect(memory.execute).toHaveBeenCalledTimes(1)
  })

  it('follows the bounded folded receipt into readable UTF-8 pages', async () => {
    const host = hostResults()
    const { harness } = setup(smallResult(longItems()), { hostResults: host.port })
    const recall = await harness.call('recall', { targets: [TARGET] }, 'parent')
    const path = pathOf(recall)
    const selector = recall.execution?.stored?.selector
    if (selector === undefined) throw new Error('recall did not publish a result address')
    const page = await harness.call('read', { target: 'result', path, selector }, 'parent')
    expect(Buffer.byteLength(resultBody(page))).toBeLessThanOrEqual(46_000)
    const value = page.value
    if (!isRecord(value)) throw new Error('expected a page value')
    expect(value['next_selector']).toBeDefined()
  })

  it('does not publish an address when storage throws, is incomplete, or index save fails', async () => {
    const failing: HostResultPort = {
      list: async () => {
        throw new Error('unused')
      },
      read: async () => {
        throw new Error('unused')
      },
      store: async () => {
        throw new Error('disk full')
      },
    }
    const incomplete: HostResultPort = {
      list: async () => {
        throw new Error('unused')
      },
      read: async () => {
        throw new Error('unused')
      },
      store: async () => ({
        id: 'partial',
        bytes: 10,
        lines: 1,
        closed: true,
        source_complete: false,
        head_dropped: false,
        partial_first_line: false,
      }),
    }
    for (const host of [failing, incomplete]) {
      const { harness } = setup(smallResult(longItems()), { hostResults: host })
      // oxlint-disable-next-line no-await-in-loop -- each provider failure is asserted independently
      const produced = await harness.call('recall', { targets: [TARGET] }, 'parent')
      expect(produced.execution).toEqual({
        target: TARGET,
        storageError: 'result_unavailable',
      })
      expect(produced.execution?.stored).toBeUndefined()
      expect(produced.text).toContain('incomplete')
      expect(produced.text).not.toContain('read { target: "result"')
      expect(harness.index.load('parent')).toEqual([])
    }

    const host = hostResults()
    const { harness } = setup(smallResult(longItems()), { hostResults: host.port })
    harness.index.fail = true
    const refused = await harness.call('recall', { targets: [TARGET] }, 'parent')
    expect(refused.execution).toEqual({
      target: TARGET,
      storageError: 'result_unavailable',
    })
    expect(refused.text).not.toContain('read { target: "result"')
  })

  it('keeps Code Mode structured values and never publishes them', async () => {
    const host = hostResults()
    const result = smallResult(longItems())
    const { harness } = setup(result, { hostResults: host.port })
    const produced = await harness.call('recall', { targets: [TARGET] }, 'parent', {
      maxBytes: 200_000,
    })

    expect(host.store).not.toHaveBeenCalled()
    expect(produced.execution).toBeUndefined()
    expect(produced.program).toEqual({ status: 'complete', value: result })
  })

  it('refuses an unknown snapshot path with result_unavailable', async () => {
    const host = hostResults()
    const { harness } = setup(smallResult([]), { hostResults: host.port })
    const refused = await harness.call('read', {
      target: 'result',
      path: '0123456789abcdef0123456789abcdef',
    })
    expect(failureOf(refused)).toMatchObject({ code: 'gone' })
    expect(host.read).not.toHaveBeenCalled()
  })
})
