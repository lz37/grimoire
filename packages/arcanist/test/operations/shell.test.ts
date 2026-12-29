import { describe, expect, it, vi } from 'vitest'

import { CONTRACTS } from '#arcanist/contracts/catalog'
import { shellRun } from '#arcanist/operations/shell'
import { validateArguments } from '#arcanist/tools/pipeline'

import { makeContext } from '../support/context.js'

import type { ResolvedTarget } from '#arcanist/domain/target'
import type { BindingPort } from '#arcanist/ports/types'
import type { ShellSource } from '#arcanist/sources/types'
import type { OperationContext } from '#arcanist/tools/pipeline'
import type { Produced } from '#arcanist/tools/produced'

const ran: Produced = { value: { id: 'r1' }, text: '[exit 0]\nok' }

const bindings: BindingPort = {
  nodesFor: () => ['dev'],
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

describe('shell.run', () => {
  it('runs on a node with the caller timeout and no background flag', async () => {
    const run = vi.fn<ShellSource['run']>(async () => ran)
    const ctx: OperationContext = {
      ...makeContext({ shell: { run } }),
      target: nodeResolvedTarget,
    }

    const produced = await shellRun(
      { workdir: '/srv/app', command: 'ls -l', timeout_ms: 2500 },
      ctx,
    )

    expect(produced).toBe(ran)
    expect(run.mock.calls).toEqual([
      [
        { node: 'dev' },
        {
          workdir: '/srv/app',
          command: 'ls -l',
          shell: undefined,
          runInBackground: false,
          timeoutMs: 2500,
        },
      ],
    ])
  })

  it('runs inside a workspace root with the shell and background flag forwarded', async () => {
    const run = vi.fn<ShellSource['run']>(async () => ran)
    const ctx: OperationContext = {
      ...makeContext({ shell: { run }, bindings }),
      target: workspaceResolvedTarget,
    }

    await shellRun(
      {
        workdir: 'src',
        command: 'npm test',
        shell: 'bash',
        run_in_background: true,
        timeout_ms: 1,
      },
      ctx,
    )

    expect(run.mock.calls).toEqual([
      [
        { node: 'dev', workspace: 'proj', root: '/real/dev/proj' },
        {
          workdir: 'src',
          command: 'npm test',
          shell: 'bash',
          runInBackground: true,
          timeoutMs: 1,
        },
      ],
    ])
  })

  it('forwards the description as background job metadata', async () => {
    const run = vi.fn<ShellSource['run']>(async () => ran)
    const ctx: OperationContext = {
      ...makeContext({ shell: { run } }),
      target: nodeResolvedTarget,
    }

    await shellRun(
      { workdir: '/srv/app', command: 'ls', description: 'list files', timeout_ms: 1000 },
      ctx,
    )

    // The operation forwards the summary with the request; the shell source
    // sends it only on a background start, where a job exists to carry it.
    expect(run.mock.calls).toEqual([
      [
        { node: 'dev' },
        {
          workdir: '/srv/app',
          command: 'ls',
          shell: undefined,
          runInBackground: false,
          timeoutMs: 1000,
          description: 'list files',
        },
      ],
    ])
  })

  it('omits an absent workdir and applies the contract default only on omission', async () => {
    const run = vi.fn<ShellSource['run']>(async () => ran)
    const ctx: OperationContext = {
      ...makeContext({ shell: { run } }),
      target: nodeResolvedTarget,
    }
    const contract = CONTRACTS.find((entry) => entry.adapter === 'shell.run')
    if (contract === undefined) throw new Error('missing shell contract')

    const omitted = validateArguments(contract.parameters, { command: 'ls' })
    expect(omitted).toEqual({ command: 'ls', timeout_ms: 120_000, wait_ms: 30_000 })
    await shellRun(omitted, ctx)
    expect(run.mock.calls[0]?.[1]).toEqual({
      command: 'ls',
      shell: undefined,
      runInBackground: false,
      timeoutMs: 120_000,
    })

    const explicit = validateArguments(contract.parameters, {
      workdir: '/srv/app',
      command: 'ls',
      fresh: true,
      timeout_ms: 250,
    })
    await shellRun(explicit, ctx)
    expect(run.mock.calls[1]?.[1]).toMatchObject({
      workdir: '/srv/app',
      fresh: true,
      timeoutMs: 250,
    })
  })

  it('refuses a relative workdir on a node target before the node runs anything', async () => {
    const run = vi.fn<ShellSource['run']>(async () => ran)
    const ctx: OperationContext = {
      ...makeContext({ shell: { run } }),
      target: nodeResolvedTarget,
    }

    await expect(
      shellRun({ workdir: 'src', command: 'ls', timeout_ms: 1000 }, ctx),
    ).rejects.toMatchObject({ code: 'path_invalid', data: { reason: 'not_absolute' } })
    expect(run).not.toHaveBeenCalled()
  })

  it('refuses an absolute workdir inside a workspace', async () => {
    const run = vi.fn<ShellSource['run']>(async () => ran)
    const ctx: OperationContext = {
      ...makeContext({ shell: { run }, bindings }),
      target: workspaceResolvedTarget,
    }

    await expect(
      shellRun({ workdir: '/etc', command: 'ls', timeout_ms: 1000 }, ctx),
    ).rejects.toMatchObject({
      code: 'path_invalid',
      data: { reason: 'absolute_in_workspace' },
    })
    expect(run).not.toHaveBeenCalled()
  })

  it('refuses the global target: a command needs a node', async () => {
    const run = vi.fn<ShellSource['run']>(async () => ran)
    const ctx: OperationContext = {
      ...makeContext({ shell: { run } }),
      target: globalResolvedTarget,
    }

    await expect(
      shellRun({ workdir: '/srv/app', command: 'ls', timeout_ms: 1000 }, ctx),
    ).rejects.toMatchObject({ code: 'node_required' })
    expect(run).not.toHaveBeenCalled()
  })
})
