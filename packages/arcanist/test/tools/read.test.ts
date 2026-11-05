import { describe, expect, it, vi } from 'vitest'
import type { CoreError } from '#arcanist/domain/errors'
import { readTool } from '#arcanist/tools/read'
import { makeContext } from '../support/context.js'

describe('read tool', () => {
  it('resolves the anchor and passes the default window', async () => {
    const read = vi.fn(async () => ({
      value: {},
      content: [{ type: 'text' as const, text: 'ok' }],
    }))
    const ctx = makeContext({
      anchor: { node: 'dev', workspace: 'proj' },
      fs: {
        read,
        write: vi.fn(),
        edit: vi.fn(),
        delete: vi.fn(),
        glob: vi.fn(),
        grep: vi.fn(),
      },
    })

    await readTool.execute({ path: 'src/a.ts' }, ctx)

    expect(read).toHaveBeenCalledWith(
      { node: 'dev', workspace: 'proj', root: '/roots/dev/proj' },
      'src/a.ts',
      { offset: 1, limit: 200, mode: 'text' },
    )
  })

  it('resolves a workspace-only anchor to the unique node', async () => {
    const read = vi.fn(async () => ({
      value: {},
      content: [{ type: 'text' as const, text: 'ok' }],
    }))
    const ctx = makeContext({
      anchor: { workspace: 'proj' },
      bindings: {
        nodesFor: (workspace) => (workspace === 'proj' ? ['dev'] : []),
        root: (node, workspace) => `/roots/${node}/${workspace}`,
        list: vi.fn(),
        bind: vi.fn(),
        unbind: vi.fn(),
      },
      fs: {
        read,
        write: vi.fn(),
        edit: vi.fn(),
        delete: vi.fn(),
        glob: vi.fn(),
        grep: vi.fn(),
      },
    })

    await readTool.execute({ path: 'src/a.ts' }, ctx)

    expect(read).toHaveBeenCalledWith(
      { node: 'dev', workspace: 'proj', root: '/roots/dev/proj' },
      'src/a.ts',
      expect.anything(),
    )
  })

  it('refuses an absolute path under a workspace', async () => {
    const ctx = makeContext({ anchor: { node: 'dev', workspace: 'proj' } })
    await expect(readTool.execute({ path: '/etc/passwd' }, ctx)).rejects.toMatchObject({
      code: 'path_invalid',
    } satisfies Partial<CoreError>)
  })

  it('requires a node when neither field nor anchor names one', async () => {
    const ctx = makeContext()
    await expect(readTool.execute({ path: '/etc/hosts' }, ctx)).rejects.toMatchObject({
      code: 'node_required',
    } satisfies Partial<CoreError>)
  })
})
