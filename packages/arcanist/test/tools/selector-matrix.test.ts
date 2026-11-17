import { describe, expect, it, vi } from 'vitest'

import { globalSource } from '#arcanist/sources/global'
import { nodeSource } from '#arcanist/sources/node'
import { workspaceSource } from '#arcanist/sources/workspace'
import { globalTool } from '#arcanist/tools/global'
import { nodeTool } from '#arcanist/tools/node'
import { readTool } from '#arcanist/tools/read'
import { resultTool } from '#arcanist/tools/result'
import { workspaceTool } from '#arcanist/tools/workspace'

import { makeContext } from '../support/context.js'

import type {
  BindingPort,
  GlobalStorePort,
  NodeRegistryPort,
  WorkspaceSummary,
} from '#arcanist/ports/types'

const nodes: NodeRegistryPort = {
  list: async () => ['a', 'b', 'c', 'd', 'e'].map((name) => ({ name, online: true })),
  info: async () => undefined,
  nodeId: () => undefined,
}

const summaries: WorkspaceSummary[] = ['a', 'b', 'c', 'd', 'e'].map((name) => ({
  node: 'dev',
  name,
  path: `/srv/${name}`,
  status: 'running',
  lifecycle: 'open',
  holderCount: 1,
}))

const bindings: BindingPort = {
  nodesFor: () => ['dev'],
  locate: () => ({ kind: 'unique', node: 'dev', path: '/srv' }),
  root: () => '/srv',
  list: async () => summaries,
  bind: async () => summaries[0],
  unbind: async () => {
    throw new Error('unused')
  },
}

function store(files = 5): GlobalStorePort {
  return {
    list: async () =>
      Array.from({ length: files }, (_, index) => ({
        file: `f${index + 1}.md`,
        bytes: 1,
        updatedAt: 1,
      })),
    read: async () => ({ body: 'a\nb\nc\nd\ne\n', updatedAt: 1 }),
    write: async () => ({ updatedAt: 1 }),
    delete: async () => {},
  }
}

describe('real ToolSpec selector windows', () => {
  it('covers node range, tail, open, count, union and out-of-range', async () => {
    const run = async (selector: string[]) => {
      const outcome = await nodeTool.execute({ selector }, makeContext({ node: nodeSource(nodes) }))
      return outcome.value
    }

    expect(await run(['2-3'])).toMatchObject({ nodes: [{ name: 'b' }, { name: 'c' }] })
    expect(await run(['-2'])).toMatchObject({ nodes: [{ name: 'd' }, { name: 'e' }] })
    expect(await run(['3-'])).toMatchObject({
      nodes: [{ name: 'c' }, { name: 'd' }, { name: 'e' }],
    })
    expect(await run(['2+2'])).toMatchObject({ nodes: [{ name: 'b' }, { name: 'c' }] })
    expect(await run(['2-3', '4-4'])).toMatchObject({
      nodes: [{ name: 'b' }, { name: 'c' }, { name: 'd' }],
    })
    expect(await run(['10-20'])).toMatchObject({ nodes: [], truncated: false })
  })

  it('continues a real node tool after its default window', async () => {
    const many: NodeRegistryPort = {
      list: async () =>
        Array.from({ length: 301 }, (_, index) => ({
          name: `n${String(index + 1).padStart(3, '0')}`,
          online: true,
        })),
      info: async () => undefined,
      nodeId: () => undefined,
    }
    const outcome = await nodeTool.execute({}, makeContext({ node: nodeSource(many) }))
    expect(outcome.value).toMatchObject({
      total: 301,
      truncated: true,
      next_selector: ['301-301'],
    })
    expect(outcome.text).toContain('next: node { selector: ["301-301"] }')
  })

  it('uses the same windows through the workspace and global tools', async () => {
    const workspace = await workspaceTool.execute(
      { action: 'list', selector: ['2-3', '5-5'] },
      makeContext({
        workspace: workspaceSource({ request: vi.fn() }, bindings),
      }),
    )
    expect(workspace.value).toMatchObject({
      workspaces: [{ name: 'b' }, { name: 'c' }, { name: 'e' }],
      total: 5,
    })

    const global = await globalTool.execute(
      { action: 'list', selector: ['-2'] },
      makeContext({ global: globalSource(store()) }),
    )
    expect(global.value).toMatchObject({
      files: [{ file: 'f4.md' }, { file: 'f5.md' }],
      total: 5,
    })

    const text = await globalTool.execute(
      { action: 'read', file: 'f1.md', selector: ['2-3', 'raw'] },
      makeContext({ global: globalSource(store()) }),
    )
    expect(text.text).toBe('b\nc')
    expect(text.value).toMatchObject({ total_lines: 5, last_line: 3, truncated: false })
  })

  it('passes raw only to actions that can suppress numbering', async () => {
    const read = vi.fn(async () => ({ value: {}, text: 'ok' }))
    const resultRead = vi.fn(async () => ({ value: {}, text: 'ok' }))
    const globalRead = vi.fn(async () => ({ value: {}, text: 'ok' }))
    const scope = { node: 'dev', workspace: 'proj', root: '/srv' }

    await readTool.execute(
      { path: 'a.txt', selector: ['1-2', 'raw'] },
      makeContext({
        anchor: scope,
        fs: {
          read,
          write: vi.fn(),
          edit: vi.fn(),
          delete: vi.fn(),
          glob: vi.fn(),
          grep: vi.fn(),
        },
      }),
    )
    await resultTool.execute(
      { id: '1-1', selector: ['1-2', 'raw'] },
      makeContext({ anchor: scope, results: { list: vi.fn(), read: resultRead } }),
    )
    await globalTool.execute(
      { action: 'read', file: 'f1.md', selector: ['1-2', 'raw'] },
      makeContext({ global: { ...globalSource(store()), read: globalRead } }),
    )

    expect(read).toHaveBeenCalledWith(
      expect.objectContaining({ node: 'dev', workspace: 'proj' }),
      'a.txt',
      expect.objectContaining({
        selector: ['1-2', 'raw'],
      }),
    )
    expect(resultRead).toHaveBeenCalledWith(
      expect.objectContaining({ node: 'dev', workspace: 'proj' }),
      '1-1',
      expect.objectContaining({
        selector: ['1-2', 'raw'],
      }),
    )
    expect(globalRead).toHaveBeenCalledWith('f1.md', ['1-2', 'raw'])
  })
})
