import { SigilError } from 'sigil'
import { describe, expect, it, vi } from 'vitest'

import {
  createAgentWorkspaceReleaser,
  WORKSPACE_RELEASE_DEADLINE_MS,
  WORKSPACE_RELEASE_RETRY_MIN_MS,
  WORKSPACE_RELEASE_TIMEOUT_MS,
} from '#dsh-grimoire/host/release'

import type { SigilHub, WorkspaceReleaseResult } from 'sigil'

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
  rows: readonly NodeRow[],
  answer: (node: string) => Promise<WorkspaceReleaseResult>,
): FakeHub {
  const calls: Call[] = []
  /** One record in the shape the fan-out reads it. */
  const record = (row: NodeRow) => ({ node_id: row.nodeId, name: row.name, status: row.status })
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
        { name: 'gone', outcome: 'closed', holder_count: 0 },
        { name: 'draining', outcome: 'closing', holder_count: 0 },
        { name: 'broken', outcome: 'failed', holder_count: 0, reason: 'cleanup_failed' },
      ],
    }))
    const releaser = createAgentWorkspaceReleaser({ hub, log: () => {} })
    const seen: string[][] = []
    releaser.onReleased((nodeId, name) => seen.push([nodeId, name]))

    await releaser.release('agent-1')

    // `released` still has another holder, `closing`/`failed` keep a binding the
    // node can answer for; only `closed` removed it from the mirror.
    expect(seen).toEqual([['id-alpha', 'gone']])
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
    const opening = releaser.beforeOpen('agent-1', 'alpha').then(() => {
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
    await expect(releaser.beforeOpen('agent-1', 'alpha')).resolves.toBeUndefined()
  })

  it('does not gate an open on a node the disposed Agent owes nothing', async () => {
    const answer = Promise.withResolvers<WorkspaceReleaseResult>()
    const { hub } = hubOf([meta('alpha'), meta('beta')], async (node) =>
      node === 'alpha' ? await answer.promise : emptyRelease('agent-1'),
    )
    const releaser = createAgentWorkspaceReleaser({ hub, log: () => {} })

    void releaser.release('agent-1')
    await expect(releaser.beforeOpen('agent-1', 'beta')).resolves.toBeUndefined()
    answer.resolve(emptyRelease('agent-1'))
    await releaser.settle()
  })

  it('refuses an open the unreachable node could not accept anyway', async () => {
    const { hub, calls } = hubOf([meta('alpha', 'offline')], async () => emptyRelease('agent-1'))
    const releaser = createAgentWorkspaceReleaser({ hub, log: () => {} })

    await releaser.release('agent-1')
    expect(calls).toEqual([])
    await expect(releaser.beforeOpen('agent-1', 'alpha')).rejects.toMatchObject({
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
    await expect(releaser.beforeOpen('agent-1', 'alpha')).resolves.toBeUndefined()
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
      const opening = releaser.beforeOpen('agent-1', 'alpha').then(() => {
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
      await expect(unknownReleaser.beforeOpen('agent-1', 'alpha')).resolves.toBeUndefined()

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
      await expect(releaser.beforeOpen('agent-1', 'alpha')).resolves.toBeUndefined()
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
    const waiting = releaser.beforeOpen('agent-1', 'alpha')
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
