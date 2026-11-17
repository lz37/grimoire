import { describe, expect, it, vi } from 'vitest'

import { resultList, resultRead } from '#arcanist/operations/result'

import { makeContext } from '../support/context.js'

import type { Mock } from 'vitest'

import type { ResolvedTarget } from '#arcanist/domain/target'
import type { ResultSource } from '#arcanist/sources/types'
import type { OperationContext } from '#arcanist/tools/pipeline'
import type { Produced } from '#arcanist/tools/produced'

const listed: Produced = { value: { results: [], total: 0 }, text: '(no results)' }
const page: Produced = { value: { id: 'r1', text: 'line' }, text: 'line' }

const nodeResolvedTarget: ResolvedTarget = { kind: 'node', node: 'dev' }
const workspaceResolvedTarget: ResolvedTarget = {
  kind: 'workspace',
  node: 'dev',
  workspace: 'proj',
}
const globalResolvedTarget: ResolvedTarget = { kind: 'global' }

/** One routed result source's two methods, spied, with the context that drives them. */
interface ResultSpies {
  readonly ctx: OperationContext
  readonly list: Mock<ResultSource['list']>
  readonly read: Mock<ResultSource['read']>
}

function context(target: ResolvedTarget | undefined): ResultSpies {
  const list = vi.fn<ResultSource['list']>(async () => listed)
  const read = vi.fn<ResultSource['read']>(async () => page)
  return { ctx: { ...makeContext({ results: { list, read } }), target }, list, read }
}

describe('result.list', () => {
  it('lists on the node the target names and forwards the item selector', async () => {
    const { ctx, list } = context(nodeResolvedTarget)

    const produced = await resultList({ selector: ['1-5'] }, ctx)

    expect(produced).toBe(listed)
    expect(list.mock.calls).toEqual([[{ node: 'dev' }, ['1-5'], 'flat']])
  })

  it('names the node a workspace target resolved to, without a second lookup', async () => {
    const { ctx, list } = context(workspaceResolvedTarget)

    await resultList({}, ctx)

    expect(list.mock.calls).toEqual([[{ node: 'dev', workspace: 'proj' }, undefined, 'flat']])
  })

  it('routes the global target to the host place, never to a node', async () => {
    const { ctx, list } = context(globalResolvedTarget)

    const produced = await resultList({ selector: ['-100'] }, ctx)

    expect(produced).toBe(listed)
    expect(list.mock.calls).toEqual([[{ kind: 'global' }, ['-100'], 'flat']])
  })

  it('refuses a call whose target was never resolved', async () => {
    const { ctx, list } = context(undefined)

    await expect(resultList({}, ctx)).rejects.toMatchObject({ code: 'node_required' })
    expect(list).not.toHaveBeenCalled()
  })

  it('never reads global files, for a node place or a global one', async () => {
    const globalList = vi.fn(async () => listed)
    const globalRead = vi.fn(async () => page)
    const global = { ...makeContext().global, list: globalList, read: globalRead }
    const node = context(nodeResolvedTarget)
    const host = context(globalResolvedTarget)
    const nodeCtx: OperationContext = { ...node.ctx, global }
    const hostCtx: OperationContext = { ...host.ctx, global }

    await Promise.all([
      resultList({}, nodeCtx),
      resultRead({ id: 'r1' }, nodeCtx),
      resultList({}, hostCtx),
      resultRead({ id: 'r1' }, hostCtx),
    ])

    expect(globalList).not.toHaveBeenCalled()
    expect(globalRead).not.toHaveBeenCalled()
  })

  it('refuses raw on the item listing before asking any provider', async () => {
    const { ctx, list } = context(nodeResolvedTarget)

    await expect(resultList({ selector: ['raw'] }, ctx)).rejects.toMatchObject({
      code: 'bad_frame',
      data: { reason: 'selector_unsupported', action: 'result.list' },
    })
    expect(list).not.toHaveBeenCalled()
  })
})

describe('result.read', () => {
  it('reads one id and passes the logical selector through untouched', async () => {
    const { ctx, read } = context(nodeResolvedTarget)

    const produced = await resultRead({ id: 'r1', selector: ['raw'] }, ctx)

    expect(produced).toBe(page)
    expect(read.mock.calls).toEqual([[{ node: 'dev' }, 'r1', { selector: ['raw'] }, 'flat']])
  })

  it('keeps the workspace place for a workspace target', async () => {
    const { ctx, read } = context(workspaceResolvedTarget)

    await resultRead({ id: 'r2' }, ctx)

    expect(read.mock.calls).toEqual([
      [{ node: 'dev', workspace: 'proj' }, 'r2', { selector: undefined }, 'flat'],
    ])
  })

  it('reads the global target from the host place', async () => {
    const { ctx, read } = context(globalResolvedTarget)

    await resultRead({ id: 'r3', selector: ['1-2'] }, ctx)

    expect(read.mock.calls).toEqual([[{ kind: 'global' }, 'r3', { selector: ['1-2'] }, 'flat']])
  })

  it('never forwards a page budget the contract does not declare', async () => {
    const { ctx, read } = context(nodeResolvedTarget)

    await resultRead({ id: 'r4', selector: ['-20'], max_bytes: 4096 }, ctx)

    expect(read.mock.calls).toEqual([[{ node: 'dev' }, 'r4', { selector: ['-20'] }, 'flat']])
  })

  it('refuses a call whose target was never resolved', async () => {
    const { ctx, read } = context(undefined)

    await expect(resultRead({ id: 'r1' }, ctx)).rejects.toMatchObject({ code: 'node_required' })
    expect(read).not.toHaveBeenCalled()
  })
})
