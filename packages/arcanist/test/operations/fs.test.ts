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
      locate: (workspace) =>
        workspace === 'proj'
          ? { kind: 'unique', node: 'dev', path: '/roots/dev/proj' }
          : { kind: 'unknown' },
      root: (node, workspace) => `/roots/${node}/${workspace}`,
      list: vi.fn(),
      bind: vi.fn(),
      unbind: vi.fn(),
    },
  })
  return { ...base, fs: { ...base.fs, ...fs }, target }
}

describe('flat filesystem operations', () => {
  it('maps text and image selectors to the read window', async () => {
    const read = vi.fn(async () => ok)
    const ctx = context({ kind: 'workspace', node: 'dev', workspace: 'proj' }, { read })

    await expect(fsRead({ path: 'src/a.ts', selector: ['1-20', 'raw'] }, ctx)).resolves.toBe(ok)
    await fsRead({ path: 'pic.png', selector: ['img'] }, ctx)
    await fsRead({ path: 'pic.png', selector: ['img:rect=10,20,30,40'] }, ctx)
    await fsRead({ path: 'pic.jpg', selector: ['img:scale=0.5'] }, ctx)

    const scope = { node: 'dev', workspace: 'proj', root: '/roots/dev/proj' }
    expect(read).toHaveBeenNthCalledWith(1, scope, 'src/a.ts', {
      selector: ['1-20', 'raw'],
      mode: 'text',
    })
    expect(read).toHaveBeenNthCalledWith(2, scope, 'pic.png', {
      selector: ['img'],
      mode: 'img',
    })
    expect(read).toHaveBeenNthCalledWith(3, scope, 'pic.png', {
      selector: ['img:rect=10,20,30,40'],
      mode: 'img',
    })
    expect(read).toHaveBeenNthCalledWith(4, scope, 'pic.jpg', {
      selector: ['img:scale=0.5'],
      mode: 'img',
    })
  })

  it('refuses a mixed or malformed image selector before the source is asked', async () => {
    const read = vi.fn(async () => ok)
    const ctx = context({ kind: 'workspace', node: 'dev', workspace: 'proj' }, { read })

    await expect(fsRead({ path: 'pic.png', selector: ['img', 'raw'] }, ctx)).rejects.toMatchObject({
      code: 'bad_frame',
      data: { reason: 'selector_unsupported', kind: 'img_combined', action: 'read.img' },
    })
    await expect(
      fsRead({ path: 'pic.png', selector: ['img:rect=1,2,3'] }, ctx),
    ).rejects.toMatchObject({
      code: 'bad_frame',
      data: {
        reason: 'invalid_selector',
        field: 'selector',
        token: 'img:rect=1,2,3',
        action: 'read.img',
      },
    })
    await expect(fsRead({ path: 'pic.png', selector: ['img:scale=0'] }, ctx)).rejects.toMatchObject(
      {
        code: 'bad_frame',
        data: { reason: 'invalid_selector', token: 'img:scale=0' },
      },
    )
    expect(read).not.toHaveBeenCalled()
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

  it('routes global virtual directories to list and file-shaped paths to read', async () => {
    const list = vi.fn(async () => ok)
    const read = vi.fn(async () => ok)
    const base = makeContext()
    const ctx = {
      ...base,
      target: { kind: 'global' as const },
      global: { ...base.global, list, read },
    }

    await fsRead({ path: 'commands' }, ctx)
    await fsRead({ path: 'skills/report' }, ctx)
    expect(list).toHaveBeenNthCalledWith(1, 'commands', undefined)
    expect(list).toHaveBeenNthCalledWith(2, 'skills/report', undefined)
    await fsRead({ path: 'skills/report/references/guide.md' }, ctx)
    await fsRead({ path: 'skills/report/references' }, ctx)
    await fsRead({ path: 'AGENTS.md' }, ctx)
    expect(read).toHaveBeenNthCalledWith(1, 'skills/report/references/guide.md', undefined)
    expect(read).toHaveBeenNthCalledWith(2, 'skills/report/references', undefined)
    expect(read).toHaveBeenNthCalledWith(3, 'AGENTS.md', undefined)
    await expect(fsDelete({ path: 'skills/report', recursive: true }, ctx)).rejects.toMatchObject({
      code: 'bad_frame',
      data: { reason: 'invalid_params', field: 'recursive' },
    })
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
