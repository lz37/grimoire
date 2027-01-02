import { SigilError } from 'sigil'
import { describe, expect, it } from 'vitest'

import { ProjectBindings } from '#arcanist/memory/binding'

import { rpcFixture } from '../support/rpc.js'

import type { WorkspaceIdentityResult } from 'sigil'

import type { ProjectBinding } from '#arcanist/memory/binding'
import type { MemoryBinding } from '#arcanist/ports/memory'

const repo: MemoryBinding = {
  target: { kind: 'workspace', node: 'alpha', workspace: 'repo' },
  nodeId: 'node-id',
  root: '/work/repo',
  registration: 'repo-1',
}

function setup(
  answer: (workspace: string) => WorkspaceIdentityResult | Error,
  projects: ProjectBinding[] = [],
  machines?: Readonly<Record<string, string>>,
  online = true,
) {
  return new ProjectBindings(
    {
      isNodeOnline: () => online,
      rpc: rpcFixture((_node, _method, params) => {
        if (
          typeof params !== 'object' ||
          params === null ||
          !('name' in params) ||
          typeof params.name !== 'string'
        ) {
          throw new Error('expected a workspace identity probe')
        }
        const workspace = params.name
        const reply = answer(workspace)
        if (reply instanceof Error) throw reply
        return reply
      }),
    },
    projects,
    machines,
  )
}

const signal = new AbortController().signal

describe('automatic project identity', () => {
  it('uses a normalized upstream remote, otherwise a logical-node and canonical path', async () => {
    const remote = setup(() => ({
      directory: 'v1-fast',
      remote: 'forge.example.org:8443/Team/Repo',
    }))
    await expect(remote.resolve(repo, 'root', signal, () => {})).resolves.toMatchObject({
      space: 'project:/forge.example.org:8443/Team/Repo',
      nodeId: 'node-id',
    })

    const path = setup(() => ({ directory: 'v1-fast' }))
    await expect(path.resolve(repo, 'root', signal, () => {})).resolves.toMatchObject({
      space: 'project:/-/node-id/work/repo',
    })

    const named = setup(() => ({ directory: 'v1-fast' }), [], { 'node-id': 'dev' })
    await expect(named.resolve(repo, 'root', signal, () => {})).resolves.toMatchObject({
      space: 'project:/-/dev/work/repo',
      nodeId: 'dev',
    })
    await expect(
      named.resolve(
        { target: { kind: 'node', node: 'alpha' }, nodeId: 'node-id' },
        'root',
        signal,
        () => {},
      ),
    ).resolves.toMatchObject({ space: 'node:dev', binding: 'node-id' })
  })

  it('rejects ambiguous or unobservable directories instead of guessing or falling back to Global', async () => {
    for (const answer of [
      () => ({ directory: 'v1-fast', remote: 'forge.example/Team/Repo', ambiguous: true }),
      () => ({ directory: '' }),
      () =>
        new SigilError('precondition_failed', 'workspace root changed', {
          data: { reason: 'directory_changed' },
          delivery: 'answered',
        }),
      () => new SigilError('timeout', 'identity probe timed out', { delivery: 'sent' }),
    ]) {
      const bindings = setup(answer)
      // oxlint-disable-next-line no-await-in-loop -- each denial is an independent probe
      await expect(bindings.resolve(repo, 'root', signal, () => {})).rejects.toMatchObject({
        code: 'target_denied',
        data: { reason: 'memory_unavailable' },
      })
    }
  })

  it('lets a trusted explicit override take precedence over discovery without requiring it', async () => {
    const bindings = setup(
      () => ({ directory: 'v1-fast', remote: 'forge.example/Fork/Other', ambiguous: true }),
      [
        { node: 'alpha', path: '/work/repo', project: 'atlas' },
        { node: 'alpha', path: '/work/exact', project: 'project:/team/shared' },
      ],
    )
    await expect(bindings.resolve(repo, 'root', signal, () => {})).resolves.toMatchObject({
      space: 'project:atlas',
    })
    await expect(
      bindings.resolve(
        { ...repo, root: '/work/exact', registration: 'exact-1' },
        'root',
        signal,
        () => {},
      ),
    ).resolves.toMatchObject({ space: 'project:/team/shared' })

    const automatic = setup(() => ({ directory: 'v1-fast', remote: 'forge.example/Team/Repo' }), [])
    await expect(automatic.resolve(repo, 'root', signal, () => {})).resolves.toMatchObject({
      space: 'project:/forge.example/Team/Repo',
    })
  })

  it('tracks the physical directory token, optional machine names, and registered candidates', async () => {
    let directory = 'v1-one'
    const bindings = setup(() => ({ directory, remote: 'forge.example/Team/Repo' }))
    expect(bindings.candidate(repo)).toBe(true)
    expect(bindings.candidate({ ...repo, registration: undefined })).toBe(false)
    expect(bindings.candidate({ ...repo, root: undefined })).toBe(false)
    expect(bindings.candidate({ target: { kind: 'global' } })).toBe(true)

    const first = await bindings.resolve(repo, 'root', signal, () => {})
    directory = 'v1-two'
    const second = await bindings.resolve(repo, 'root', signal, () => {})
    expect(second.space).toBe(first.space)
    expect(second.binding).not.toBe(first.binding)

    expect(setup(() => ({ directory: 'v1-one' }), [], undefined, false).candidate(repo)).toBe(false)
    const partialMap = setup(() => ({ directory: 'v1-one' }), [], { 'other-id': 'dev' })
    expect(partialMap.candidate(repo)).toBe(true)
    await expect(
      partialMap.resolve(
        { target: { kind: 'node', node: 'alpha' }, nodeId: 'node-id' },
        'root',
        signal,
        () => {},
      ),
    ).resolves.toMatchObject({ space: 'node:node-id', nodeId: 'node-id' })
    await expect(
      partialMap.resolve(
        { target: { kind: 'node', node: 'alpha' }, nodeId: 'other-id' },
        'root',
        signal,
        () => {},
      ),
    ).resolves.toMatchObject({ space: 'node:dev', nodeId: 'dev' })
    await expect(partialMap.resolve(repo, 'root', signal, () => {})).resolves.toMatchObject({
      space: 'project:/-/node-id/work/repo',
      nodeId: 'node-id',
    })
  })
})
