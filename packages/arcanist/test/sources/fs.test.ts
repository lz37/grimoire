import { describe, expect, it, vi } from 'vitest'
import { fsSource } from '#arcanist/sources/fs'
import type { RpcPort } from '#arcanist/ports/types'

const scope = { node: 'dev', workspace: 'proj', root: '/roots/dev/proj' }

function makeRpc(handler: (node: string, method: string, params: unknown) => unknown) {
  const request = vi.fn(async (node: string, method: string, params: unknown) =>
    handler(node, method, params),
  )
  return { port: { request: request as unknown as RpcPort['request'] }, request }
}

describe('fs source', () => {
  it('reads a file window', async () => {
    const calls: unknown[] = []
    const { port } = makeRpc((_node, method, params) => {
      calls.push([method, params])
      if (method === 'fs.stat') return { kind: 'file' }
      return {
        path: 'src/a.ts',
        offset: 1,
        lines: [{ number: 1, text: 'hello' }],
        totalLines: 1,
        version: 'v1',
      }
    })
    const source = fsSource(port)
    const outcome = await source.read(scope, 'src/a.ts', { offset: 1, limit: 200, mode: 'text' })

    expect(outcome.content[0]).toEqual({ type: 'text', text: '1: hello' })
    expect(calls).toEqual([
      ['fs.stat', { path: 'src/a.ts', workspace: 'proj' }],
      ['fs.read', { path: 'src/a.ts', workspace: 'proj', offset: 1, limit: 200 }],
    ])
  })

  it('lists a directory', async () => {
    const { port } = makeRpc((_node, method) => {
      if (method === 'fs.stat') return { kind: 'directory' }
      return {
        path: '.',
        entries: [
          { name: 'src', kind: 'dir' },
          { name: 'a.ts', kind: 'file', size: 12 },
        ],
        total: 2,
        truncated: false,
      }
    })
    const source = fsSource(port)
    const outcome = await source.read(scope, '.', { offset: 1, limit: 200, mode: 'text' })

    expect(outcome.content[0]).toEqual({ type: 'text', text: 'src (dir)\na.ts (file, 12 B)' })
  })

  it('writes, edits, and deletes with field params', async () => {
    const methods: string[] = []
    const { port } = makeRpc((_node, method) => {
      methods.push(method)
      return { path: '/x', version: 'v1', replacements: 1, count: 2 }
    })
    const source = fsSource(port)

    await source.write(scope, 'a.ts', 'x')
    await source.edit(scope, 'a.ts', { oldString: 'x', newString: 'y', replaceAll: false })
    await source.delete(scope, '.', true)

    expect(methods).toEqual(['fs.write', 'fs.edit', 'fs.delete'])
  })

  it('searches with field params', async () => {
    const { port, request } = makeRpc(() => ({
      matches: [{ path: '/x/a.ts', line: 1, text: 'ok' }],
      truncated: false,
    }))
    const source = fsSource(port)
    const outcome = await source.grep(scope, '.', 'ok', { mode: 'content' })

    expect(outcome.content[0]).toEqual({ type: 'text', text: '/x/a.ts:1: ok' })
    expect(request).toHaveBeenCalledWith(
      'dev',
      'search.grep',
      expect.objectContaining({ path: '.', workspace: 'proj', pattern: 'ok' }),
    )
  })
})
