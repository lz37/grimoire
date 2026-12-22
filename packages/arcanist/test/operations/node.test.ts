import { describe, expect, it, vi } from 'vitest'

import { nodeInfo, nodeList } from '#arcanist/operations/node'

import { makeContext } from '../support/context.js'

import type { ResolvedTarget } from '#arcanist/domain/target'
import type { NodeSource } from '#arcanist/sources/types'
import type { OperationContext } from '#arcanist/tools/pipeline'
import type { Produced } from '#arcanist/tools/produced'

const listed: Produced = {
  value: { nodes: [{ target: 'node:dev', name: 'dev' }], total: 1 },
  text: '| node:dev | dev | online | |',
}
const described: Produced = {
  value: { name: 'dev', online: true },
  text: '1:Node: dev\n2:Status: online',
}
const globalDescribed: Produced = {
  value: { name: 'global', online: true },
  text: '1:Node: global\n2:Status: online',
}

const nodeTarget: ResolvedTarget = { kind: 'node', node: 'dev' }
const globalTarget: ResolvedTarget = { kind: 'global' }
const workspaceTarget: ResolvedTarget = { kind: 'workspace', node: 'dev', workspace: 'proj' }

function nodeContext(target: ResolvedTarget, node: Partial<NodeSource>): OperationContext {
  const base = makeContext({
    node: {
      list: vi.fn(async () => listed),
      names: vi.fn(async () => ['dev']),
      info: vi.fn(async () => described),
      global: vi.fn(async () => globalDescribed),
      ...node,
    },
  })
  return { ...base, target }
}

describe('node.list', () => {
  it('hands the page to the registry and returns its own value and text', async () => {
    const list = vi.fn(async () => listed)
    const ctx = nodeContext(globalTarget, { list })

    const produced = await nodeList({ selector: ['2-3'] }, ctx)

    expect(produced).toBe(listed)
    expect(list.mock.calls).toEqual([[['2-3'], expect.any(Function)]])
  })

  it('lists from the start when the call carries no selector', async () => {
    const list = vi.fn(async () => listed)
    const ctx = nodeContext(globalTarget, { list })

    await nodeList({}, ctx)

    expect(list.mock.calls).toEqual([[undefined, expect.any(Function)]])
  })

  it('accepts raw and refuses mixing raw with folded before calling the source', async () => {
    const list = vi.fn(async () => listed)
    const ctx = nodeContext(globalTarget, { list })

    await expect(nodeList({ selector: ['raw'] }, ctx)).resolves.toBe(listed)
    expect(list.mock.calls).toEqual([[['raw'], expect.any(Function)]])
    await expect(nodeList({ selector: ['raw', 'folded:1-2'] }, ctx)).rejects.toMatchObject({
      code: 'bad_frame',
      data: { reason: 'selector_unsupported', kind: 'raw_folded', action: 'node.list' },
    })
    expect(list).toHaveBeenCalledTimes(1)
  })
})

describe('node.info', () => {
  it('describes the node the target names and forwards the selector', async () => {
    const info = vi.fn(async () => described)
    const ctx = nodeContext(nodeTarget, { info })

    const produced = await nodeInfo({ selector: ['101-200'] }, ctx)

    expect(produced).toBe(described)
    expect(info.mock.calls).toEqual([['dev', ['101-200']]])
  })

  it('asks for the default first page when the selector is omitted', async () => {
    const info = vi.fn(async () => described)
    const ctx = nodeContext(nodeTarget, { info })

    await nodeInfo({}, ctx)

    // An omitted selector starts on the same document's default folded page.
    expect(info.mock.calls).toEqual([['dev', []]])
  })

  it('accepts raw on the description text', async () => {
    const info = vi.fn(async () => described)
    const ctx = nodeContext(nodeTarget, { info })

    await nodeInfo({ selector: ['raw'] }, ctx)

    expect(info.mock.calls).toEqual([['dev', ['raw']]])
  })

  it('rejects an unparseable selector before the registry is asked', async () => {
    const info = vi.fn(async () => described)
    const ctx = nodeContext(nodeTarget, { info })

    await expect(nodeInfo({ selector: ['5-1-2'] }, ctx)).rejects.toMatchObject({
      code: 'bad_frame',
    })
    expect(info).not.toHaveBeenCalled()
  })

  it('answers the global target from the host, not from a node called global', async () => {
    const info = vi.fn(async () => described)
    const global = vi.fn(async () => globalDescribed)
    const ctx = nodeContext(globalTarget, { info, global })

    const produced = await nodeInfo({}, ctx)

    expect(produced).toBe(globalDescribed)
    expect(global.mock.calls).toEqual([[[]]])
    expect(info).not.toHaveBeenCalled()
  })

  it('refuses a workspace target: node_info addresses the host or one node', async () => {
    const info = vi.fn(async () => described)
    const ctx = nodeContext(workspaceTarget, { info })

    await expect(nodeInfo({}, ctx)).rejects.toMatchObject({ code: 'node_required' })
    expect(info).not.toHaveBeenCalled()
  })
})
