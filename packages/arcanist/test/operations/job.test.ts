import { describe, expect, it, vi } from 'vitest'

import { CoreError } from '#arcanist/domain/errors'
import { jobKill, jobList } from '#arcanist/operations/job'

import { makeContext } from '../support/context.js'

import type { JobInfo } from 'sigil'

import type { Json } from '#arcanist/domain/errors'
import type { ResolvedTarget } from '#arcanist/domain/target'
import type { BindingPort } from '#arcanist/ports/types'
import type { JobSource, NodeSource } from '#arcanist/sources/types'
import type { OperationContext } from '#arcanist/tools/pipeline'
import type { Produced } from '#arcanist/tools/produced'
import type { ToolContext } from '#arcanist/tools/spec'

/** One job the node may answer with; `description` is the optional summary. */
function job(id: string, overrides: Partial<JobInfo> = {}): JobInfo {
  return {
    id,
    kind: 'bash',
    label: `run ${id}`,
    status: 'running',
    started_at: 1,
    bytes: 4,
    lines: 1,
    ...overrides,
  }
}

const unreachable = async (): Promise<Produced> => {
  throw new Error('unused')
}

/** A node registry that reports exactly the names a test makes visible. */
function nodes(names: readonly string[]): NodeSource {
  return {
    list: unreachable,
    names: async (filter) => (filter === undefined ? names : names.filter(filter)),
    info: unreachable,
    global: unreachable,
  }
}

const bindings: BindingPort = {
  nodesFor: (workspace) => (workspace === 'proj' ? ['dev'] : []),
  locate: (workspace) =>
    workspace === 'proj'
      ? { kind: 'unique', node: 'dev', path: '/real/dev/proj' }
      : { kind: 'unknown' },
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

/** One operation context whose target is irrelevant unless a test sets it. */
function context(overrides: Partial<ToolContext>): OperationContext {
  return { ...makeContext(overrides), target: undefined }
}

/** The selector a continued page names; fails when the page did not continue. */
function continuation(value: Json): readonly string[] {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('the page carried no value record')
  }
  const selector = value['next_selector']
  if (!Array.isArray(selector) || !selector.every((token) => typeof token === 'string')) {
    throw new Error('the page did not continue with string tokens')
  }
  return selector
}

