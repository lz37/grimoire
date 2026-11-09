import { describe, expect, it, vi } from 'vitest'
import type {
  BindingPort,
  GlobalStorePort,
  NodeRegistryPort,
  ResultStorePort,
  RpcPort,
  WorkspaceSummary,
} from '#arcanist/ports/types'
import { globalSource } from '#arcanist/sources/global'
import { nodeSource } from '#arcanist/sources/node'
import { resultSource } from '#arcanist/sources/result'
import { workspaceSource } from '#arcanist/sources/workspace'

describe('node source', () => {
  it('lists and describes nodes', async () => {
    const registry: NodeRegistryPort = {
      list: async () => [{ name: 'dev', online: true, machine: 'desk' }],
      info: async (name) => (name === 'dev' ? { name, online: true, machine: 'desk' } : undefined),
      nodeId: (name) => (name === 'dev' ? 'node-dev' : undefined),
    }
    const source = nodeSource(registry)

    const list = await source.list()
    expect(list.content[0]).toEqual({ type: 'text', text: 'dev (online) — desk' })

    const info = await source.info('dev')
    expect(JSON.parse((info.content[0] as { text: string }).text)).toMatchObject({
      name: 'dev',
      online: true,
    })

    await expect(source.info('missing')).rejects.toMatchObject({ code: 'node_unknown' })
  })
})

describe('workspace source', () => {
  const summary: WorkspaceSummary = {
    node: 'dev',
    name: 'proj',
    path: '/home/dev/proj',
    status: 'stopped',
  }

  const bindings: BindingPort = {
    nodesFor: () => ['dev'],
    root: () => '/home/dev/proj',
    list: async () => [summary],
    bind: async () => summary,
    unbind: vi.fn(async () => {}),
  }

  it('lists, opens, closes, reloads, and reports status', async () => {
    const request = vi.fn(async (_node: string, method: string) =>
      method === 'workspace.reload' ? { ...summary, status: 'running' } : summary,
    )
    const rpc: RpcPort = { request: request as unknown as RpcPort['request'] }
    const source = workspaceSource(rpc, bindings)

    await expect(source.list()).resolves.toMatchObject({
      value: { workspaces: [{ name: 'proj' }] },
    })
    await expect(source.open('dev', '/home/dev/proj')).resolves.toMatchObject({
      value: { name: 'proj' },
    })
    await expect(source.close('dev', 'proj')).resolves.toMatchObject({ value: { closed: true } })
    await expect(source.reload('dev', 'proj')).resolves.toMatchObject({
      value: { status: 'running' },
    })
    await expect(source.status('dev', 'proj')).resolves.toMatchObject({ value: { name: 'proj' } })
  })
})

describe('global source', () => {
  function store(): GlobalStorePort & { body: string } {
    let body = 'hello world'
    return {
      get body() {
        return body
      },
      list: async () => [{ file: 'AGENTS.md', bytes: body.length, updatedAt: 1 }],
      read: async () => ({ body, updatedAt: 1 }),
      write: async (_file, next) => {
        body = next
        return { updatedAt: 2 }
      },
      delete: vi.fn(async () => {}),
    }
  }

  it('reads and writes', async () => {
    const source = globalSource(store())
    await expect(source.read('AGENTS.md')).resolves.toMatchObject({ value: { file: 'AGENTS.md' } })
    await expect(source.write('AGENTS.md', 'next')).resolves.toMatchObject({
      value: { updatedAt: 2 },
    })
    await expect(source.list()).resolves.toMatchObject({
      value: { files: [{ file: 'AGENTS.md' }] },
    })
  })

  it('edits with literal semantics and reports ambiguity', async () => {
    const source = globalSource(store())
    await expect(
      source.edit('AGENTS.md', { oldString: 'hello', newString: 'hi', replaceAll: false }),
    ).resolves.toMatchObject({ value: { replacements: 1 } })

    await expect(
      source.edit('AGENTS.md', { oldString: 'x', newString: 'y', replaceAll: false }),
    ).rejects.toMatchObject({ code: 'edit_no_match' })
  })
})

describe('result source', () => {
  it('lists and reads snapshots', async () => {
    const store: ResultStorePort = {
      list: async () => [{ id: 'r1', kind: 'shell', bytes: 10 }],
      read: async () => ({ lines: ['ok'] }),
    }
    const source = resultSource(store)

    await expect(source.list('agent')).resolves.toMatchObject({
      value: { snapshots: [{ id: 'r1' }] },
    })
    await expect(
      source.read('agent', 'r1', { offset: 1, limit: 10, mode: 'text' }),
    ).resolves.toMatchObject({
      value: { lines: ['ok'] },
    })
  })
})
