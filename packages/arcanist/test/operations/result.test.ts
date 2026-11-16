import { describe, expect, it, vi } from 'vitest'

import { resultList, resultRead } from '#arcanist/operations/result'

import { makeContext } from '../support/context.js'

import type { ResolvedTarget } from '#arcanist/domain/target'
import type { BindingPort } from '#arcanist/ports/types'
import type { OperationContext } from '#arcanist/tools/pipeline'
import type { Produced } from '#arcanist/tools/produced'

const listed: Produced = { value: { results: [], total: 0 }, text: '(no results)' }
const page: Produced = { value: { id: 'r1', text: 'line' }, text: 'line' }

const bindings: BindingPort = {
  nodesFor: () => ['dev'],
  root: (node, workspace) => `/real/${node}/${workspace}`,
  list: async () => [],
  bind: async (node, path) => ({ node, name: 'proj', path, status: 'stopped' }),
  unbind: async () => {},
}

const nodeResolvedTarget: ResolvedTarget = { kind: 'node', node: 'dev' }
const workspaceResolvedTarget: ResolvedTarget = {
  kind: 'workspace',
  node: 'dev',
  workspace: 'proj',
}
const globalResolvedTarget: ResolvedTarget = { kind: 'global' }

describe('result.list', () => {
  it('lists on the node the target names and forwards the item selector', async () => {
    const list = vi.fn(async () => listed)
    const read = vi.fn(async () => page)
    const ctx: OperationContext = {
      ...makeContext({ results: { list, read } }),
      target: nodeResolvedTarget,
    }

    const produced = await resultList({ selector: ['1-5'] }, ctx)

    expect(produced).toBe(listed)
    expect(list.mock.calls).toEqual([[{ node: 'dev' }, ['1-5']]])
  })

  it('resolves a workspace target to its node and real root', async () => {
    const list = vi.fn(async () => listed)
    const read = vi.fn(async () => page)
    const ctx: OperationContext = {
      ...makeContext({ results: { list, read }, bindings }),
      target: workspaceResolvedTarget,
    }

    await resultList({}, ctx)

    expect(list.mock.calls).toEqual([
      [{ node: 'dev', workspace: 'proj', root: '/real/dev/proj' }, undefined],
    ])
  })

  it('refuses the global target: the global result store is not part of this surface', async () => {
    const list = vi.fn(async () => listed)
    const read = vi.fn(async () => page)
    const ctx: OperationContext = {
      ...makeContext({ results: { list, read } }),
      target: globalResolvedTarget,
    }

    await expect(resultList({}, ctx)).rejects.toMatchObject({ code: 'node_required' })
    expect(list).not.toHaveBeenCalled()
  })

  it('refuses raw on the item listing before asking the node', async () => {
    const list = vi.fn(async () => listed)
    const read = vi.fn(async () => page)
    const ctx: OperationContext = {
      ...makeContext({ results: { list, read } }),
      target: nodeResolvedTarget,
    }

    await expect(resultList({ selector: ['raw'] }, ctx)).rejects.toMatchObject({
      code: 'bad_frame',
      data: { reason: 'selector_unsupported', action: 'result.list' },
    })
    expect(list).not.toHaveBeenCalled()
  })
})

describe('result.read', () => {
  it('reads one id and passes the logical selector through untouched', async () => {
    const list = vi.fn(async () => listed)
    const read = vi.fn(async () => page)
    const ctx: OperationContext = {
      ...makeContext({ results: { list, read } }),
      target: nodeResolvedTarget,
    }

    const produced = await resultRead({ id: 'r1', selector: ['raw'] }, ctx)

    expect(produced).toBe(page)
    expect(read.mock.calls).toEqual([[{ node: 'dev' }, 'r1', { selector: ['raw'] }]])
  })

  it('reads from the workspace root the target resolves to, without a selector', async () => {
    const list = vi.fn(async () => listed)
    const read = vi.fn(async () => page)
    const ctx: OperationContext = {
      ...makeContext({ results: { list, read }, bindings }),
      target: workspaceResolvedTarget,
    }

    await resultRead({ id: 'r2' }, ctx)

    expect(read.mock.calls).toEqual([
      [{ node: 'dev', workspace: 'proj', root: '/real/dev/proj' }, 'r2', { selector: undefined }],
    ])
  })

  it('refuses the global target', async () => {
    const list = vi.fn(async () => listed)
    const read = vi.fn(async () => page)
    const ctx: OperationContext = {
      ...makeContext({ results: { list, read } }),
      target: globalResolvedTarget,
    }

    await expect(resultRead({ id: 'r1' }, ctx)).rejects.toMatchObject({ code: 'node_required' })
    expect(read).not.toHaveBeenCalled()
  })
})
