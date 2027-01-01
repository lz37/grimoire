import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { SigilError } from 'sigil'
import { describe, expect, it, vi } from 'vitest'

import {
  createAgentWorkspaceReleaser,
  WORKSPACE_RELEASE_DEADLINE_MS,
  WORKSPACE_RELEASE_RETRY_MIN_MS,
  WORKSPACE_RELEASE_TIMEOUT_MS,
} from '#dsh-grimoire/host/release'
import { DurableReleaseStore, releaseKey } from '#dsh-grimoire/storage/releases'

import type { SigilHub, WorkspaceReleaseResult } from 'sigil'

import type { ReleaseRecord, ReleaseTableLike } from '#dsh-grimoire/storage/releases'

/** One registry record a fan-out can see, with a liveness a test can flip. */
interface NodeRow {
  readonly nodeId: string
  readonly name: string
  status: 'online' | 'offline'
}

/** One registry row: identity, alias, and liveness. */
function meta(name: string, status: 'online' | 'offline' = 'online'): NodeRow {
  return { nodeId: `id-${name}`, name, status }
}

/** One node's release answer: nothing held means nothing to close. */
function emptyRelease(agent: string): WorkspaceReleaseResult {
  return { agent, workspaces: [] }
}

interface Call {
  readonly node: string
  readonly method: string
  readonly params: unknown
  readonly options: unknown
}

interface FakeHub {
  readonly hub: SigilHub
  readonly calls: Call[]
  /** Flip one record's liveness; a reconnect is `offline` followed by `online`. */
  setStatus(name: string, status: 'online' | 'offline'): void
}

/** A hub double that records every release it is asked to route. */
function hubOf(
  rows: NodeRow[],
  answer: (node: string) => Promise<WorkspaceReleaseResult>,
): FakeHub {
  const calls: Call[] = []
  /** One record in the shape the fan-out reads it. */
  const record = (row: NodeRow) => ({ node_id: row.nodeId, name: row.name, status: row.status })
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the hub double implements only the registry and request surface these tests read
  const hub = {
    registry: {
      list: () => rows.map(record),
      get: (nodeId: string) => {
        const row = rows.find((candidate) => candidate.nodeId === nodeId)
        return row === undefined ? undefined : record(row)
      },
      findByName: (name: string) => {
        const row = rows.find((candidate) => candidate.name === name)
        return row === undefined ? undefined : record(row)
      },
    },
    request: vi.fn(async (node: string, method: string, params: unknown, options: unknown) => {
      calls.push({ node, method, params, options })
      return await answer(node)
    }),
  } as unknown as SigilHub
  return {
    hub,
    calls,
    setStatus: (name, status) => {
      const row = rows.find((candidate) => candidate.name === name)
      if (row !== undefined) row.status = status
    },
  }
}

async function settleMicrotasks(turns: number): Promise<void> {
  for (let index = 0; index < turns; index += 1) {
    // oxlint-disable-next-line no-await-in-loop -- each microtask turn must settle before the next
    await Promise.resolve()
  }
}

