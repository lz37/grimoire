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

describe('fs image reads', () => {
  it('reads an image through the image port instead of a text window', async () => {
    const { port, request } = makeRpc(() => ({}))
    const read = vi.fn(async () => ({
      path: '/roots/dev/proj/pic.png',
      image: {
        attachmentId: 'att_1',
        mediaType: 'image/png',
        bytes: 68,
        width: 4,
        height: 3,
      },
    }))
    const source = fsSource(port, { read })

    const outcome = await source.read(scope, 'pic.png', { offset: 1, limit: 200, mode: 'img' })

    expect(read).toHaveBeenCalledWith(scope, 'pic.png')
    expect(request).not.toHaveBeenCalled()
    expect(outcome.content).toEqual([
      {
        type: 'text',
        text: '<path>/roots/dev/proj/pic.png</path>\n<type>image</type>\n<content>\nimage/png image, 4x3 px, 68 bytes\n</content>',
      },
      {
        type: 'attachment',
        attachment: {
          attachmentId: 'att_1',
          mediaType: 'image/png',
          bytes: 68,
          width: 4,
          height: 3,
        },
      },
    ])
    expect(outcome.value).toEqual({
      path: '/roots/dev/proj/pic.png',
      image: { attachmentId: 'att_1', mediaType: 'image/png', bytes: 68, width: 4, height: 3 },
    })
  })

  it('names the downscale factor when the store normalized the image', async () => {
    const { port } = makeRpc(() => ({}))
    const source = fsSource(port, {
      read: async () => ({
        path: '/roots/dev/proj/big.png',
        image: {
          attachmentId: 'att_2',
          mediaType: 'image/png',
          bytes: 900,
          width: 500,
          height: 250,
          originalDimensions: { width: 2000, height: 1000 },
        },
      }),
    })

    const outcome = await source.read(scope, 'big.png', { offset: 1, limit: 200, mode: 'img' })

    expect(outcome.content[0]).toEqual({
      type: 'text',
      text: expect.stringContaining('multiply coordinates by 4.00'),
    })
  })

  it('keeps image mode a hard failure when the deployment has no image port', async () => {
    const source = fsSource({ request: vi.fn() })

    await expect(
      source.read(scope, 'pic.png', { offset: 1, limit: 200, mode: 'img' }),
    ).rejects.toMatchObject({ code: 'upstream_error' })
  })
})
