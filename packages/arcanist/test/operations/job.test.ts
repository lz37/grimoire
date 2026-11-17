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

/** A job row the node may answer with; `description` is the P9 optional field. */
type DescribedJobInfo = JobInfo & { readonly description?: string }

function job(id: string, overrides: Partial<DescribedJobInfo> = {}): DescribedJobInfo {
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

/** One fixture job as the JSON value a source projection would carry. */
function jsonRow(row: DescribedJobInfo): Json {
  return {
    id: row.id,
    kind: row.kind,
    label: row.label,
    status: row.status,
    ...(row.detail === undefined ? {} : { detail: row.detail }),
    ...(row.description === undefined ? {} : { description: row.description }),
    started_at: row.started_at,
    ...(row.finished_at === undefined ? {} : { finished_at: row.finished_at }),
    bytes: row.bytes,
    lines: row.lines,
    ...(row.exit_code === undefined ? {} : { exit_code: row.exit_code }),
  }
}

function listed(jobs: readonly DescribedJobInfo[]): Produced {
  return {
    value: {
      jobs: jobs.map(jsonRow),
      total: jobs.length,
      truncated: false,
    },
    text: '(from the node)',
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

describe('job.list', () => {
  it('queries every permission-visible node when targets are omitted', async () => {
    const list = vi.fn<JobSource['list']>(async (scope) => listed([job(scope.node)]))
    const ctx = context({
      access: { permissions: { deny: [], allow: [{ kind: 'node', node: 'dev' }] } },
      node: nodes(['dev', 'prod']),
      job: { list, kill: vi.fn() },
    })

    const produced = await jobList({}, ctx)

    expect(list.mock.calls).toEqual([[{ node: 'dev' }]])
    expect(produced.text).toBe('node:dev dev (running) bash: run dev — 4 B, 1 lines')
    expect(produced.value).toMatchObject({
      jobs: [{ target: 'node:dev', node: 'dev', id: 'dev', status: 'running' }],
      total: 1,
      truncated: false,
      failures: [],
    })
  })

  it('includes a workspace-only node in the omitted enumeration', async () => {
    const list = vi.fn<JobSource['list']>(async (scope) => listed([job(scope.node)]))
    const ctx = context({
      access: { permissions: { deny: [], allow: [{ kind: 'workspace', workspace: 'proj' }] } },
      node: nodes([]),
      bindings,
      job: { list, kill: vi.fn() },
    })

    await jobList({}, ctx)

    expect(list.mock.calls).toEqual([[{ node: 'dev', workspace: 'proj', root: '/real/dev/proj' }]])
  })

  it('queries exactly the explicit targets and collapses aliases of one node', async () => {
    const list = vi.fn<JobSource['list']>(async (scope) => listed([job(`j-${scope.node}`)]))
    const ctx = context({ node: nodes([]), bindings, job: { list, kill: vi.fn() } })

    const produced = await jobList({ targets: ['ws:proj', 'node:dev'] }, ctx)

    // Both spellings address `dev`; the node spelling wins and is queried once.
    expect(list.mock.calls).toEqual([[{ node: 'dev' }]])
    expect(produced.text).toBe('node:dev j-dev (running) bash: run j-dev — 4 B, 1 lines')
  })

  it('keeps a workspace spelling when that is the target the caller named', async () => {
    const list = vi.fn<JobSource['list']>(async (scope) => listed([job(`j-${scope.node}`)]))
    const ctx = context({ node: nodes([]), bindings, job: { list, kill: vi.fn() } })

    const produced = await jobList({ targets: ['ws:proj'] }, ctx)

    expect(list.mock.calls).toEqual([[{ node: 'dev', workspace: 'proj', root: '/real/dev/proj' }]])
    expect(produced.text).toBe('ws:proj j-dev (running) bash: run j-dev — 4 B, 1 lines')
  })

  it('refuses an explicitly empty targets list', async () => {
    const list = vi.fn<JobSource['list']>(async () => listed([]))
    const ctx = context({ node: nodes(['dev']), job: { list, kill: vi.fn() } })

    await expect(jobList({ targets: [] }, ctx)).rejects.toMatchObject({
      code: 'bad_frame',
      data: { reason: 'invalid_params', field: 'targets' },
    })
    expect(list).not.toHaveBeenCalled()
  })

  it('authorizes an explicit target before asking any node', async () => {
    const list = vi.fn<JobSource['list']>(async () => listed([]))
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

  it('applies the selector to the merged rows, not to each target', async () => {
    const list = vi.fn<JobSource['list']>(async (scope) => listed([job(`j-${scope.node}`)]))
    const ctx = context({ node: nodes(['dev', 'prod']), job: { list, kill: vi.fn() } })

    const produced = await jobList({ selector: ['2-2'] }, ctx)

    expect(produced.text).toBe('node:prod j-prod (running) bash: run j-prod — 4 B, 1 lines')
    expect(produced.value).toMatchObject({
      jobs: [{ target: 'node:prod', id: 'j-prod' }],
      total: 2,
      truncated: false,
    })
  })

  it('keeps explicit targets in a page continuation', async () => {
    const list = vi.fn<JobSource['list']>(async () =>
      listed(Array.from({ length: 100 }, (_, index) => job(`j-${index}`))),
    )
    const ctx = context({ node: nodes([]), job: { list, kill: vi.fn() } })

    const produced = await jobList({ targets: ['node:dev'] }, ctx)

    expect(produced.text).toContain('next: job_ls { targets: ["node:dev"], selector:')
  })

  it('keeps a failed target visible instead of dropping it', async () => {
    const list = vi.fn<JobSource['list']>(async (scope) => {
      if (scope.node === 'prod') throw new CoreError('upstream_error', 'link down')
      return listed([job('j-dev')])
    })
    const ctx = context({ node: nodes(['dev', 'prod']), job: { list, kill: vi.fn() } })

    const produced = await jobList({}, ctx)

    expect(produced.text).toContain('node:dev j-dev (running)')
    expect(produced.text).toContain('node:prod (failed) — upstream_error: link down')
    expect(produced.value).toMatchObject({
      total: 1,
      failures: [{ target: 'node:prod', code: 'upstream_error', message: 'link down' }],
    })
  })

  it('renders the description the node reports for a job', async () => {
    const list = vi.fn<JobSource['list']>(async () =>
      listed([job('j1', { description: 'build the project' })]),
    )
    const ctx = context({ node: nodes(['dev']), job: { list, kill: vi.fn() } })

    const produced = await jobList({}, ctx)

    expect(produced.text).toContain('run j1 — build the project')
    expect(produced.value).toMatchObject({
      jobs: [{ id: 'j1', description: 'build the project' }],
    })
  })
})

describe('job.kill', () => {
  const killed: Produced = { value: { outcome: 'cancellation-requested' }, text: 'killed j1' }

  it('kills by node and id, leaving the workspace out of the input', async () => {
    const list = vi.fn<JobSource['list']>(async () => listed([]))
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
    const list = vi.fn<JobSource['list']>(async () => listed([]))
    const kill = vi.fn<JobSource['kill']>(async () => killed)
    const ctx: OperationContext = {
      ...makeContext({ job: { list, kill } }),
      target: nodeResolvedTarget,
    }

    await jobKill({ id: 'j2' }, ctx)

    expect(kill.mock.calls).toEqual([[{ node: 'dev', id: 'j2' }]])
  })

  it('refuses the global target: jobs live on a node', async () => {
    const list = vi.fn<JobSource['list']>(async () => listed([]))
    const kill = vi.fn<JobSource['kill']>(async () => killed)
    const ctx: OperationContext = {
      ...makeContext({ job: { list, kill } }),
      target: globalResolvedTarget,
    }

    await expect(jobKill({ id: 'j1' }, ctx)).rejects.toMatchObject({ code: 'node_required' })
    expect(kill).not.toHaveBeenCalled()
  })
})
