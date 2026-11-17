import { describe, expect, it, vi } from 'vitest'

import { jobKill, jobList } from '#arcanist/operations/job'

import { makeContext } from '../support/context.js'

import type { ResolvedTarget } from '#arcanist/domain/target'
import type { BindingPort } from '#arcanist/ports/types'
import type { JobSource } from '#arcanist/sources/types'
import type { OperationContext } from '#arcanist/tools/pipeline'
import type { Produced } from '#arcanist/tools/produced'

const listed: Produced = { value: { jobs: [], total: 0 }, text: '(no jobs)' }
const killed: Produced = { value: { outcome: 'cancellation-requested' }, text: 'killed j1' }

const bindings: BindingPort = {
  nodesFor: () => ['dev'],
  root: (node, workspace) => `/real/${node}/${workspace}`,
  list: async () => [],
  bind: async (node, path) => ({
    node,
    name: 'proj',
    path,
    status: 'stopped',
    lifecycle: 'open',
    holderCount: 1,
  }),
  unbind: async () => {
    throw new Error('unused')
  },
}

const nodeResolvedTarget: ResolvedTarget = { kind: 'node', node: 'dev' }
const workspaceResolvedTarget: ResolvedTarget = {
  kind: 'workspace',
  node: 'dev',
  workspace: 'proj',
}
const globalResolvedTarget: ResolvedTarget = { kind: 'global' }

describe('job.list', () => {
  it('lists the jobs of the node the target names', async () => {
    const list = vi.fn<JobSource['list']>(async () => listed)
    const kill = vi.fn<JobSource['kill']>(async () => killed)
    const ctx: OperationContext = {
      ...makeContext({ job: { list, kill } }),
      target: nodeResolvedTarget,
    }

    const produced = await jobList({ selector: ['2-4'] }, ctx)

    expect(produced).toBe(listed)
    expect(list.mock.calls).toEqual([[{ node: 'dev' }, ['2-4']]])
  })

  it('resolves a workspace target to its node and real root', async () => {
    const list = vi.fn<JobSource['list']>(async () => listed)
    const kill = vi.fn<JobSource['kill']>(async () => killed)
    const ctx: OperationContext = {
      ...makeContext({ job: { list, kill }, bindings }),
      target: workspaceResolvedTarget,
    }

    await jobList({}, ctx)

    expect(list.mock.calls).toEqual([
      [{ node: 'dev', workspace: 'proj', root: '/real/dev/proj' }, undefined],
    ])
  })

  it('refuses raw with the item selector error', async () => {
    const list = vi.fn<JobSource['list']>(async () => listed)
    const kill = vi.fn<JobSource['kill']>(async () => killed)
    const ctx: OperationContext = {
      ...makeContext({ job: { list, kill } }),
      target: nodeResolvedTarget,
    }

    await expect(jobList({ selector: ['raw'] }, ctx)).rejects.toMatchObject({
      code: 'bad_frame',
      data: { reason: 'selector_unsupported', action: 'job.list' },
    })
    expect(list).not.toHaveBeenCalled()
  })

  it('refuses the global target instead of listing a node called global', async () => {
    const list = vi.fn<JobSource['list']>(async () => listed)
    const kill = vi.fn<JobSource['kill']>(async () => killed)
    const ctx: OperationContext = {
      ...makeContext({ job: { list, kill } }),
      target: globalResolvedTarget,
    }

    await expect(jobList({}, ctx)).rejects.toMatchObject({ code: 'node_required' })
    expect(list).not.toHaveBeenCalled()
  })
})

describe('job.kill', () => {
  it('kills by node and id, leaving the workspace out of the input', async () => {
    const list = vi.fn<JobSource['list']>(async () => listed)
    const kill = vi.fn<JobSource['kill']>(async () => killed)
    const ctx: OperationContext = {
      ...makeContext({ job: { list, kill }, bindings }),
      target: workspaceResolvedTarget,
    }

    const produced = await jobKill({ id: 'j1' }, ctx)

    expect(produced).toBe(killed)
    const input = kill.mock.calls[0]?.[0]
    expect(input).toEqual({ node: 'dev', id: 'j1' })
    expect(Object.keys(input ?? {})).toEqual(['node', 'id'])
  })

  it('kills on a node target with the same input shape', async () => {
    const list = vi.fn<JobSource['list']>(async () => listed)
    const kill = vi.fn<JobSource['kill']>(async () => killed)
    const ctx: OperationContext = {
      ...makeContext({ job: { list, kill } }),
      target: nodeResolvedTarget,
    }

    await jobKill({ id: 'j2' }, ctx)

    expect(kill.mock.calls).toEqual([[{ node: 'dev', id: 'j2' }]])
  })

  it('refuses the global target: jobs live on a node', async () => {
    const list = vi.fn<JobSource['list']>(async () => listed)
    const kill = vi.fn<JobSource['kill']>(async () => killed)
    const ctx: OperationContext = {
      ...makeContext({ job: { list, kill } }),
      target: globalResolvedTarget,
    }

    await expect(jobKill({ id: 'j1' }, ctx)).rejects.toMatchObject({ code: 'node_required' })
    expect(kill).not.toHaveBeenCalled()
  })
})
