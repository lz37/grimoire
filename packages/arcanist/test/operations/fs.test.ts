import { describe, expect, it, vi } from 'vitest'

import { fsDelete, fsEdit, fsGlob, fsGrep, fsRead, fsWrite } from '#arcanist/operations/fs'

import { makeContext } from '../support/context.js'

import type { ResolvedTarget } from '#arcanist/domain/target'
import type { FsSource } from '#arcanist/sources/types'
import type { OperationContext } from '#arcanist/tools/pipeline'
import type { Produced } from '#arcanist/tools/produced'

const ok: Produced = { value: { ok: true }, text: 'ok' }

function context(target: ResolvedTarget, fs: Partial<FsSource>): OperationContext {
  const base = makeContext({
    bindings: {
      nodesFor: (workspace) => (workspace === 'proj' ? ['dev'] : []),
      root: (node, workspace) => `/roots/${node}/${workspace}`,
      list: vi.fn(),
      bind: vi.fn(),
      unbind: vi.fn(),
    },
  })
  return { ...base, fs: { ...base.fs, ...fs }, target }
}

describe('flat filesystem operations', () => {
  it('maps text and whole-image selectors to the existing read window', async () => {
    const read = vi.fn(async () => ok)
    const ctx = context({ kind: 'workspace', node: 'dev', workspace: 'proj' }, { read })

    await expect(fsRead({ path: 'src/a.ts', selector: ['1-20', 'raw'] }, ctx)).resolves.toBe(ok)
    await fsRead({ path: 'pic.png', selector: ['img'] }, ctx)

    const scope = { node: 'dev', workspace: 'proj', root: '/roots/dev/proj' }
    expect(read).toHaveBeenNthCalledWith(1, scope, 'src/a.ts', {
      selector: ['1-20', 'raw'],
      mode: 'text',
    })
    expect(read).toHaveBeenNthCalledWith(2, scope, 'pic.png', { mode: 'img' })
  })

  it('preserves write, edit and delete arguments', async () => {
    const write = vi.fn(async () => ok)
    const edit = vi.fn(async () => ok)
    const remove = vi.fn(async () => ok)
    const ctx = context({ kind: 'node', node: 'dev' }, { write, edit, delete: remove })

    await fsWrite({ path: '/tmp/a', content: 'new' }, ctx)
    await fsEdit({ path: '/tmp/a', old_string: 'old', new_string: 'new', replace_all: true }, ctx)
    await fsDelete({ path: '/tmp/a', recursive: true }, ctx)

    expect(write).toHaveBeenCalledWith({ node: 'dev' }, '/tmp/a', 'new')
    expect(edit).toHaveBeenCalledWith({ node: 'dev' }, '/tmp/a', {
      oldString: 'old',
      newString: 'new',
      replaceAll: true,
    })
    expect(remove).toHaveBeenCalledWith({ node: 'dev' }, '/tmp/a', true)
  })

  it('rejects an absolute workspace path before touching the node', async () => {
    const read = vi.fn(async () => ok)
    const ctx = context({ kind: 'workspace', node: 'dev', workspace: 'proj' }, { read })

    await expect(fsRead({ path: '/etc/passwd' }, ctx)).rejects.toMatchObject({
      code: 'path_invalid',
    })
    expect(read).not.toHaveBeenCalled()
  })

  it('forwards glob and grep selectors and count mode', async () => {
    const glob = vi.fn(async () => ok)
    const grep = vi.fn(async () => ok)
    const ctx = context({ kind: 'node', node: 'dev' }, { glob, grep })

    await fsGlob({ path: '/src', pattern: '*.ts', selector: ['1-5'] }, ctx)
    await fsGrep({ path: '/src', pattern: 'needle', mode: 'count', selector: ['2-3'] }, ctx)

    expect(glob).toHaveBeenCalledWith({ node: 'dev' }, '/src', '*.ts', ['1-5'])
    expect(grep).toHaveBeenCalledWith({ node: 'dev' }, '/src', 'needle', {
      mode: 'count',
      selector: ['2-3'],
    })
  })
})
