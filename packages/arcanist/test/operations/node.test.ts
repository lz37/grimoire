import { describe, expect, it, vi } from 'vitest'

import { nodeInfo, nodeList } from '#arcanist/operations/node'

import { makeContext } from '../support/context.js'

import type { Target } from '#arcanist/domain/target'
import type { OperationContext } from '#arcanist/tools/pipeline'
import type { Produced } from '#arcanist/tools/produced'

const listed: Produced = { value: { nodes: [{ name: 'dev' }], total: 1 }, text: 'dev (online)' }
const described: Produced = { value: { name: 'dev', online: true }, text: '{"name":"dev"}' }

const nodeTarget: Target = { kind: 'node', node: 'dev' }
const globalTarget: Target = { kind: 'global' }

describe('node.list', () => {
  it('hands the page to the registry and returns its own value and text', async () => {
    const list = vi.fn(async () => listed)
    const info = vi.fn(async () => described)
    const ctx: OperationContext = {
      ...makeContext({ node: { list, info } }),
      target: globalTarget,
    }

    const produced = await nodeList({ selector: ['2-3'] }, ctx)

    expect(produced).toBe(listed)
    expect(list.mock.calls).toEqual([[['2-3'], expect.any(Function)]])
  })

  it('lists from the start when the call carries no selector', async () => {
    const list = vi.fn(async () => listed)
    const info = vi.fn(async () => described)
    const ctx: OperationContext = {
      ...makeContext({ node: { list, info } }),
      target: globalTarget,
    }

    await nodeList({}, ctx)

    expect(list.mock.calls).toEqual([[undefined, expect.any(Function)]])
  })

  it('refuses raw with the item selector error and never reaches the registry', async () => {
    const list = vi.fn(async () => listed)
    const info = vi.fn(async () => described)
    const ctx: OperationContext = {
      ...makeContext({ node: { list, info } }),
      target: globalTarget,
    }

    await expect(nodeList({ selector: ['raw'] }, ctx)).rejects.toMatchObject({
      code: 'bad_frame',
      data: { reason: 'selector_unsupported', action: 'node.list' },
    })
    expect(list).not.toHaveBeenCalled()
  })
})

describe('node.info', () => {
  it('describes the node the target names and returns the node value', async () => {
    const list = vi.fn(async () => listed)
    const info = vi.fn(async () => described)
    const ctx: OperationContext = {
      ...makeContext({ node: { list, info } }),
      target: nodeTarget,
    }

    const produced = await nodeInfo({}, ctx)

    expect(produced).toBe(described)
    expect(info.mock.calls).toEqual([['dev']])
  })

  it('refuses the global target instead of asking for a node called global', async () => {
    const list = vi.fn(async () => listed)
    const info = vi.fn(async () => described)
    const ctx: OperationContext = {
      ...makeContext({ node: { list, info } }),
      target: globalTarget,
    }

    await expect(nodeInfo({}, ctx)).rejects.toMatchObject({ code: 'node_required' })
    expect(info).not.toHaveBeenCalled()
  })

  it('refuses a selector because the node info reply has no page to continue', async () => {
    const list = vi.fn(async () => listed)
    const info = vi.fn(async () => described)
    const ctx: OperationContext = {
      ...makeContext({ node: { list, info } }),
      target: nodeTarget,
    }

    await expect(nodeInfo({ selector: ['1-5'] }, ctx)).rejects.toMatchObject({
      code: 'bad_frame',
      data: { reason: 'selector_unsupported', action: 'node.info', accepted: [] },
    })
    expect(info).not.toHaveBeenCalled()
  })
})
