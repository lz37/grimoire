import { describe, expect, it } from 'vitest'

import { MemoryAgentAccessStore } from '#arcanist/domain/access'

import { composedRuntime } from './target-stages-fixture.js'

import type { Arcanist, Produced } from 'arcanist'

const JOB = { id: '3-1k', bytes: 288, lines: 24 }

interface Runtime {
  readonly call: (name: string, args: object, agentId: string) => Promise<Produced>
  readonly arcanist: Arcanist
}

/** Start one real background shell through the public contract and answer its path. */
async function launch(runtime: Runtime, agent: string, target: string): Promise<string> {
  const started = await runtime.call(
    'shell',
    { target, command: 'sleep 1', run_in_background: true },
    agent,
  )
  expect(started.isError).toBeUndefined()
  const stored = started.execution?.stored
  expect(stored).toMatchObject({ target: 'result', selector: ['-200'] })
  if (stored === undefined) throw new Error('background shell launch stored no result')
  expect(stored.path).toMatch(/^[0-9a-f]{32}$/u)
  return stored.path
}

describe('finishing a background job', () => {
  it('does not produce a path for output that was never registered', async () => {
    const access = new MemoryAgentAccessStore()
    await access.registerManaged('child', {
      permissions: { allow: [{ kind: 'node', node: 'alpha' }] },
    })
    const { arcanist } = composedRuntime(access)

    expect(await arcanist.finishJob('child', 'alpha', 'alpha-id', JOB)).toBeUndefined()
  })

  it('returns the path registered by the earlier launch and stays idempotent', async () => {
    const access = new MemoryAgentAccessStore()
    await access.registerManaged('child', {
      permissions: { allow: [{ kind: 'node', node: 'alpha' }] },
    })
    const runtime = composedRuntime(access)
    const path = await launch(runtime, 'child', 'node:alpha')

    expect(await runtime.arcanist.finishJob('child', 'alpha', 'alpha-id', JOB)).toBe(path)
    expect(await runtime.arcanist.finishJob('child', 'alpha', 'alpha-id', JOB)).toBe(path)
    expect(
      await runtime.arcanist.finishJob('child', 'alpha', 'alpha-id', {
        id: '4-2k',
        bytes: 12,
        lines: 1,
      }),
    ).toBeUndefined()
  })

  it('checks original Agent ownership and authenticated node identity without current permission', async () => {
    const access = new MemoryAgentAccessStore()
    await access.registerManaged('child', {
      permissions: {
        allow: [
          { kind: 'node', node: 'alpha' },
          { kind: 'node', node: 'beta' },
        ],
      },
    })
    await access.registerManaged('other', {
      permissions: { allow: [{ kind: 'node', node: 'alpha' }] },
    })
    const runtime = composedRuntime(access)
    const path = await launch(runtime, 'child', 'node:alpha')

    expect(await runtime.arcanist.finishJob('other', 'alpha', 'alpha-id', JOB)).toBeUndefined()
    expect(await runtime.arcanist.finishJob('child', 'alpha', 'beta-id', JOB)).toBeUndefined()
    expect(await runtime.arcanist.finishJob('child', 'beta', 'alpha-id', JOB)).toBeUndefined()
    expect(await runtime.arcanist.finishJob('child', 'alpha', 'alpha-id', JOB)).toBe(path)

    await access.registerManaged('child', {
      permissions: { allow: [{ kind: 'node', node: 'beta' }] },
    })
    expect(await runtime.arcanist.finishJob('child', 'alpha', 'alpha-id', JOB)).toBe(path)

    await access.remove('child')
    expect(await runtime.arcanist.finishJob('child', 'alpha', 'alpha-id', JOB)).toBe(path)
    expect(await runtime.arcanist.finishJob('other', 'alpha', 'alpha-id', JOB)).toBeUndefined()
  })

  it('keeps a workspace result bound to its original node, root, and registration', async () => {
    const access = new MemoryAgentAccessStore()
    await access.registerManaged('child', {
      permissions: {
        allow: [
          { kind: 'node', node: 'alpha' },
          { kind: 'workspace', workspace: 'repo' },
        ],
      },
    })
    const runtime = composedRuntime(access)
    const opened = await runtime.call(
      'ws_open',
      { target: 'node:alpha', path: '/roots/alpha/repo', name: 'repo' },
      'child',
    )
    expect(opened.isError).toBeUndefined()
    const path = await launch(runtime, 'child', 'ws:repo')
    const workspace = { name: 'repo', root: '/roots/alpha/repo', registration: 'registration-1' }

    expect(await runtime.arcanist.finishJob('child', 'alpha', 'alpha-id', JOB, workspace)).toBe(
      path,
    )

    // A denied workspace still settles its owner's result, but a node-only
    // completion never resolves a workspace-scoped address.
    await access.registerManaged('child', {
      permissions: {
        allow: [{ kind: 'node', node: 'alpha' }],
        deny: [{ kind: 'workspace', workspace: 'repo' }],
      },
    })
    expect(await runtime.arcanist.finishJob('child', 'alpha', 'alpha-id', JOB, workspace)).toBe(
      path,
    )
    expect(await runtime.arcanist.finishJob('child', 'alpha', 'alpha-id', JOB)).toBeUndefined()

    // The workspace grant is not required either; ownership and binding are enough.
    await access.registerManaged('child', {
      permissions: { allow: [{ kind: 'workspace', workspace: 'repo' }] },
    })
    expect(await runtime.arcanist.finishJob('child', 'alpha', 'alpha-id', JOB, workspace)).toBe(
      path,
    )

    expect(
      await runtime.arcanist.finishJob('child', 'alpha', 'alpha-id', JOB, {
        name: 'repo',
        root: '/roots/alpha/other',
      }),
    ).toBeUndefined()
    expect(
      await runtime.arcanist.finishJob('child', 'alpha', 'alpha-id', JOB, {
        ...workspace,
        registration: 'registration-9',
      }),
    ).toBeUndefined()
    expect(
      await runtime.arcanist.finishJob('child', 'alpha', 'alpha-id', JOB, {
        name: 'missing',
        root: '/roots/alpha/repo',
      }),
    ).toBeUndefined()

    // A missing or stale token fails safe and keeps the mirrored entry.
    runtime.arcanist.forgetWorkspace('alpha-id', 'repo')
    runtime.arcanist.forgetWorkspace('alpha-id', 'repo', 'registration-old')
    expect(await runtime.arcanist.finishJob('child', 'alpha', 'alpha-id', JOB, workspace)).toBe(
      path,
    )
    runtime.arcanist.forgetWorkspace('alpha-id', 'repo', 'registration-1')
    expect(
      await runtime.arcanist.finishJob('child', 'alpha', 'alpha-id', JOB, workspace),
    ).toBeUndefined()
  })
})