describe('job.list', () => {
  it('queries every permission-visible node and renders the job it reports', async () => {
    const list = vi.fn<JobSource['list']>(async (scope) => [job(scope.node)])
    const ctx = context({
      access: { permissions: { deny: [], allow: [{ kind: 'node', node: 'dev' }] } },
      node: nodes(['dev', 'prod']),
      job: { list, kill: vi.fn() },
    })

    const produced = await jobList({}, ctx)

    expect(list.mock.calls).toEqual([[{ node: 'dev' }]])
    expect(produced.text).toContain('node:dev')
    expect(produced.value).toMatchObject({
      jobs: [{ target: 'node:dev', node: 'dev', id: 'dev', status: 'running' }],
      total: 1,
      truncated: false,
      failures: [],
    })
  })

  it('renders an empty listing as one line', async () => {
    const list = vi.fn<JobSource['list']>(async () => [])
    const ctx = context({ node: nodes(['dev']), job: { list, kill: vi.fn() } })

    const produced = await jobList({}, ctx)

    expect(produced.text).toContain('No jobs.')
    expect(produced.value).toEqual({
      jobs: [],
      total: 0,
      first_line: 1,
      last_line: 1,
      total_lines: 1,
      truncated: false,
      failures: [],
    })
  })

  it('queries exactly the explicit target and names it in the row', async () => {
    const list = vi.fn<JobSource['list']>(async (scope) => [job(`j-${scope.node}`)])
    const ctx = context({ node: nodes([]), job: { list, kill: vi.fn() } })

    const produced = await jobList({ targets: ['node:linux_box'] }, ctx)

    expect(list.mock.calls).toEqual([[{ node: 'linux_box' }]])
    expect(produced.text).toContain('| node:linux_box | j-linux_box |')
    expect(produced.value).toMatchObject({
      jobs: [{ target: 'node:linux_box', node: 'linux_box', id: 'j-linux_box' }],
      total: 1,
    })
  })

  it('queries exactly the explicit targets and collapses aliases of one node', async () => {
    const list = vi.fn<JobSource['list']>(async (scope) => [job(`j-${scope.node}`)])
    const ctx = context({ node: nodes([]), bindings, job: { list, kill: vi.fn() } })

    const produced = await jobList({ targets: ['ws:proj', 'node:dev'] }, ctx)

    // Both spellings address `dev`; the node spelling wins and is queried once.
    expect(list.mock.calls).toEqual([[{ node: 'dev' }]])
    expect(produced.value).toMatchObject({ jobs: [{ target: 'node:dev', id: 'j-dev' }] })
  })

  it('keeps a workspace spelling when that is the target the caller named', async () => {
    const list = vi.fn<JobSource['list']>(async (scope) => [job(`j-${scope.node}`)])
    const ctx = context({ node: nodes([]), bindings, job: { list, kill: vi.fn() } })

    const produced = await jobList({ targets: ['ws:proj'] }, ctx)

    expect(list.mock.calls).toEqual([[{ node: 'dev', workspace: 'proj', root: '/real/dev/proj' }]])
    expect(produced.text).toContain('ws:proj')
    expect(produced.value).toMatchObject({ jobs: [{ target: 'ws:proj', id: 'j-dev' }] })
  })

  it('refuses an explicitly empty targets list', async () => {
    const list = vi.fn<JobSource['list']>(async () => [])
    const ctx = context({ node: nodes(['dev']), job: { list, kill: vi.fn() } })

    await expect(jobList({ targets: [] }, ctx)).rejects.toMatchObject({
      code: 'bad_frame',
      data: { reason: 'invalid_params', field: 'targets' },
    })
    expect(list).not.toHaveBeenCalled()
  })

  it('authorizes an explicit target before asking any node', async () => {
    const list = vi.fn<JobSource['list']>(async () => [])
    const ctx = context({
      access: { permissions: { deny: [], allow: [{ kind: 'node', node: 'dev' }] } },
      node: nodes([]),
      job: { list, kill: vi.fn() },
    })

    await expect(jobList({ targets: ['node:prod'] }, ctx)).rejects.toMatchObject({
      code: 'target_denied',
    })
    expect(list).not.toHaveBeenCalled()
  })

  it('selects the document row and maps it back to the job that produced it', async () => {
    // The node reports b before a and the document is sorted, so line 3 is a
    // and line 4 is b: the value follows the document, not the input array.
    const list = vi.fn<JobSource['list']>(async () => [job('b'), job('a')])
    const ctx = context({ node: nodes(['dev']), job: { list, kill: vi.fn() } })

    const first = await jobList({ selector: ['3-3'] }, ctx)
    const second = await jobList({ selector: ['4-4'] }, ctx)

    expect(first.value).toMatchObject({ jobs: [{ id: 'a' }], total: 2 })
    expect(second.value).toMatchObject({ jobs: [{ id: 'b' }], total: 2 })
  })

  it('orders rows by target and job id across targets', async () => {
    const list = vi.fn<JobSource['list']>(async (scope) =>
      scope.node === 'zeta' ? [job('a')] : [job('z')],
    )
    const ctx = context({ node: nodes([]), job: { list, kill: vi.fn() } })

    const produced = await jobList({ targets: ['node:zeta', 'node:alpha'] }, ctx)

    expect(produced.value).toMatchObject({
      jobs: [
        { target: 'node:alpha', id: 'z' },
        { target: 'node:zeta', id: 'a' },
      ],
      total: 2,
    })
  })

  it('keeps explicit targets in a page continuation', async () => {
    const list = vi.fn<JobSource['list']>(async () =>
      Array.from({ length: 3 }, (_, index) => job(`j-${index}`)),
    )
    const ctx = context({ node: nodes([]), job: { list, kill: vi.fn() } })

    const produced = await jobList({ targets: ['node:dev'], selector: ['3-3'] }, ctx)

    expect(produced.value).toMatchObject({ total: 3, truncated: true })
    expect(continuation(produced.value)).not.toEqual([])
    expect(produced.text).toContain('next: job_ls { targets: ["node:dev"], selector:')
  })

  it('renders a failed target inside the same pageable document', async () => {
    const list = vi.fn<JobSource['list']>(async (scope) => {
      if (scope.node === 'prod') throw new CoreError('upstream_error', 'link down')
      return [job('j-dev')]
    })
    const ctx = context({ node: nodes(['dev', 'prod']), job: { list, kill: vi.fn() } })

    const jobsOnly = await jobList({ selector: ['3-3'] }, ctx)
    const everything = await jobList({ selector: ['3-'] }, ctx)

    // The failure follows the job table in one document, so a window over the
    // job rows alone does not reach it.
    expect(jobsOnly.text).not.toContain('link down')
    expect(everything.text).toContain('node:prod')
    expect(everything.text).toContain('link down')
    expect(everything.value).toMatchObject({
      jobs: [{ target: 'node:dev', id: 'j-dev' }],
      total: 1,
      failures: [{ target: 'node:prod', code: 'upstream_error', message: 'link down' }],
    })
  })

  it('continues a long description on the next page', async () => {
    const description = `start-${'x'.repeat(600)}-tail`
    const list = vi.fn<JobSource['list']>(async () => [job('j1', { description })])
    const ctx = context({ node: nodes(['dev']), job: { list, kill: vi.fn() } })

    const first = await jobList({ selector: ['folded:1-3'] }, ctx)
    expect(first.value).toMatchObject({ total: 1, truncated: true })
    expect(first.text).not.toContain('-tail')

    const second = await jobList({ selector: [...continuation(first.value)] }, ctx)
    expect(second.text).toContain('-tail')
    expect(second.value).toMatchObject({ jobs: [{ id: 'j1' }], total: 1 })
  })

  it('carries the description the node reports into the value and the document', async () => {
    const list = vi.fn<JobSource['list']>(async () => [job('j1', { description: 'build it' })])
    const ctx = context({ node: nodes(['dev']), job: { list, kill: vi.fn() } })

    const produced = await jobList({}, ctx)

    expect(produced.text).toContain('build it')
    expect(produced.value).toMatchObject({ jobs: [{ id: 'j1', description: 'build it' }] })
  })
})

describe('job.kill', () => {
  const killed: Produced = { value: { outcome: 'cancellation-requested' }, text: 'killed j1' }

  it('kills by node and id, leaving the workspace out of the input', async () => {
    const list = vi.fn<JobSource['list']>(async () => [])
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
    const list = vi.fn<JobSource['list']>(async () => [])
    const kill = vi.fn<JobSource['kill']>(async () => killed)
    const ctx: OperationContext = {
      ...makeContext({ job: { list, kill } }),
      target: nodeResolvedTarget,
    }

    await jobKill({ id: 'j2' }, ctx)

    expect(kill.mock.calls).toEqual([[{ node: 'dev', id: 'j2' }]])
  })

  it('refuses the global target: jobs live on a node', async () => {
    const list = vi.fn<JobSource['list']>(async () => [])
    const kill = vi.fn<JobSource['kill']>(async () => killed)
    const ctx: OperationContext = {
      ...makeContext({ job: { list, kill } }),
      target: globalResolvedTarget,
    }

    await expect(jobKill({ id: 'j1' }, ctx)).rejects.toMatchObject({ code: 'node_required' })
    expect(kill).not.toHaveBeenCalled()
  })
})