describe('Agent workspace release', () => {
  it('asks every connected node at once with the Agent and one finite wait', async () => {
    const seen: string[] = []
    const gate = Promise.withResolvers<void>()
    const { hub, calls } = hubOf(
      [meta('alpha'), meta('beta'), meta('offline', 'offline')],
      async (node) => {
        seen.push(node)
        await gate.promise
        return emptyRelease('agent-1')
      },
    )
    const releaser = createAgentWorkspaceReleaser({ hub, log: () => {} })

    const settling = releaser.release('agent-1')
    // Both connected nodes are in flight before either answer arrives: the
    // fan-out is concurrent, not one wait after another.
    await vi.waitFor(() => {
      expect(calls.map((call) => call.node).toSorted()).toEqual(['alpha', 'beta'])
    })
    expect(seen.toSorted()).toEqual(['alpha', 'beta'])
    gate.resolve()
    await settling

    for (const call of calls) {
      expect(call.method).toBe('workspace.release')
      expect(call.params).toEqual({
        agent: 'agent-1',
        timeout_ms: WORKSPACE_RELEASE_TIMEOUT_MS,
      })
      expect(call.options).toEqual({
        agent: 'agent-1',
        deadlineMs: WORKSPACE_RELEASE_DEADLINE_MS,
      })
    }
    expect(WORKSPACE_RELEASE_TIMEOUT_MS).toBe(30_000)
  })

  it('awaits every settlement and reports each node failure without throwing', async () => {
    const lines: string[] = []
    const { hub } = hubOf([meta('alpha'), meta('beta'), meta('gamma')], async (node) => {
      if (node === 'alpha') throw new SigilError('ws_unknown', 'link dropped')
      if (node === 'beta') {
        return {
          agent: 'agent-1',
          workspaces: [
            {
              name: 'proj',
              outcome: 'failed',
              holder_count: 0,
              reason: 'workspace_close_failed',
            },
          ],
        }
      }
      return emptyRelease('agent-1')
    })
    const releaser = createAgentWorkspaceReleaser({ hub, log: (message) => lines.push(message) })

    await expect(releaser.release('agent-1')).resolves.toBeUndefined()

    // `alpha` is an unclassified error, so it is retried rather than dropped;
    // the row failure is the final word of a release the node did answer.
    expect(lines).toHaveLength(2)
    expect(lines[0]).toContain('alpha')
    expect(lines[0]).toContain('link dropped')
    expect(lines[1]).toContain('beta/proj')
    expect(lines[1]).toContain('workspace_close_failed')
  })

  it('joins a disposal already in flight and fans out again afterwards', async () => {
    const gate = Promise.withResolvers<void>()
    let answers = 0
    const { hub, calls } = hubOf([meta('alpha')], async () => {
      answers += 1
      await gate.promise
      return emptyRelease('agent-1')
    })
    const releaser = createAgentWorkspaceReleaser({ hub, log: () => {} })

    // A repeated disposal of the same Agent is one fan-out, not two: the second
    // caller waits on the first.
    const first = releaser.release('agent-1')
    const second = releaser.release('agent-1')
    expect(second).toBe(first)
    expect(calls).toHaveLength(1)

    gate.resolve()
    await Promise.all([first, second])
    expect(answers).toBe(1)

    // After it settled, a later disposal is a new release (idempotent on the
    // node: an Agent with no leases answers an empty list).
    await releaser.release('agent-1')
    expect(calls).toHaveLength(2)
  })

  it('settles every in-flight release before the plugin closes its links', async () => {
    const gate = Promise.withResolvers<void>()
    const done: string[] = []
    const { hub } = hubOf([meta('alpha')], async () => {
      await gate.promise
      done.push('alpha')
      return emptyRelease('agent-1')
    })
    const releaser = createAgentWorkspaceReleaser({ hub, log: () => {} })

    void releaser.release('agent-1')
    const settling = releaser.settle()
    let settled = false
    void settling.then(() => {
      settled = true
    })
    await Promise.resolve()
    expect(settled).toBe(false)

    gate.resolve()
    await settling
    expect(done).toEqual(['alpha'])
  })

  it('does nothing when no node is connected', async () => {
    const { hub, calls } = hubOf([], async () => emptyRelease('agent-1'))
    const releaser = createAgentWorkspaceReleaser({ hub, log: () => {} })

    await expect(releaser.release('agent-1')).resolves.toBeUndefined()
    expect(calls).toEqual([])
  })

  it('reports only the workspaces a release actually closed', async () => {
    const { hub } = hubOf([meta('alpha')], async () => ({
      agent: 'agent-1',
      workspaces: [
        { name: 'shared', outcome: 'released', holder_count: 1 },
        { name: 'gone', outcome: 'closed', holder_count: 0, registration: 'boot-a:gone' },
        { name: 'draining', outcome: 'closing', holder_count: 0 },
        { name: 'broken', outcome: 'failed', holder_count: 0, reason: 'cleanup_failed' },
      ],
    }))
    const releaser = createAgentWorkspaceReleaser({ hub, log: () => {} })
    const seen: string[][] = []
    releaser.onReleased((nodeId, name, registration) => seen.push([nodeId, name, registration]))

    await releaser.release('agent-1')

    // `released` still has another holder, `closing`/`failed` keep a binding the
    // node can answer for; only `closed` removed it from the mirror, fenced by
    // the registration it actually closed.
    expect(seen).toEqual([['id-alpha', 'gone', 'boot-a:gone']])
  })

  it('forwards the closed registration and fails safe when a closed row has none', async () => {
    const lines: string[] = []
    const { hub } = hubOf([meta('alpha')], async () => ({
      agent: 'agent-1',
      workspaces: [
        { name: 'reopened', outcome: 'closed', holder_count: 0, registration: 'boot-a:old' },
        { name: 'legacy', outcome: 'closed', holder_count: 0 },
        { name: 'shared', outcome: 'released', holder_count: 1 },
      ],
    }))
    const releaser = createAgentWorkspaceReleaser({ hub, log: (line) => lines.push(line) })
    const seen: (readonly [string, string, string])[] = []
    releaser.onReleased((nodeId, name, registration) => seen.push([nodeId, name, registration]))

    await releaser.release('agent-1')

    expect(seen).toEqual([['id-alpha', 'reopened', 'boot-a:old']])
    expect(
      lines.some((line) => line.includes('legacy') && line.includes('without a registration')),
    ).toBe(true)
  })

  it('holds a same-id replacement open behind the delayed release', async () => {
    const answer = Promise.withResolvers<WorkspaceReleaseResult>()
    const { hub, calls } = hubOf([meta('alpha')], async () => await answer.promise)
    const releaser = createAgentWorkspaceReleaser({ hub, log: () => {} })

    void releaser.release('agent-1')
    await vi.waitFor(() => {
      expect(calls).toHaveLength(1)
    })

    // The replacement Agent reuses the id and opens the same workspace while the
    // release is still on the wire. The gate must not let that open overtake it.
    let opened = false
    const opening = Promise.resolve(releaser.beforeUse('agent-1', 'alpha')).then(() => {
      opened = true
    })
    await Promise.resolve()
    expect(opened).toBe(false)

    answer.resolve(emptyRelease('agent-1'))
    await opening
    expect(opened).toBe(true)
    // Nothing else was asked: the delayed release answered once, and the open
    // was ordered after it rather than racing it.
    expect(calls).toHaveLength(1)

    // A later replacement has nothing to wait for.
    expect(await releaser.beforeUse('agent-1', 'alpha')).toBeUndefined()
  })

  it('does not gate an open on a node the disposed Agent owes nothing', async () => {
    const answer = Promise.withResolvers<WorkspaceReleaseResult>()
    const { hub } = hubOf([meta('alpha'), meta('beta')], async (node) =>
      node === 'alpha' ? await answer.promise : emptyRelease('agent-1'),
    )
    const releaser = createAgentWorkspaceReleaser({ hub, log: () => {} })

    void releaser.release('agent-1')
    expect(await releaser.beforeUse('agent-1', 'beta')).toBeUndefined()
    answer.resolve(emptyRelease('agent-1'))
    await releaser.settle()
  })

  it('refuses an open the unreachable node could not accept anyway', async () => {
    const { hub, calls } = hubOf([meta('alpha', 'offline')], async () => emptyRelease('agent-1'))
    const releaser = createAgentWorkspaceReleaser({ hub, log: () => {} })

    await releaser.release('agent-1')
    expect(calls).toEqual([])
    await expect(releaser.beforeUse('agent-1', 'alpha')).rejects.toMatchObject({
      code: 'node_offline',
    })
  })

  it('retains an offline disposal and releases exactly once on reconnect', async () => {
    const rows = [meta('alpha', 'offline')]
    const fake = hubOf(rows, async () => emptyRelease('agent-1'))
    const { hub, calls } = fake
    const releaser = createAgentWorkspaceReleaser({ hub, log: () => {} })

    await releaser.release('agent-1')
    // The registry outlives the link, so the disposal is remembered rather than
    // reported as if the node had no leases.
    expect(calls).toEqual([])

    fake.setStatus('alpha', 'online')
    releaser.nodeOnline('id-alpha')
    await vi.waitFor(() => {
      expect(calls).toHaveLength(1)
    })
    // A repeat admission is not a second release for work already done.
    releaser.nodeOnline('id-alpha')
    await Promise.resolve()
    expect(calls).toHaveLength(1)

    // The entry is gone, so the replacement Agent opens without waiting.
    expect(await releaser.beforeUse('agent-1', 'alpha')).toBeUndefined()
  })

  it('retries a transient refusal with a bounded backoff', async () => {
    vi.useFakeTimers()
    try {
      let attempts = 0
      const { hub, calls } = hubOf([meta('alpha')], async () => {
        attempts += 1
        if (attempts === 1) throw new SigilError('overloaded', 'node is busy')
        return emptyRelease('agent-1')
      })
      const lines: string[] = []
      const releaser = createAgentWorkspaceReleaser({
        hub,
        log: (message) => lines.push(message),
      })

      await releaser.release('agent-1')
      expect(calls).toHaveLength(1)
      expect(lines[0]).toContain('retrying')

      // The gate stays closed while the retry is owed: an open must not slip
      // between a refused release and the one that succeeds.
      let opened = false
      const opening = Promise.resolve(releaser.beforeUse('agent-1', 'alpha')).then(() => {
        opened = true
      })
      await Promise.resolve()
      expect(opened).toBe(false)

      await vi.advanceTimersByTimeAsync(WORKSPACE_RELEASE_RETRY_MIN_MS)
      await opening
      expect(opened).toBe(true)
      expect(calls).toHaveLength(2)
      expect(attempts).toBe(2)

      // Success removed the entry: no further attempt is scheduled.
      await vi.advanceTimersByTimeAsync(WORKSPACE_RELEASE_RETRY_MIN_MS * 4)
      expect(calls).toHaveLength(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it('drops a release the node or registry will never accept', async () => {
    vi.useFakeTimers()
    try {
      const unknown = hubOf([meta('alpha')], async () => {
        throw new SigilError('node_unknown', 'no such node')
      })
      const unknownReleaser = createAgentWorkspaceReleaser({
        hub: unknown.hub,
        log: () => {},
      })
      await unknownReleaser.release('agent-1')
      await vi.advanceTimersByTimeAsync(WORKSPACE_RELEASE_RETRY_MIN_MS * 4)
      expect(unknown.calls).toHaveLength(1)
      expect(await unknownReleaser.beforeUse('agent-1', 'alpha')).toBeUndefined()

      // A node that answered its workspace list is a completed release even
      // when one cleanup did not confirm: asking again would not change it.
      const { hub, calls } = hubOf([meta('alpha')], async () => ({
        agent: 'agent-1',
        workspaces: [
          { name: 'proj', outcome: 'failed', holder_count: 0, reason: 'workspace_close_failed' },
        ],
      }))
      const releaser = createAgentWorkspaceReleaser({ hub, log: () => {} })
      await releaser.release('agent-1')
      await vi.advanceTimersByTimeAsync(WORKSPACE_RELEASE_RETRY_MIN_MS * 4)
      expect(calls).toHaveLength(1)
      expect(await releaser.beforeUse('agent-1', 'alpha')).toBeUndefined()
    } finally {
      vi.useRealTimers()
    }
  })

  it('stops retrying and releases open waiters when the plugin unloads', async () => {
    const answer = Promise.withResolvers<WorkspaceReleaseResult>()
    const { hub, calls } = hubOf([meta('alpha')], async () => await answer.promise)
    const releaser = createAgentWorkspaceReleaser({ hub, log: () => {} })

    void releaser.release('agent-1')
    await vi.waitFor(() => {
      expect(calls).toHaveLength(1)
    })
    const waiting = releaser.beforeUse('agent-1', 'alpha')
    // The plugin is going away and the hub is about to fail this request, so
    // the entry is dropped instead of leaving the open waiting for a reconnect
    // that could never reach this instance.
    releaser.shutdown()
    await expect(waiting).resolves.toBeUndefined()

    answer.resolve(emptyRelease('agent-1'))
    await releaser.settle()
    // Nothing is scheduled after unload, even for a node that comes back.
    releaser.nodeOnline('id-alpha')
    await Promise.resolve()
    expect(calls).toHaveLength(1)
  })
})

/** One release table over a plain map, with gates and failures a test can flip. */
class TestReleaseTable implements ReleaseTableLike {
  readonly records: Map<string, unknown>
  readonly writes: string[] = []
  readonly putStarts: string[] = []
  readonly keyPutGates = new Map<string, Promise<void>>()
  readonly keyPutFailures = new Map<string, Error>()
  readonly keyDeleteGates = new Map<string, Promise<void>>()
  putFailure: Error | undefined
  deleteFailure: Error | undefined
  putGate: Promise<void> | undefined
  deleteGate: Promise<void> | undefined

  constructor(records: Iterable<[string, unknown]> = []) {
    this.records = new Map(records)
  }

  get(key: string): unknown {
    return this.records.get(key)
  }

  entries(): IterableIterator<[string, unknown]> {
    return new Map(this.records).entries()
  }

  async put(key: string, record: ReleaseRecord): Promise<void> {
    this.putStarts.push(key)
    const keyFailure = this.keyPutFailures.get(key)
    if (keyFailure !== undefined) throw keyFailure
    if (this.putFailure !== undefined) throw this.putFailure
    await this.putGate
    await this.keyPutGates.get(key)
    this.writes.push(`put:${key}`)
    this.records.set(key, record)
  }

  async delete(key: string): Promise<boolean> {
    if (this.deleteFailure !== undefined) throw this.deleteFailure
    await this.deleteGate
    await this.keyDeleteGates.get(key)
    this.writes.push(`delete:${key}`)
    return this.records.delete(key)
  }

  async update(key: string, transform: (current: unknown) => ReleaseRecord): Promise<unknown> {
    const current = this.records.get(key)
    if (current === undefined) throw new Error(`missing release ${key}`)
    const next = transform(current)
    this.records.set(key, next)
    return next
  }
}

/** A durable store attached to one test table. */
function storeOf(table: TestReleaseTable): DurableReleaseStore {
  const store = new DurableReleaseStore()
  store.attach(table)
  return store
}

/** One persisted release row in its stored shape. */
function releaseRecord(agent: string, nodeId: string, node: string, paused = false): ReleaseRecord {
  return { agent, nodeId, node, paused }
}

describe('Durable Agent workspace release outbox', () => {
  it('commits the intent before sending and keeps open gated until deletion', async () => {
    const putGate = Promise.withResolvers<void>()
    const deleteGate = Promise.withResolvers<void>()
    const answer = Promise.withResolvers<WorkspaceReleaseResult>()
    const table = new TestReleaseTable()
    table.putGate = putGate.promise
    table.deleteGate = deleteGate.promise
    const { hub, calls } = hubOf([meta('alpha')], async () => await answer.promise)
    const releaser = createAgentWorkspaceReleaser({ hub, log: () => {} })
    await releaser.attachStorage(storeOf(table))
    const key = releaseKey('agent-1', 'id-alpha')

    const settling = releaser.release('agent-1')
    await Promise.resolve()
    expect(calls).toEqual([])
    putGate.resolve()
    await vi.waitFor(() => {
      expect(calls).toHaveLength(1)
    })
    expect(table.records.has(key)).toBe(true)

    let opened = false
    const opening = Promise.resolve(releaser.beforeUse('agent-1', 'alpha')).then(() => {
      opened = true
    })
    answer.resolve(emptyRelease('agent-1'))
    await Promise.resolve()
    await Promise.resolve()
    expect(opened).toBe(false)
    expect(table.records.has(key)).toBe(true)

    deleteGate.resolve()
    await opening
    await settling
    expect(opened).toBe(true)
    expect(table.records.has(key)).toBe(false)
  })

  it('restores by node identity, follows a rename, and never targets a same-name replacement', async () => {
    const table = new TestReleaseTable([
      [releaseKey('agent-1', 'id-old'), releaseRecord('agent-1', 'id-old', 'old')],
    ])
    const fake = hubOf([{ nodeId: 'id-old', name: 'renamed', status: 'offline' }], async () =>
      emptyRelease('agent-1'),
    )
    const releaser = createAgentWorkspaceReleaser({ hub: fake.hub, log: () => {} })
    await releaser.attachStorage(storeOf(table))
    expect(fake.calls).toEqual([])

    fake.setStatus('renamed', 'online')
    releaser.nodeOnline('id-old')
    await vi.waitFor(() => {
      expect(fake.calls).toHaveLength(1)
    })
    expect(fake.calls[0]?.node).toBe('renamed')
    await vi.waitFor(() => {
      expect(table.records.size).toBe(0)
    })

    const replacementTable = new TestReleaseTable([
      [releaseKey('agent-2', 'id-old'), releaseRecord('agent-2', 'id-old', 'alpha')],
    ])
    const replacement = hubOf([{ nodeId: 'id-new', name: 'alpha', status: 'online' }], async () =>
      emptyRelease('agent-2'),
    )
    const other = createAgentWorkspaceReleaser({ hub: replacement.hub, log: () => {} })
    await other.attachStorage(storeOf(replacementTable))
    await Promise.resolve()
    expect(replacement.calls).toEqual([])
    expect(replacementTable.records.size).toBe(1)
  })

  it('pauses a pre-mount-open conflict durably across restarts until a real disposal', async () => {
    const key = releaseKey('agent-1', 'id-alpha')
    const table = new TestReleaseTable([[key, releaseRecord('agent-1', 'id-alpha', 'alpha')]])
    const { hub, calls } = hubOf([meta('alpha')], async () => emptyRelease('agent-1'))
    const first = createAgentWorkspaceReleaser({ hub, log: () => {} })

    // The open passed before storage attached; the stored row is older than it.
    await first.beforeUse('agent-1', 'alpha')
    await first.attachStorage(storeOf(table))
    expect(calls).toEqual([])
    expect(table.records.get(key)).toMatchObject({ paused: true })
    first.shutdown()

    // A restart loads the paused row and must not replay it automatically.
    const second = createAgentWorkspaceReleaser({ hub, log: () => {} })
    await second.attachStorage(storeOf(table))
    await Promise.resolve()
    expect(calls).toEqual([])
    expect(table.records.get(key)).toMatchObject({ paused: true })

    // Only the Agent's real disposal registers the release again.
    await second.release('agent-1')
    expect(calls).toHaveLength(1)
    expect(table.records.size).toBe(0)
  })

  it('logs a write failure and sends nothing it could not record', async () => {
    const table = new TestReleaseTable()
    table.putFailure = new Error('disk full')
    const lines: string[] = []
    const { hub, calls } = hubOf([meta('alpha')], async () => emptyRelease('agent-1'))
    const releaser = createAgentWorkspaceReleaser({ hub, log: (line) => lines.push(line) })
    await releaser.attachStorage(storeOf(table))

    await releaser.release('agent-1')
    expect(calls).toEqual([])
    expect(lines.some((line) => line.includes('disk full'))).toBe(true)

    releaser.nodeOnline('id-alpha')
    await Promise.resolve()
    expect(calls).toEqual([])

    const signal = new AbortController()
    const opening = releaser.beforeUse('agent-1', 'alpha', signal.signal)
    signal.abort()
    await expect(opening).rejects.toMatchObject({ code: 'cancelled' })
  })

  it('keeps the row and gate when deletion fails, then replays idempotently after restart', async () => {
    const table = new TestReleaseTable()
    table.deleteFailure = new Error('delete refused')
    const lines: string[] = []
    const { hub, calls } = hubOf([meta('alpha')], async () => emptyRelease('agent-1'))
    const first = createAgentWorkspaceReleaser({ hub, log: (line) => lines.push(line) })
    await first.attachStorage(storeOf(table))
    await first.release('agent-1')

    expect(calls).toHaveLength(1)
    expect(table.records.size).toBe(1)
    expect(lines.some((line) => line.includes('delete refused'))).toBe(true)

    const signal = new AbortController()
    const opening = first.beforeUse('agent-1', 'alpha', signal.signal)
    signal.abort()
    await expect(opening).rejects.toMatchObject({ code: 'cancelled' })
    first.shutdown()

    table.deleteFailure = undefined
    const second = createAgentWorkspaceReleaser({ hub, log: () => {} })
    await second.attachStorage(storeOf(table))
    await vi.waitFor(() => {
      expect(calls).toHaveLength(2)
    })
    await vi.waitFor(() => {
      expect(table.records.size).toBe(0)
    })
  })

  it('pauses a durable release after a final refusal without retrying forever', async () => {
    const table = new TestReleaseTable()
    const key = releaseKey('agent-1', 'id-alpha')
    const lines: string[] = []
    const { hub, calls } = hubOf([meta('alpha')], async () => {
      throw new SigilError('node_unknown', 'no such node')
    })
    const releaser = createAgentWorkspaceReleaser({ hub, log: (line) => lines.push(line) })
    await releaser.attachStorage(storeOf(table))
    await releaser.release('agent-1')

    expect(calls).toHaveLength(1)
    expect(table.records.get(key)).toMatchObject({ paused: true })
    releaser.nodeOnline('id-alpha')
    await Promise.resolve()
    expect(calls).toHaveLength(1)
    expect(lines.some((line) => line.includes('paused'))).toBe(true)
    expect(await releaser.beforeUse('agent-1', 'alpha')).toBeUndefined()
  })

  it('shuts a restore down safely when storage detaches mid-write', async () => {
    const putGate = Promise.withResolvers<void>()
    const table = new TestReleaseTable([
      [releaseKey('agent-1', 'id-alpha'), releaseRecord('agent-1', 'id-alpha', 'alpha')],
    ])
    table.putGate = putGate.promise
    const { hub, calls } = hubOf([meta('alpha')], async () => emptyRelease('agent-1'))
    const releaser = createAgentWorkspaceReleaser({ hub, log: () => {} })
    await releaser.beforeUse('agent-1', 'alpha')
    const store = storeOf(table)

    const attaching = releaser.attachStorage(store)
    const detaching = releaser.detachStorage()
    putGate.resolve()
    await Promise.all([attaching, detaching])
    expect(calls).toEqual([])
    expect(store.attached).toBe(false)
    expect(await releaser.beforeUse('agent-1', 'alpha')).toBeUndefined()
  })

  it('starts reachable nodes without waiting for offline durable nodes', async () => {
    const answer = Promise.withResolvers<WorkspaceReleaseResult>()
    const table = new TestReleaseTable()
    const { hub, calls } = hubOf(
      [meta('alpha'), meta('offline', 'offline')],
      async () => await answer.promise,
    )
    const releaser = createAgentWorkspaceReleaser({ hub, log: () => {} })
    await releaser.attachStorage(storeOf(table))
    const settling = releaser.release('agent-1')
    await vi.waitFor(() => {
      expect(calls).toHaveLength(1)
    })
    expect(calls[0]?.node).toBe('alpha')
    expect(table.records.size).toBe(2)

    answer.resolve(emptyRelease('agent-1'))
    await settling
    expect(table.records.size).toBe(1)
  })
})

describe('Durable release ordering and teardown', () => {
  it('fences a reconnect behind its own commit without waiting on another node write', async () => {
    const alphaKey = releaseKey('agent-1', 'id-alpha')
    const betaKey = releaseKey('agent-1', 'id-beta')
    const alphaGate = Promise.withResolvers<void>()
    const betaGate = Promise.withResolvers<void>()
    const table = new TestReleaseTable()
    table.keyPutGates.set(alphaKey, alphaGate.promise)
    table.keyPutGates.set(betaKey, betaGate.promise)
    const fake = hubOf([meta('alpha', 'offline'), meta('beta', 'offline')], async () =>
      emptyRelease('agent-1'),
    )
    const releaser = createAgentWorkspaceReleaser({ hub: fake.hub, log: () => {} })
    await releaser.attachStorage(storeOf(table))

    const round = releaser.release('agent-1')
    // Both independent writes begin before either gate is released.
    expect(table.putStarts.toSorted()).toEqual([alphaKey, betaKey].toSorted())
    fake.setStatus('beta', 'online')
    releaser.nodeOnline('id-beta')
    await Promise.resolve()
    expect(fake.calls).toEqual([])

    betaGate.resolve()
    await vi.waitFor(() => {
      expect(fake.calls).toHaveLength(1)
    })
    expect(fake.calls[0]?.node).toBe('beta')
    await vi.waitFor(() => {
      expect(table.records.has(betaKey)).toBe(false)
    })
    // Alpha is still blocked in its write; beta's ack did not leave a row.
    expect(table.records.has(alphaKey)).toBe(false)

    alphaGate.resolve()
    await round
    expect(table.records.get(alphaKey)).toMatchObject({
      agent: 'agent-1',
      nodeId: 'id-alpha',
      paused: false,
    })
    expect(table.records.has(betaKey)).toBe(false)
  })

  it('holds an acknowledgement until its late-mount registration is committed', async () => {
    const alphaKey = releaseKey('agent-1', 'id-alpha')
    const betaKey = releaseKey('agent-1', 'id-beta')
    const alphaGate = Promise.withResolvers<void>()
    const betaGate = Promise.withResolvers<void>()
    const betaAnswer = Promise.withResolvers<WorkspaceReleaseResult>()
    const alphaAnswer = Promise.withResolvers<WorkspaceReleaseResult>()
    const table = new TestReleaseTable()
    table.keyPutGates.set(alphaKey, alphaGate.promise)
    table.keyPutGates.set(betaKey, betaGate.promise)
    const { hub, calls } = hubOf([meta('alpha'), meta('beta')], async (node) =>
      node === 'alpha' ? await alphaAnswer.promise : await betaAnswer.promise,
    )
    const releaser = createAgentWorkspaceReleaser({ hub, log: () => {} })

    const round = releaser.release('agent-1')
    expect(calls.map((call) => call.node).toSorted()).toEqual(['alpha', 'beta'])
    const attaching = releaser.attachStorage(storeOf(table))
    expect(table.putStarts.toSorted()).toEqual([alphaKey, betaKey].toSorted())

    betaAnswer.resolve(emptyRelease('agent-1'))
    await Promise.resolve()
    await Promise.resolve()
    expect(table.writes.filter((write) => write.endsWith(betaKey))).toEqual([])
    const signal = new AbortController()
    const opening = releaser.beforeUse('agent-1', 'beta', signal.signal)
    signal.abort()
    await expect(opening).rejects.toMatchObject({ code: 'cancelled' })

    betaGate.resolve()
    await vi.waitFor(() => {
      expect(table.writes.filter((write) => write.endsWith(betaKey))).toEqual([
        `put:${betaKey}`,
        `delete:${betaKey}`,
      ])
    })
    expect(table.records.has(betaKey)).toBe(false)

    alphaGate.resolve()
    alphaAnswer.resolve(emptyRelease('agent-1'))
    await attaching
    await round
    await vi.waitFor(() => {
      expect(table.records.size).toBe(0)
    })
    expect(await releaser.beforeUse('agent-1', 'beta')).toBeUndefined()
  })

  it('keeps the open gate closed when a durable pause write fails', async () => {
    const answer = Promise.withResolvers<WorkspaceReleaseResult>()
    const table = new TestReleaseTable()
    const lines: string[] = []
    const { hub, calls } = hubOf([meta('alpha')], async () => await answer.promise)
    const releaser = createAgentWorkspaceReleaser({ hub, log: (line) => lines.push(line) })
    await releaser.attachStorage(storeOf(table))

    const round = releaser.release('agent-1')
    await vi.waitFor(() => {
      expect(calls).toHaveLength(1)
    })
    const key = releaseKey('agent-1', 'id-alpha')
    expect(table.records.get(key)).toMatchObject({ paused: false })
    table.keyPutFailures.set(key, new Error('pause refused'))
    answer.reject(new SigilError('ws_unknown', 'final refusal'))
    await round

    expect(table.records.get(key)).toMatchObject({ paused: false })
    expect(lines.some((line) => line.includes('pause write failed'))).toBe(true)
    const signal = new AbortController()
    const opening = releaser.beforeUse('agent-1', 'alpha', signal.signal)
    signal.abort()
    await expect(opening).rejects.toMatchObject({ code: 'cancelled' })
    releaser.shutdown()
  })

  it('fences a fresh deployment instance before a failed pause and throughout the next restart', async ({
    onTestFinished,
  }) => {
    const home = mkdtempSync(join(tmpdir(), 'grimoire-release-'))
    onTestFinished(() => rmSync(home, { recursive: true, force: true }))
    const journalMarker = join(home, 'required')
    const key = releaseKey('agent-1', 'id-alpha')
    const table = new TestReleaseTable()
    const node = meta('alpha', 'offline')
    const fake = hubOf([node], async () => {
      throw new SigilError('ws_unknown', 'cannot release')
    })
    const boot = (hub: SigilHub) =>
      createAgentWorkspaceReleaser({ hub, journalMarker, log: () => {} })
    const old = boot(fake.hub)
    await old.attachStorage(storeOf(table))
    await old.release('agent-1')
    old.shutdown()
    expect(table.records.get(key)).toMatchObject({ paused: false })

    node.status = 'online'
    const cold = boot(fake.hub)
    const abort = new AbortController()
    const opening = cold.beforeUse('agent-1', 'alpha', abort.signal)
    table.putFailure = new Error('pause refused')
    await cold.attachStorage(storeOf(table))
    await cold.settle()
    expect(fake.calls).toHaveLength(1)
    expect(table.records.get(key)).toMatchObject({ paused: false })
    abort.abort()
    await expect(opening).rejects.toMatchObject({ code: 'cancelled' })
    cold.shutdown()

    const answer = Promise.withResolvers<WorkspaceReleaseResult>()
    const next = hubOf([node], async () => await answer.promise)
    const restored = boot(next.hub)
    table.putFailure = undefined
    const order: string[] = []
    const admitted = Promise.resolve(restored.beforeUse('agent-1', 'alpha')).then(() => {
      order.push('open')
    })
    await restored.attachStorage(storeOf(table))
    expect(next.calls).toHaveLength(1)
    order.push('release')
    answer.resolve(emptyRelease('agent-1'))
    await admitted
    expect(order).toEqual(['release', 'open'])
    expect(table.records.has(key)).toBe(false)
    await restored.detachStorage()
    restored.storageUnavailable()
    const controller = new AbortController()
    const detached = restored.beforeUse('agent-1', 'alpha', controller.signal)
    controller.abort()
    await expect(detached).rejects.toMatchObject({ code: 'cancelled' })
    restored.shutdown()
  })

  it('refuses to publish a release when the durable admission interlock cannot be created', async ({
    onTestFinished,
  }) => {
    const home = mkdtempSync(join(tmpdir(), 'grimoire-release-'))
    onTestFinished(() => rmSync(home, { recursive: true, force: true }))
    const journalMarker = join(home, 'blocked')
    writeFileSync(journalMarker, '')
    const { hub, calls } = hubOf([meta('alpha')], async () => emptyRelease('agent-1'))
    const host = createAgentWorkspaceReleaser({ hub, journalMarker, log: () => {} })
    const table = new TestReleaseTable()
    await host.attachStorage(storeOf(table))
    await host.release('agent-1')
    await expect(host.beforeUse('agent-1', 'alpha')).rejects.toMatchObject({
      code: 'upstream_error',
    })
    expect(table.records.size).toBe(0)
    expect(calls).toEqual([])
    host.shutdown()
  })

  it('retains pre-mount conflict markers when a restore pause write fails', async () => {
    const key = releaseKey('agent-1', 'id-alpha')
    const table = new TestReleaseTable([[key, releaseRecord('agent-1', 'id-alpha', 'alpha')]])
    const { hub, calls } = hubOf([meta('alpha')], async () => emptyRelease('agent-1'))
    const releaser = createAgentWorkspaceReleaser({ hub, log: () => {} })
    await releaser.beforeUse('agent-1', 'alpha')
    table.keyPutFailures.set(key, new Error('pause refused'))

    await releaser.attachStorage(storeOf(table))
    expect(table.records.get(key)).toMatchObject({ paused: false })
    expect(calls).toEqual([])
    await expect(releaser.beforeUse('agent-1', 'alpha')).rejects.toMatchObject({
      code: 'upstream_error',
    })

    await releaser.detachStorage()
    table.keyPutFailures.delete(key)
    await releaser.attachStorage(storeOf(table))
    expect(table.records.get(key)).toMatchObject({ paused: true })
    expect(calls).toEqual([])
    expect(await releaser.beforeUse('agent-1', 'alpha')).toBeUndefined()
  })

  it('drains conflict pauses during shutdown and after an opening domain arrives', async () => {
    const alphaKey = releaseKey('agent-1', 'id-alpha')
    const betaKey = releaseKey('agent-1', 'id-beta')
    const alphaGate = Promise.withResolvers<void>()
    const table = new TestReleaseTable([
      [alphaKey, releaseRecord('agent-1', 'id-alpha', 'alpha')],
      [betaKey, releaseRecord('agent-1', 'id-beta', 'beta')],
    ])
    table.keyPutGates.set(alphaKey, alphaGate.promise)
    const fake = hubOf([meta('alpha'), meta('beta')], async () => emptyRelease('agent-1'))
    const releaser = createAgentWorkspaceReleaser({ hub: fake.hub, log: () => {} })
    await releaser.beforeUse('agent-1', 'alpha')
    await releaser.beforeUse('agent-1', 'beta')

    const attaching = releaser.attachStorage(storeOf(table))
    expect(table.putStarts.toSorted()).toEqual([alphaKey, betaKey].toSorted())
    releaser.shutdown()
    alphaGate.resolve()
    await attaching
    expect(table.records.get(alphaKey)).toMatchObject({ paused: true })
    expect(table.records.get(betaKey)).toMatchObject({ paused: true })
    expect(fake.calls).toEqual([])

    const opening = new TestReleaseTable([
      [alphaKey, releaseRecord('agent-1', 'id-alpha', 'alpha')],
      [betaKey, releaseRecord('agent-1', 'id-beta', 'beta')],
    ])
    const second = createAgentWorkspaceReleaser({ hub: fake.hub, log: () => {} })
    await second.beforeUse('agent-1', 'alpha')
    await second.beforeUse('agent-1', 'beta')
    second.shutdown()
    await second.attachStorage(storeOf(opening))
    expect(opening.records.get(alphaKey)).toMatchObject({ paused: true })
    expect(opening.records.get(betaKey)).toMatchObject({ paused: true })
  })

  it('clears reactivated paused records after disposal so a detached release is not suppressed', async () => {
    const key = releaseKey('agent-1', 'id-alpha')
    const table = new TestReleaseTable([[key, releaseRecord('agent-1', 'id-alpha', 'alpha', true)]])
    const { hub, calls } = hubOf([meta('alpha')], async () => emptyRelease('agent-1'))
    const releaser = createAgentWorkspaceReleaser({ hub, log: () => {} })
    await releaser.attachStorage(storeOf(table))
    await releaser.release('agent-1')
    expect(calls).toHaveLength(1)
    expect(table.records.size).toBe(0)

    await releaser.detachStorage()
    await releaser.release('agent-1')
    expect(calls).toHaveLength(2)
    expect(await releaser.beforeUse('agent-1', 'alpha')).toBeUndefined()
  })

  it('rechecks the alias and pending release after a waited delete completes', async () => {
    vi.useFakeTimers()
    try {
      const keyX = releaseKey('agent-1', 'id-x')
      const keyY = releaseKey('agent-1', 'id-y')
      const table = new TestReleaseTable([
        [keyX, releaseRecord('agent-1', 'id-x', 'shared')],
        [keyY, releaseRecord('agent-1', 'id-y', 'shared')],
      ])
      const xDeleteGate = Promise.withResolvers<void>()
      table.keyDeleteGates.set(keyX, xDeleteGate.promise)
      const rows: NodeRow[] = [{ nodeId: 'id-x', name: 'shared', status: 'online' }]
      let request = 0
      const fake = hubOf(rows, async () => {
        request += 1
        if (request === 2) throw new SigilError('overloaded', 'busy')
        return emptyRelease('agent-1')
      })
      const releaser = createAgentWorkspaceReleaser({ hub: fake.hub, log: () => {} })
      await releaser.attachStorage(storeOf(table))
      await Promise.resolve()

      let opened = false
      const opening = Promise.resolve(releaser.beforeUse('agent-1', 'shared')).then(() => {
        opened = true
      })
      rows[0] = { nodeId: 'id-y', name: 'shared', status: 'online' }
      releaser.nodeOnline('id-y')
      await settleMicrotasks(20)
      expect(fake.calls).toHaveLength(2)

      xDeleteGate.resolve()
      await settleMicrotasks(20)
      expect(opened).toBe(false)

      await vi.advanceTimersByTimeAsync(WORKSPACE_RELEASE_RETRY_MIN_MS)
      await opening
      expect(opened).toBe(true)
      expect(fake.calls).toHaveLength(3)
      expect(table.records.has(keyY)).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })

  it('treats a wrong-agent or malformed answer as a final refusal, not deletion', async () => {
    const table = new TestReleaseTable()
    let response = 0
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a deliberately malformed node answer exercises the refusal path
    const malformed = {
      agent: 'agent-1',
      workspaces: [{ name: 'proj', outcome: 'bogus', holder_count: 0 }],
    } as unknown as WorkspaceReleaseResult
    const { hub, calls } = hubOf([meta('alpha')], async () => {
      response += 1
      if (response === 1) return { agent: 'other', workspaces: [] }
      return malformed
    })
    const releaser = createAgentWorkspaceReleaser({ hub, log: () => {} })
    await releaser.attachStorage(storeOf(table))
    const key = releaseKey('agent-1', 'id-alpha')

    await releaser.release('agent-1')
    expect(table.records.get(key)).toMatchObject({ paused: true })
    await releaser.release('agent-1')
    expect(table.records.get(key)).toMatchObject({ paused: true })
    expect(calls).toHaveLength(2)
  })
})

describe('Durable release replacement and no-storage paths', () => {
  it('starts a replacement disposal instead of joining the old node round', async () => {
    const alphaKey = releaseKey('agent-1', 'id-alpha')
    const betaKey = releaseKey('agent-1', 'id-beta')
    const alphaGate = Promise.withResolvers<void>()
    const table = new TestReleaseTable()
    table.keyPutGates.set(alphaKey, alphaGate.promise)
    const { hub, calls } = hubOf([meta('alpha'), meta('beta')], async () => emptyRelease('agent-1'))
    const releaser = createAgentWorkspaceReleaser({ hub, log: () => {} })
    await releaser.attachStorage(storeOf(table))

    const first = releaser.release('agent-1')
    await vi.waitFor(() => {
      expect(calls.filter((call) => call.node === 'beta')).toHaveLength(1)
    })
    await vi.waitFor(() => {
      expect(table.writes.filter((write) => write.endsWith(betaKey))).toEqual([
        `put:${betaKey}`,
        `delete:${betaKey}`,
      ])
    })
    expect(await releaser.beforeUse('agent-1', 'beta')).toBeUndefined()

    const second = releaser.release('agent-1')
    expect(second).not.toBe(first)
    await vi.waitFor(() => {
      expect(calls.filter((call) => call.node === 'beta')).toHaveLength(2)
    })
    await vi.waitFor(() => {
      expect(table.writes.filter((write) => write.endsWith(betaKey))).toEqual([
        `put:${betaKey}`,
        `delete:${betaKey}`,
        `put:${betaKey}`,
        `delete:${betaKey}`,
      ])
    })

    alphaGate.resolve()
    await Promise.all([first, second])
    expect(table.records.size).toBe(0)
  })

  it('uses memory disposal for a paused row when storage is detached', async () => {
    const key = releaseKey('agent-1', 'id-alpha')
    const table = new TestReleaseTable([[key, releaseRecord('agent-1', 'id-alpha', 'alpha', true)]])
    const { hub, calls } = hubOf([meta('alpha')], async () => emptyRelease('agent-1'))
    const releaser = createAgentWorkspaceReleaser({ hub, log: () => {} })
    await releaser.attachStorage(storeOf(table))
    await releaser.detachStorage()

    await releaser.release('agent-1')
    expect(calls).toHaveLength(1)
    expect(table.records.get(key)).toMatchObject({ paused: true })
    expect(await releaser.beforeUse('agent-1', 'alpha')).toBeUndefined()
  })

  it('does not bypass retry backoff after the commit starts an overloaded attempt', async () => {
    vi.useFakeTimers()
    try {
      const table = new TestReleaseTable()
      let attempts = 0
      const { hub, calls } = hubOf([meta('alpha')], async () => {
        attempts += 1
        if (attempts === 1) throw new SigilError('overloaded', 'busy')
        return emptyRelease('agent-1')
      })
      const releaser = createAgentWorkspaceReleaser({ hub, log: () => {} })
      await releaser.attachStorage(storeOf(table))

      await releaser.release('agent-1')
      await Promise.resolve()
      await Promise.resolve()
      expect(calls).toHaveLength(1)
      expect(table.records.size).toBe(1)

      await vi.advanceTimersByTimeAsync(WORKSPACE_RELEASE_RETRY_MIN_MS)
      await settleMicrotasks(10)
      expect(calls).toHaveLength(2)
      expect(table.records.size).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not mark an open that an offline node refused as a pre-mount conflict', async () => {
    const key = releaseKey('agent-1', 'id-alpha')
    const table = new TestReleaseTable([[key, releaseRecord('agent-1', 'id-alpha', 'alpha')]])
    const { hub, calls } = hubOf([meta('alpha', 'offline')], async () => emptyRelease('agent-1'))
    const releaser = createAgentWorkspaceReleaser({ hub, log: () => {} })

    expect(await releaser.beforeUse('agent-1', 'alpha')).toBeUndefined()
    await releaser.attachStorage(storeOf(table))
    expect(table.records.get(key)).toMatchObject({ paused: false })
    expect(calls).toEqual([])
  })
})
