import { describe, expect, it, vi } from 'vitest'

import { readTool } from '#arcanist/tools/read'

import { makeContext } from '../support/context.js'

import type { CoreError } from '#arcanist/domain/errors'

describe('read tool', () => {
  it('resolves the anchor and passes the default window', async () => {
    const read = vi.fn(async () => ({
      value: {},
      text: 'ok',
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
      { mode: 'text' },
    )
  })

  it('forwards the selector, the budget and the mode', async () => {
    const read = vi.fn(async () => ({
      value: {},
      text: 'ok',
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

    await readTool.execute({ path: 'src/a.ts', selector: ['100-200', 'raw'], max_bytes: 4096 }, ctx)
    await readTool.execute({ path: 'pic.png', mode: 'img' }, ctx)

    expect(read).toHaveBeenNthCalledWith(
      1,
      { node: 'dev', workspace: 'proj', root: '/roots/dev/proj' },
      'src/a.ts',
      { selector: ['100-200', 'raw'], maxBytes: 4096, mode: 'text' },
    )
    expect(read).toHaveBeenNthCalledWith(
      2,
      { node: 'dev', workspace: 'proj', root: '/roots/dev/proj' },
      'pic.png',
      { mode: 'img' },
    )
  })

  it('describes the selector grammar it shares with result', () => {
    expect(Object.keys(readTool.parameters.properties)).toEqual([
      'node',
      'workspace',
      'path',
      'selector',
      'max_bytes',
      'mode',
    ])
    expect(readTool.description).toContain('same grammar result takes')
  })

  it('resolves a workspace-only anchor to the unique node', async () => {
    const read = vi.fn(async () => ({
      value: {},
      text: 'ok',
    }))
    const ctx = makeContext({
      anchor: { workspace: 'proj' },
      bindings: {
        nodesFor: (workspace) => (workspace === 'proj' ? ['dev'] : []),
        locate: (workspace) =>
          workspace === 'proj'
            ? { kind: 'unique', node: 'dev', path: '/roots/dev/proj' }
            : { kind: 'unknown' },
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
