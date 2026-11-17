import { describe, expect, it, vi } from 'vitest'

import {
  workspaceClose,
  workspaceList,
  workspaceOpen,
  workspaceStatus,
} from '#arcanist/operations/workspace'

import { makeContext } from '../support/context.js'

import type { ResolvedTarget } from '#arcanist/domain/target'
import type { WorkspaceSource } from '#arcanist/sources/types'
import type { OperationContext } from '#arcanist/tools/pipeline'
import type { Produced } from '#arcanist/tools/produced'

const ok: Produced = { value: { ok: true }, text: 'ok' }

function context(target: ResolvedTarget, workspace: Partial<WorkspaceSource>): OperationContext {
  const base = makeContext({
    bindings: {
      nodesFor: (name) => (name === 'proj' ? ['dev'] : []),
      root: (node, name) => `/roots/${node}/${name}`,
      list: vi.fn(),
      bind: vi.fn(),
      unbind: vi.fn(),
    },
  })
  return { ...base, workspace: { ...base.workspace, ...workspace }, target }
}

describe('flat workspace operations', () => {
  it('lists and opens on the selected node', async () => {
    const list = vi.fn(async () => ok)
    const open = vi.fn(async () => ok)
    const ctx = context({ kind: 'node', node: 'dev' }, { list, open })

    await expect(workspaceList({ selector: ['1-10'] }, ctx)).resolves.toBe(ok)
    await workspaceOpen({ path: '/work/project', name: 'proj' }, ctx)

    expect(list).toHaveBeenCalledWith('dev', ['1-10'], {
      node: expect.any(Function),
      workspace: expect.any(Function),
    })
    expect(open).toHaveBeenCalledWith('dev', '/work/project', 'proj', true)
  })

  it('derives close and status identity from the workspace target', async () => {
    const close = vi.fn(async () => ok)
    const status = vi.fn(async () => ok)
    const ctx = context({ kind: 'workspace', node: 'dev', workspace: 'proj' }, { close, status })

    await expect(workspaceClose({ timeout: 1000 }, ctx)).resolves.toBe(ok)
    await expect(workspaceStatus({}, ctx)).resolves.toBe(ok)
    await expect(workspaceStatus({ selector: ['1-32'] }, ctx)).resolves.toBe(ok)

    expect(close).toHaveBeenCalledWith('dev', 'proj', true)
    expect(status.mock.calls).toEqual([
      ['dev', 'proj', []],
      ['dev', 'proj', ['1-32']],
    ])
  })

  it('rejects raw on the combined service page before the node is asked', async () => {
    const status = vi.fn(async () => ok)
    const ctx = context({ kind: 'workspace', node: 'dev', workspace: 'proj' }, { status })

    await expect(workspaceStatus({ selector: ['raw'] }, ctx)).rejects.toMatchObject({
      code: 'bad_frame',
      data: { reason: 'selector_unsupported', action: 'workspace.status' },
    })
    expect(status).not.toHaveBeenCalled()
  })

  it('stays workspace-only: a node target has no status page to report', async () => {
    const status = vi.fn(async () => ok)
    const ctx = context({ kind: 'node', node: 'dev' }, { status })

    await expect(workspaceStatus({}, ctx)).rejects.toThrow(
      'workspace target resolved without a name',
    )
    expect(status).not.toHaveBeenCalled()
  })
})
