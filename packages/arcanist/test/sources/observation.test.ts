import { describe, expect, it, vi } from 'vitest'

import { MemoryObservationStore } from '#arcanist/ports/types'
import { fsSource } from '#arcanist/sources/fs'

import type { RpcPort } from '#arcanist/ports/types'

const scope = { node: 'dev', workspace: 'proj', root: '/roots/dev/proj' }

/** One recording RPC port over a per-method handler. */
function makeRpc(handler: (method: string, params: unknown) => unknown) {
  const request = vi.fn(async (_node: string, method: string, params: unknown) =>
    handler(method, params),
  )
  return { port: { request: request as unknown as RpcPort['request'] }, request }
}

/** The params one call sent, narrowed for assertions. */
function paramsOf(request: ReturnType<typeof vi.fn>, method: string): Record<string, unknown> {
  const call = request.mock.calls.find(([, name]) => name === method)
  if (call === undefined) throw new Error(`no ${method} call`)
  return call[2] as Record<string, unknown>
}

/**
 * Read-before-write, plugin side.
 *
 * The node owns the watch: it decides whether a remembered version still
 * authorizes a mutation, and it answers `precondition_failed` (or its own `fs_*`
 * code) when it does not. The plugin therefore has exactly one job — remember
 * the version each read produced and name it on the next mutation, or say
 * `observed` when it has nothing to name — and these tests pin that contract so
 * no window, stat, or local refusal creeps back in.
 */
describe('read-before-write', () => {
  it('sends observed when the target was never read', async () => {
    const { port, request } = makeRpc(() => ({ path: 'a.ts', version: 'v1' }))
    const source = fsSource(port, undefined, new MemoryObservationStore())

    await source.write(scope, 'a.ts', 'x')

    expect(paramsOf(request, 'fs.write')).toMatchObject({
      path: 'a.ts',
      workspace: 'proj',
      precondition: { kind: 'observed' },
    })
    // Nothing was observed, so nothing can be refused locally either.
    expect(request.mock.calls.map(([, method]) => method)).toEqual(['fs.write'])
  })

  it('sends the version the last read recorded', async () => {
    const { port, request } = makeRpc((method) => {
      if (method === 'fs.stat') return { kind: 'file' }
      if (method === 'fs.read') {
        return {
          path: 'a.ts',
          text: '',
          first_line: 1,
          last_line: 0,
          total_lines: 0,
          truncated: false,
          version: 'v1',
          resolved_as: 'literal',
        }
      }
      return { path: 'a.ts', version: 'v2' }
    })
    const source = fsSource(port, undefined, new MemoryObservationStore())

    await source.read(scope, 'a.ts', { mode: 'text' })
    await source.write(scope, 'a.ts', 'x')
    await source.edit(scope, 'a.ts', { oldString: 'x', newString: 'y', replaceAll: false })

    // The write named the read version; the edit named the version the write
    // produced, without a second read in between.
    expect(paramsOf(request, 'fs.write')).toMatchObject({
      precondition: { kind: 'version', version: 'v1' },
    })
    expect(paramsOf(request, 'fs.edit')).toMatchObject({
      precondition: { kind: 'version', version: 'v2' },
    })
    expect(request.mock.calls.filter(([, method]) => method === 'fs.stat')).toHaveLength(1)
  })

  it('records a version for an image read too', async () => {
    const store = new MemoryObservationStore()
    const { port } = makeRpc(() => ({ path: 'pic.png', version: 'v9' }))
    const source = fsSource(
      port,
      {
        read: async () => ({
          path: '/roots/dev/proj/pic.png',
          image: { attachmentId: 'att_1', mediaType: 'image/png', bytes: 8, width: 2, height: 2 },
          version: 'v9',
        }),
      },
      store,
    )

    await source.read(scope, 'pic.png', { mode: 'img' })

    expect(store.get(scope, 'pic.png')).toBe('v9')
  })

  it('keeps the source version for a transformed image read', async () => {
    const store = new MemoryObservationStore()
    const { port, request } = makeRpc(() => ({ path: 'pic.png', version: 'v10' }))
    const source = fsSource(
      port,
      {
        read: async () => ({
          path: '/roots/dev/proj/pic.png',
          image: { attachmentId: 'att_2', mediaType: 'image/png', bytes: 8, width: 1, height: 1 },
          version: 'v9',
        }),
      },
      store,
    )

    await source.read(scope, 'pic.png', { mode: 'img', selector: ['img:rect=0,0,1,1'] })

    // A transform is a view of the source file, so the observation token a
    // later write must name is the file's own, not a second document's.
    expect(store.get(scope, 'pic.png')).toBe('v9')
    await source.write(scope, 'pic.png', 'x')
    expect(paramsOf(request, 'fs.write')).toMatchObject({
      precondition: { kind: 'version', version: 'v9' },
    })
  })

  it('passes a stale-precondition failure through and records nothing', async () => {
    const store = new MemoryObservationStore()
    const stale = Object.assign(new Error('stale version'), {
      code: 'precondition_failed',
      data: { reason: 'stale_version' },
    })
    const { port } = makeRpc(() => {
      throw stale
    })
    const source = fsSource(port, undefined, store)

    await expect(source.write(scope, 'a.ts', 'x')).rejects.toBe(stale)
    expect(store.get(scope, 'a.ts')).toBeUndefined()
  })
})
