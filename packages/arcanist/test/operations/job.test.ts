import { describe, expect, it, vi } from 'vitest'

import { CoreError } from '#arcanist/domain/errors'
import { jobKill, jobList } from '#arcanist/operations/job'

import { makeContext } from '../support/context.js'

import type { JobInfo, ReadPage } from 'sigil'

import type { Json } from '#arcanist/domain/errors'
import type { ResolvedTarget } from '#arcanist/domain/target'
import type { BindingPort } from '#arcanist/ports/types'
import type { JobSource, JobViewResult, NodeSource } from '#arcanist/sources/types'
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

/**
 * One node's native view answer: the selected jobs and the page it laid out.
 *
 * `total` is the node's retained job count, which a page can leave larger than
 * the rows it selected.
 */
function view(
  jobs: readonly JobInfo[],
  text: string,
  page: Partial<ReadPage> = {},
  total = jobs.length,
): JobViewResult {
  const lines = text === '' ? 1 : text.split('\n').length
  return {
    jobs,
    total,
    page: {
      text,
      first_line: 1,
      last_line: lines,
      total_lines: lines,
      truncated: false,
      ...page,
    },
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
  const page = value['page']
  if (typeof page !== 'object' || page === null || Array.isArray(page)) {
    throw new Error('the value carried no page record')
  }
  const selector = page['next_selector']
  if (!Array.isArray(selector) || !selector.every((token) => typeof token === 'string')) {
    throw new Error('the page did not continue with string tokens')
  }
  return selector
}

describe('job.list', () => {
  it('asks the one permission-visible node for its own view, never for facts', async () => {
    const list = vi.fn<JobSource['list']>(async (scope) => [job(scope.node)])
    const seen = vi.fn<JobSource['view']>(async (input) =>
      view(
        [job('dev')],
        `| Target | Job | Status |\n| --- | --- | --- |\n| ${input.target} | dev | running |`,
      ),
    )
    const ctx = context({
      access: { permissions: { deny: [], allow: [{ kind: 'node', node: 'dev' }] } },
      node: nodes(['dev', 'prod']),
      job: { list, view: seen, get: vi.fn(), kill: vi.fn() },
    })

    const produced = await jobList({}, ctx)

    // One node is a native view: the node lays out and pages the document, and
    // the host never asks for the complete fact set.
    expect(seen.mock.calls).toEqual([[{ node: 'dev', target: 'node:dev', selector: [] }]])
    expect(list).not.toHaveBeenCalled()
    expect(produced.text).toContain('| node:dev | dev | running |')
    expect(produced.value).toMatchObject({
      jobs: [{ target: 'node:dev', node: 'dev', id: 'dev', status: 'running' }],
      total: 1,
      page: { truncated: false },
      failures: [],
    })
  })

  it('renders a node view with no jobs as one line', async () => {
    const seen = vi.fn<JobSource['view']>(async () => view([], 'No jobs.'))
    const ctx = context({
      node: nodes(['dev']),
      job: { list: vi.fn(), view: seen, get: vi.fn(), kill: vi.fn() },
    })

    const produced = await jobList({}, ctx)

    expect(seen).toHaveBeenCalledTimes(1)
    expect(produced.text).toBe('No jobs.')
    expect(produced.value).toEqual({
      jobs: [],
      total: 0,
      page: {
        text: 'No jobs.',
        first_line: 1,
        last_line: 1,
        total_lines: 1,
        truncated: false,
      },
      failures: [],
    })
  })

  it('forwards the node page fields instead of recomputing them', async () => {
    const seen = vi.fn<JobSource['view']>(async () =>
      view([job('j1')], 'No jobs.', {
        first_line: 7,
        last_line: 9,
        total_lines: 42,
        truncated: true,
        next_selector: ['folded:10-'],
      }),
    )
    const ctx = context({
      node: nodes(['dev']),
      job: { list: vi.fn(), view: seen, get: vi.fn(), kill: vi.fn() },
    })

    const produced = await jobList({ selector: ['folded:7-9'] }, ctx)

    expect(seen.mock.calls).toEqual([
      [{ node: 'dev', target: 'node:dev', selector: ['folded:7-9'] }],
    ])
    expect(produced.text).toContain('No jobs.')
    expect(produced.value).toEqual({
      jobs: [
        {
          target: 'node:dev',
          node: 'dev',
          id: 'j1',
          kind: 'bash',
          label: 'run j1',
          status: 'running',
          started_at: 1,
          bytes: 4,
          lines: 1,
        },
      ],
      total: 1,
      page: {
        text: 'No jobs.',
        first_line: 7,
        last_line: 9,
        total_lines: 42,
        truncated: true,
        next_selector: ['folded:10-'],
      },
      failures: [],
    })
  })

  it('queries exactly the explicit target and names it in the row', async () => {
    const seen = vi.fn<JobSource['view']>(async (input) =>
      view([job('j-linux_box')], `| ${input.target} | j-linux_box | running |`),
    )
    const ctx = context({
      node: nodes([]),
      job: { list: vi.fn(), view: seen, get: vi.fn(), kill: vi.fn() },
    })

    const produced = await jobList({ targets: ['node:linux_box'] }, ctx)

    expect(seen.mock.calls).toEqual([
      [{ node: 'linux_box', target: 'node:linux_box', selector: [] }],
    ])
    expect(produced.text).toContain('| node:linux_box | j-linux_box |')
    expect(produced.value).toMatchObject({
      jobs: [{ target: 'node:linux_box', node: 'linux_box', id: 'j-linux_box' }],
      total: 1,
    })
  })

  it('queries exactly the explicit targets and collapses aliases of one node', async () => {
    const seen = vi.fn<JobSource['view']>(async (input) => view([job('j-dev')], input.target))
    const ctx = context({
      node: nodes([]),
      bindings,
      job: { list: vi.fn(), view: seen, get: vi.fn(), kill: vi.fn() },
    })

    const produced = await jobList({ targets: ['ws:proj', 'node:dev'] }, ctx)

    // Both spellings address `dev`; the node spelling wins and is asked once.
    expect(seen.mock.calls).toEqual([[{ node: 'dev', target: 'node:dev', selector: [] }]])
    expect(produced.value).toMatchObject({ jobs: [{ target: 'node:dev', id: 'j-dev' }] })
  })

  it('keeps a workspace spelling when that is the target the caller named', async () => {
    const seen = vi.fn<JobSource['view']>(async (input) =>
      view([job('j-dev')], `| ${input.target} | j-dev | running |`),
    )
    const ctx = context({
      node: nodes([]),
      bindings,
      job: { list: vi.fn(), view: seen, get: vi.fn(), kill: vi.fn() },
    })

    const produced = await jobList({ targets: ['ws:proj'] }, ctx)

    expect(seen.mock.calls).toEqual([[{ node: 'dev', target: 'ws:proj', selector: [] }]])
    expect(produced.text).toContain('ws:proj')
    expect(produced.value).toMatchObject({ jobs: [{ target: 'ws:proj', id: 'j-dev' }] })
  })

  it('refuses an explicitly empty targets list', async () => {
    const list = vi.fn<JobSource['list']>(async () => [])
    const seen = vi.fn<JobSource['view']>(async () => view([], 'No jobs.'))
    const ctx = context({
      node: nodes(['dev']),
      job: { list, view: seen, get: vi.fn(), kill: vi.fn() },
    })

    await expect(jobList({ targets: [] }, ctx)).rejects.toMatchObject({
      code: 'bad_frame',
      data: { reason: 'invalid_params', field: 'targets' },
    })
    expect(list).not.toHaveBeenCalled()
    expect(seen).not.toHaveBeenCalled()
  })

  it('authorizes an explicit target before asking any node', async () => {
    const list = vi.fn<JobSource['list']>(async () => [])
    const seen = vi.fn<JobSource['view']>(async () => view([], 'No jobs.'))
    const ctx = context({
      access: { permissions: { deny: [], allow: [{ kind: 'node', node: 'dev' }] } },
      node: nodes([]),
      job: { list, view: seen, get: vi.fn(), kill: vi.fn() },
    })

    await expect(jobList({ targets: ['node:prod'] }, ctx)).rejects.toMatchObject({
      code: 'target_denied',
    })
    expect(list).not.toHaveBeenCalled()
    expect(seen).not.toHaveBeenCalled()
  })

  it('reports the jobs the node selected for the page it was asked for', async () => {
    // The node owns the ordering, so the value follows the rows it returns for
    // the selector, not any host-side re-sorting of the facts.
    const seen = vi.fn<JobSource['view']>(async (input) =>
      view(
        input.selector[0] === '3-3' ? [job('a')] : [job('b')],
        input.selector[0] === '3-3' ? 'a' : 'b',
        { total_lines: 4 },
        4,
      ),
    )
    const ctx = context({
      node: nodes(['dev']),
      job: { list: vi.fn(), view: seen, get: vi.fn(), kill: vi.fn() },
    })

    const first = await jobList({ selector: ['3-3'] }, ctx)
    const second = await jobList({ selector: ['4-4'] }, ctx)

    expect(first.value).toMatchObject({ jobs: [{ id: 'a' }], total: 4 })
    expect(second.value).toMatchObject({ jobs: [{ id: 'b' }], total: 4 })
  })

  it('renders zero visible targets as the empty document without asking a node', async () => {
    const list = vi.fn<JobSource['list']>(async () => [])
    const seen = vi.fn<JobSource['view']>(async () => view([], 'No jobs.'))
    const ctx = context({ node: nodes([]), job: { list, view: seen, get: vi.fn(), kill: vi.fn() } })

    const produced = await jobList({}, ctx)

    expect(list).not.toHaveBeenCalled()
    expect(seen).not.toHaveBeenCalled()
    // The empty document is one numbered line of the shared job layout.
    expect(produced.text).toBe('1:No jobs.')
    expect(produced.value).toEqual({
      jobs: [],
      total: 0,
      page: {
        text: '1:No jobs.',
        first_line: 1,
        last_line: 1,
        total_lines: 1,
        truncated: false,
      },
      failures: [],
    })
  })

  it('merges several targets from facts and never asks for a view', async () => {
    const list = vi.fn<JobSource['list']>(async (scope) =>
      scope.node === 'zeta' ? [job('a')] : [job('z')],
    )
    const seen = vi.fn<JobSource['view']>(async () => view([], 'unused'))
    const ctx = context({ node: nodes([]), job: { list, view: seen, get: vi.fn(), kill: vi.fn() } })

    const produced = await jobList({ targets: ['node:zeta', 'node:alpha'] }, ctx)

    // No node can see another node's jobs, so each answers complete facts once
    // and the host merges them; a native view would leave the other node out.
    expect(list.mock.calls).toEqual([[{ node: 'alpha' }], [{ node: 'zeta' }]])
    expect(seen).not.toHaveBeenCalled()
    expect(produced.value).toMatchObject({
      jobs: [
        { target: 'node:alpha', id: 'z' },
        { target: 'node:zeta', id: 'a' },
      ],
      total: 2,
    })
  })

  it('copies the continuation a single node view returned', async () => {
    const seen = vi.fn<JobSource['view']>(async (input) =>
      input.selector.length === 0
        ? view([job('j0')], 'first page', {
            truncated: true,
            total_lines: 4,
            next_selector: ['folded:4-'],
          })
        : view([job('j3')], 'second page', { first_line: 4, total_lines: 4 }),
    )
    const ctx = context({
      node: nodes([]),
      job: { list: vi.fn(), view: seen, get: vi.fn(), kill: vi.fn() },
    })

    const first = await jobList({ targets: ['node:dev'] }, ctx)

    expect(first.value).toMatchObject({ total: 1, page: { truncated: true } })
    const next = continuation(first.value)
    expect(next).toEqual(['folded:4-'])
    expect(first.text).toContain(
      `next: job_ls { targets: ["node:dev"], selector: ${JSON.stringify(next)} }`,
    )

    const second = await jobList({ targets: ['node:dev'], selector: [...next] }, ctx)

    expect(seen.mock.calls[1]).toEqual([
      { node: 'dev', target: 'node:dev', selector: ['folded:4-'] },
    ])
    expect(second.text).toContain('second page')
    expect(second.value).toMatchObject({ jobs: [{ id: 'j3' }], page: { first_line: 4 } })
  })

  it('keeps a single failed target inside the same pageable document', async () => {
    const seen = vi.fn<JobSource['view']>(async () => {
      throw new CoreError('upstream_error', 'link down')
    })
    const ctx = context({
      node: nodes(['dev']),
      job: { list: vi.fn(), view: seen, get: vi.fn(), kill: vi.fn() },
    })

    const produced = await jobList({}, ctx)

    expect(produced.text).toContain('node:dev')
    expect(produced.text).toContain('link down')
    expect(produced.value).toMatchObject({
      jobs: [],
      total: 0,
      failures: [{ target: 'node:dev', code: 'upstream_error', message: 'link down' }],
    })
  })

  it('keeps one failed target inside the merged document of several', async () => {
    const list = vi.fn<JobSource['list']>(async (scope) => {
      if (scope.node === 'prod') throw new CoreError('upstream_error', 'link down')
      return [job('j-dev')]
    })
    const seen = vi.fn<JobSource['view']>(async () => view([], 'unused'))
    const ctx = context({
      node: nodes(['dev', 'prod']),
      job: { list, view: seen, get: vi.fn(), kill: vi.fn() },
    })

    const produced = await jobList({}, ctx)

    expect(seen).not.toHaveBeenCalled()
    expect(produced.text).toContain('node:prod')
    expect(produced.text).toContain('link down')
    expect(produced.value).toMatchObject({
      jobs: [{ target: 'node:dev', id: 'j-dev' }],
      total: 1,
      failures: [{ target: 'node:prod', code: 'upstream_error', message: 'link down' }],
    })
  })

  it('continues a long description on the next page of a merged document', async () => {
    const description = `start-${'x'.repeat(600)}-tail`
    const list = vi.fn<JobSource['list']>(async (scope) =>
      scope.node === 'dev' ? [job('j1', { description })] : [],
    )
    const ctx = context({
      node: nodes([]),
      job: { list, view: vi.fn(), get: vi.fn(), kill: vi.fn() },
    })

    const first = await jobList(
      { targets: ['node:dev', 'node:prod'], selector: ['folded:1-3'] },
      ctx,
    )
    expect(first.value).toMatchObject({ total: 1, page: { truncated: true } })
    expect(first.text).not.toContain('-tail')

    const second = await jobList(
      { targets: ['node:dev', 'node:prod'], selector: [...continuation(first.value)] },
      ctx,
    )
    expect(second.text).toContain('-tail')
    expect(second.value).toMatchObject({ jobs: [{ id: 'j1' }], total: 1 })
  })

  it('carries the description the node reports into the value', async () => {
    const seen = vi.fn<JobSource['view']>(async () =>
      view([job('j1', { description: 'build it' })], '| j1 | build it |'),
    )
    const ctx = context({
      node: nodes(['dev']),
      job: { list: vi.fn(), view: seen, get: vi.fn(), kill: vi.fn() },
    })

    const produced = await jobList({}, ctx)

    expect(produced.text).toContain('build it')
    expect(produced.value).toMatchObject({ jobs: [{ id: 'j1', description: 'build it' }] })
  })
})

describe('job.kill', () => {
  const killed: Produced = {
    value: { outcome: 'cancellation-requested' },
    text: 'cancellation requested for j1',
  }

  it('kills by node and id, leaving the workspace out of the input', async () => {
    const kill = vi.fn<JobSource['kill']>(async () => killed)
    const ctx: OperationContext = {
      ...makeContext({ job: { list: vi.fn(), view: vi.fn(), get: vi.fn(), kill }, bindings }),
      target: workspaceResolvedTarget,
    }

    const produced = await jobKill({ id: 'j1' }, ctx)

    expect(produced).toBe(killed)
    const input = kill.mock.calls[0]?.[0]
    expect(input).toEqual({ node: 'dev', id: 'j1' })
    expect(Object.keys(input ?? {})).toEqual(['node', 'id'])
  })

  it('kills on a node target with the same input shape', async () => {
    const kill = vi.fn<JobSource['kill']>(async () => killed)
    const ctx: OperationContext = {
      ...makeContext({ job: { list: vi.fn(), view: vi.fn(), get: vi.fn(), kill } }),
      target: nodeResolvedTarget,
    }

    await jobKill({ id: 'j2' }, ctx)

    expect(kill.mock.calls).toEqual([[{ node: 'dev', id: 'j2' }]])
  })

  it('forwards an already finished outcome unchanged', async () => {
    const finished: Produced = {
      value: { outcome: 'already-finished', job: { id: 'j3' } },
      text: 'j3 had already finished; nothing was signalled',
    }
    const kill = vi.fn<JobSource['kill']>(async () => finished)
    const ctx: OperationContext = {
      ...makeContext({ job: { list: vi.fn(), view: vi.fn(), get: vi.fn(), kill } }),
      target: nodeResolvedTarget,
    }

    await expect(jobKill({ id: 'j3' }, ctx)).resolves.toBe(finished)
    expect(kill.mock.calls).toEqual([[{ node: 'dev', id: 'j3' }]])
  })

  it('refuses the global target: jobs live on a node', async () => {
    const kill = vi.fn<JobSource['kill']>(async () => killed)
    const ctx: OperationContext = {
      ...makeContext({ job: { list: vi.fn(), view: vi.fn(), get: vi.fn(), kill } }),
      target: globalResolvedTarget,
    }

    await expect(jobKill({ id: 'j1' }, ctx)).rejects.toMatchObject({ code: 'node_required' })
    expect(kill).not.toHaveBeenCalled()
  })
})
