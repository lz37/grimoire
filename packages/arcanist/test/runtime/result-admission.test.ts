import { describe, expect, it } from 'vitest'

import { ProgramBudget } from '#arcanist/runtime/budget'
import { programBytes } from '#arcanist/tools/produced'

import { makeHarness, readPage, storedShell } from './result-index-fixture.js'

function program(maxBytes = 4096) {
  return {
    maxBytes: 4096,
    budget: new ProgramBudget({ maxCalls: 8, maxBytes, perAgent: 4, perNode: 1, perService: 4 }),
  }
}

describe('resource admission under live grants', () => {
  it('queues logical results by physical node, not by workspace or default', async () => {
    const h = makeHarness()
    await h.listWorkspaces()
    const first = await storedShell(h, 'node:alpha', 'first')
    const second = await storedShell(h, 'ws:repo-a', 'second')
    const other = await storedShell(h, 'node:beta', 'other')
    await h.call('set_default_target', { target: 'node:beta' })
    const opts = program()
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const sent: unknown[] = []
    h.routes['result.read'] = async (_node, { id }) => {
      sent.push(id)
      if (id === 'first') {
        entered.resolve()
        await release.promise
      }
      return readPage(`1:${String(id)}`)
    }
    const read = (path: string) => h.call('read', { target: 'result', path }, 'parent', opts)
    try {
      const held = read(first.path)
      await entered.promise
      const queued = read(second.path)
      const concurrent = await read(other.path)
      expect(concurrent.program).toEqual({ status: 'complete', value: readPage('1:other') })
      expect(sent).toEqual(['first', 'other'])
      expect(opts.budget.snapshot().queued).toBe(1)
      release.resolve()
      const [a, b] = await Promise.all([held, queued])
      expect(b.program?.value).toEqual(readPage('1:second'))
      expect(opts.budget.snapshot().nodes['alpha']).toMatchObject({
        peak: 1,
        dispatched: 2,
        bytes: programBytes(a.value) + programBytes(b.value),
      })
      expect(h.rpcCalls.at(-1)?.options).toMatchObject({
        binding: { node_id: 'alpha-id', workspace: 'repo-a', registration: 'reg-alpha-1' },
      })
    } finally {
      release.resolve()
      opts.budget.close()
    }
  })

  it.each(['.', 'body'])(
    'limits result %s without exposing unmetered program data',
    async (kind) => {
      const h = makeHarness()
      const receipt = await storedShell(h, 'node:alpha', 'output')
      const path = kind === '.' ? '.' : receipt.path
      const opts = program(4)
      const read = (maxBytes: number) =>
        h.call('read', { target: 'result', path }, 'parent', { ...opts, maxBytes })
      try {
        expect((await read(1)).program).toEqual({ status: 'limit', reason: 'program_bytes' })
        const overflow = await read(opts.maxBytes)
        expect(overflow.program).toEqual({ status: 'limit', reason: 'total_bytes' })
        expect(opts.budget.snapshot().bytes).toBe(programBytes(overflow.value))
        expect(h.rpcCalls.filter((call) => call.method === 'result.read')).toHaveLength(
          kind === '.' ? 0 : 2,
        )
      } finally {
        opts.budget.close()
      }
    },
  )

  it('does not ask the next workspace provider or return revoked rows after access narrows', async () => {
    const h = makeHarness()
    const list = h.routes['workspace.list']
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    h.routes['workspace.list'] = async (...args) => {
      entered.resolve()
      await release.promise
      return list(...args)
    }
    const pending = h.call('ws_ls', {})
    await entered.promise
    await h.access.registerManaged('parent', { permissions: { allow: [{ kind: 'global' }] } })
    release.resolve()
    const answer = await pending
    expect(answer.isError).toBeUndefined()
    expect(answer.text).not.toContain('repo-a')
    expect(answer.text).not.toContain('repo-b')
    expect(h.rpcCalls.map((call) => call.node)).toEqual(['alpha'])
  })
})
