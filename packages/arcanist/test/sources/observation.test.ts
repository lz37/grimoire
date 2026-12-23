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
          path: 'pic.png',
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
          path: 'pic.png',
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

  it('records an image read under both the requested and node-resolved paths', async () => {
    const store = new MemoryObservationStore()
    const { port, request } = makeRpc(() => ({ path: 'pic.png', version: 'v10' }))
    const source = fsSource(
      port,
      {
        read: async () => ({
          path: 'pic.png',
          image: { attachmentId: 'att_3', mediaType: 'image/png', bytes: 8, width: 2, height: 2 },
          version: 'v9',
        }),
      },
      store,
    )

    await source.read(scope, 'links/pic.png', { mode: 'img' })

    expect(store.get(scope, 'links/pic.png')).toBe('v9')
    expect(store.get(scope, 'pic.png')).toBe('v9')
    await source.write(scope, 'links/pic.png', 'x')
    expect(paramsOf(request, 'fs.write')).toMatchObject({
      precondition: { kind: 'version', version: 'v9' },
    })
  })

  it('sends observed for a blind edit', async () => {
    const { port, request } = makeRpc(() => ({ path: 'a.ts', version: 'v2' }))
    const source = fsSource(port, undefined, new MemoryObservationStore())

    await source.edit(scope, 'a.ts', { oldString: 'x', newString: 'y', replaceAll: false })

    expect(paramsOf(request, 'fs.edit')).toMatchObject({
      precondition: { kind: 'observed' },
    })
  })

  it('records the requested and node-resolved paths and keeps each spelling guard', async () => {
    const store = new MemoryObservationStore()
    const { port, request } = makeRpc((method) => {
      if (method === 'fs.stat') return { kind: 'file' }
      if (method === 'fs.read') {
        return {
          path: 'src/a.ts',
          text: '1:one',
          first_line: 1,
          last_line: 1,
          total_lines: 1,
          truncated: false,
          version: 'v1',
          resolved_as: 'literal',
        }
      }
      return { path: 'src/a.ts', version: 'v2' }
    })
    const source = fsSource(port, undefined, store)

    // The request was spelled with a leading `./`, while the node resolved it
    // to the workspace-relative path it also names in the answer.
    await source.read(scope, './src/a.ts', { mode: 'text' })
    expect(store.get(scope, './src/a.ts')).toBe('v1')
    expect(store.get(scope, 'src/a.ts')).toBe('v1')
    await source.write(scope, 'src/a.ts', 'two')
    expect(paramsOf(request, 'fs.write')).toMatchObject({
      precondition: { kind: 'version', version: 'v1' },
    })
    expect(store.get(scope, 'src/a.ts')).toBe('v2')
    expect(store.get(scope, './src/a.ts')).toBe('v1')

    // The write refreshed the resolved spelling, not the earlier one. Keeping
    // that older guard is conservative: the edit names the version it read
    // under that spelling instead of falling back to `observed`.
    await source.edit(scope, './src/a.ts', {
      oldString: 'two',
      newString: 'three',
      replaceAll: false,
    })
    expect(paramsOf(request, 'fs.edit')).toMatchObject({
      precondition: { kind: 'version', version: 'v1' },
    })
    expect(store.get(scope, './src/a.ts')).toBe('v2')
    expect(store.get(scope, 'src/a.ts')).toBe('v2')
  })

  it('sends observed for a spelling it has no local observation for', async () => {
    const store = new MemoryObservationStore()
    const { port, request } = makeRpc((method) => {
      if (method === 'fs.stat') return { kind: 'file' }
      if (method === 'fs.read') {
        return {
          path: 'src/a.ts',
          text: '1:one',
          first_line: 1,
          last_line: 1,
          total_lines: 1,
          truncated: false,
          version: 'v1',
          resolved_as: 'literal',
        }
      }
      return { path: 'src/a.ts', version: 'v2' }
    })
    const source = fsSource(port, undefined, store)

    await source.read(scope, 'src/a.ts', { mode: 'text' })
    await source.edit(scope, './src/a.ts', {
      oldString: 'one',
      newString: 'two',
      replaceAll: false,
    })
    expect(paramsOf(request, 'fs.edit')).toMatchObject({
      precondition: { kind: 'observed' },
    })
  })

  it('keeps the requested guard when a symlink is retargeted to another observed file', async () => {
    const nodeScope = { node: 'dev' }
    const store = new MemoryObservationStore()
    const { port, request } = makeRpc((method, params) => {
      if (method === 'fs.stat') return { kind: 'file' }
      if (method === 'fs.read') {
        const called = params as Record<string, unknown>
        return {
          path: called.path === '/tmp/b' ? '/tmp/b' : '/tmp/a',
          text: '1:x',
          first_line: 1,
          last_line: 1,
          total_lines: 1,
          truncated: false,
          version: called.path === '/tmp/b' ? 'v-b' : 'v-a',
          resolved_as: 'literal',
        }
      }
      return { path: '/tmp/b', version: 'v-next' }
    })
    const source = fsSource(port, undefined, store)

    await source.read(nodeScope, '/tmp/b', { mode: 'text' })
    await source.read(nodeScope, '/tmp/link', { mode: 'text' })
    expect(store.get(nodeScope, '/tmp/b')).toBe('v-b')
    expect(store.get(nodeScope, '/tmp/a')).toBe('v-a')
    expect(store.get(nodeScope, '/tmp/link')).toBe('v-a')

    // The link now points at B, which this connection read earlier. The write
    // through the link must still send A's version under the link spelling, so
    // the node refuses a stale target instead of borrowing B's observation.
    await source.write(nodeScope, '/tmp/link', 'overwrite')
    expect(paramsOf(request, 'fs.write')).toMatchObject({
      path: '/tmp/link',
      precondition: { kind: 'version', version: 'v-a' },
    })
  })

  it('turns every deleted path into an absent guard and keeps failed paths observed', async () => {
    const store = new MemoryObservationStore()
    const { port, request } = makeRpc((method) => {
      if (method === 'fs.stat') return { kind: 'file' }
      if (method === 'fs.read') {
        const called = request.mock.calls.at(-1)?.[2] as Record<string, unknown>
        return {
          path: String(called.path),
          text: '1:x',
          first_line: 1,
          last_line: 1,
          total_lines: 1,
          truncated: false,
          version: `v-${String(called.path)}`,
          resolved_as: 'literal',
        }
      }
      if (method === 'fs.delete') {
        return {
          path: 'dir',
          count: 2,
          deleted: [
            { path: 'dir/a.ts', kind: 'file' },
            { path: 'dir/sub/b.ts', kind: 'file' },
          ],
          failed: [
            { path: 'dir/keep.ts', reason: 'permission denied' },
            { path: 'dir', reason: 'not empty' },
          ],
        }
      }
      return { path: 'out', version: 'v-next' }
    })
    const source = fsSource(port, undefined, store)

    for (const path of ['dir', 'dir/a.ts', 'dir/sub/b.ts', 'dir/keep.ts']) {
      await source.read(scope, path, { mode: 'text' })
    }
    await source.delete(scope, 'dir', true)

    expect(store.get(scope, 'dir')).toBe('v-dir')
    expect(store.get(scope, 'dir/a.ts')).toBeNull()
    expect(store.get(scope, 'dir/sub/b.ts')).toBeNull()
    expect(store.get(scope, 'dir/keep.ts')).toBe('v-dir/keep.ts')

    await source.write(scope, 'dir/a.ts', 'again')
    expect(paramsOf(request, 'fs.write')).toMatchObject({
      path: 'dir/a.ts',
      precondition: { kind: 'absent' },
    })
    await source.edit(scope, 'dir/sub/b.ts', { oldString: 'x', newString: 'y', replaceAll: false })
    expect(paramsOf(request, 'fs.edit')).toMatchObject({
      path: 'dir/sub/b.ts',
      precondition: { kind: 'absent' },
    })
    await source.write(scope, 'dir/keep.ts', 'kept')
    const lastWrite = request.mock.calls.findLast(([, method]) => method === 'fs.write')
    expect(lastWrite?.[2]).toMatchObject({
      path: 'dir/keep.ts',
      precondition: { kind: 'version', version: 'v-dir/keep.ts' },
    })
  })

  it('clears the requested spelling alongside the removed resolved path', async () => {
    const store = new MemoryObservationStore()
    const { port, request } = makeRpc((method) => {
      if (method === 'fs.stat') return { kind: 'file' }
      if (method === 'fs.read') {
        return {
          path: 'recreate.txt',
          text: '1:old',
          first_line: 1,
          last_line: 1,
          total_lines: 1,
          truncated: false,
          version: 'v1',
          resolved_as: 'literal',
        }
      }
      if (method === 'fs.delete') {
        return {
          path: 'recreate.txt',
          count: 1,
          deleted: [{ path: 'recreate.txt', kind: 'file' }],
          failed: [],
        }
      }
      return { path: 'recreate.txt', version: 'v2' }
    })
    const source = fsSource(port, undefined, store)

    await source.read(scope, './recreate.txt', { mode: 'text' })
    expect(store.get(scope, './recreate.txt')).toBe('v1')
    expect(store.get(scope, 'recreate.txt')).toBe('v1')
    await source.delete(scope, './recreate.txt', false)

    expect(store.get(scope, './recreate.txt')).toBeNull()
    expect(store.get(scope, 'recreate.txt')).toBeNull()
    await source.write(scope, './recreate.txt', 'again')
    expect(paramsOf(request, 'fs.write')).toMatchObject({
      path: './recreate.txt',
      precondition: { kind: 'absent' },
    })
  })

  it('deleting a symlink leaves its target observation intact', async () => {
    const nodeScope = { node: 'dev' }
    const store = new MemoryObservationStore()
    const { port, request } = makeRpc((method, params) => {
      if (method === 'fs.stat') return { kind: 'file' }
      if (method === 'fs.read') {
        const called = params as Record<string, unknown>
        return {
          path: called.path === '/tmp/link' ? '/tmp/a.txt' : String(called.path),
          text: '1:x',
          first_line: 1,
          last_line: 1,
          total_lines: 1,
          truncated: false,
          version: 'v-a',
          resolved_as: 'literal',
        }
      }
      if (method === 'fs.delete') {
        return {
          path: '/tmp/link',
          count: 1,
          deleted: [{ path: '/tmp/link', kind: 'link' }],
          failed: [],
        }
      }
      return { path: '/tmp/a.txt', version: 'v-b' }
    })
    const source = fsSource(port, undefined, store)

    await source.read(nodeScope, '/tmp/link', { mode: 'text' })
    expect(store.get(nodeScope, '/tmp/link')).toBe('v-a')
    expect(store.get(nodeScope, '/tmp/a.txt')).toBe('v-a')
    await source.delete(nodeScope, '/tmp/link', false)

    expect(store.get(nodeScope, '/tmp/link')).toBeNull()
    expect(store.get(nodeScope, '/tmp/a.txt')).toBe('v-a')
    await source.write(nodeScope, '/tmp/a.txt', 'still-here')
    expect(paramsOf(request, 'fs.write')).toMatchObject({
      path: '/tmp/a.txt',
      precondition: { kind: 'version', version: 'v-a' },
    })
  })

  it('keeps the prior observation when a stale mutation is refused', async () => {
    const store = new MemoryObservationStore()
    const stale = Object.assign(new Error('stale version'), {
      code: 'precondition_failed',
      data: { reason: 'stale_version' },
    })
    const { port, request } = makeRpc((method) => {
      if (method === 'fs.stat') return { kind: 'file' }
      if (method === 'fs.read') {
        return {
          path: 'a.ts',
          text: '1:one',
          first_line: 1,
          last_line: 1,
          total_lines: 1,
          truncated: false,
          version: 'v1',
          resolved_as: 'literal',
        }
      }
      if (method === 'fs.write') return { path: 'a.ts', version: 'v2' }
      throw stale
    })
    const source = fsSource(port, undefined, store)

    await source.read(scope, 'a.ts', { mode: 'text' })
    await source.write(scope, 'a.ts', 'x')
    await expect(
      source.edit(scope, 'a.ts', { oldString: 'x', newString: 'y', replaceAll: false }),
    ).rejects.toBe(stale)

    expect(store.get(scope, 'a.ts')).toBe('v2')
    await expect(
      source.edit(scope, 'a.ts', { oldString: 'x', newString: 'y', replaceAll: false }),
    ).rejects.toBe(stale)
    expect(paramsOf(request, 'fs.edit')).toMatchObject({
      precondition: { kind: 'version', version: 'v2' },
    })
  })

  it('shares one observation store across callers, matching the node link', async () => {
    const store = new MemoryObservationStore()
    const { port, request } = makeRpc((method) => {
      if (method === 'fs.stat') return { kind: 'file' }
      if (method === 'fs.read') {
        return {
          path: 'a.ts',
          text: '1:one',
          first_line: 1,
          last_line: 1,
          total_lines: 1,
          truncated: false,
          version: 'v1',
          resolved_as: 'literal',
        }
      }
      return { path: 'a.ts', version: 'v2' }
    })
    const call = (agentId: string) => ({
      agentId,
      signal: new AbortController().signal,
      log: () => {},
    })
    const first = fsSource(port, undefined, store, call('agent-a'))
    const second = fsSource(port, undefined, store, call('agent-b'))

    await first.read(scope, 'a.ts', { mode: 'text' })
    await second.edit(scope, 'a.ts', { oldString: 'one', newString: 'two', replaceAll: false })

    // Observations are per process/link, not per Agent: the node's Watch is
    // shared by every Agent on one connection and this store mirrors that.
    expect(paramsOf(request, 'fs.edit')).toMatchObject({
      precondition: { kind: 'version', version: 'v1' },
    })
  })

  it('passes failed calls through without recording paths from error data', async () => {
    const store = new MemoryObservationStore()
    const stale = Object.assign(new Error('stale version'), {
      code: 'precondition_failed',
      data: { reason: 'stale_version', path: '/tmp/canonical.ts', version: 'v-forged' },
    })
    const { port } = makeRpc((method) => {
      if (method === 'fs.stat') return { kind: 'file' }
      throw stale
    })
    const source = fsSource(port, undefined, store)

    await expect(source.read(scope, '/tmp/link.ts', { mode: 'text' })).rejects.toBe(stale)
    await expect(source.write(scope, 'a.ts', 'x')).rejects.toBe(stale)
    await expect(
      source.edit(scope, 'a.ts', { oldString: 'x', newString: 'y', replaceAll: false }),
    ).rejects.toBe(stale)
    await expect(source.delete(scope, 'a.ts', false)).rejects.toBe(stale)

    expect(store.get(scope, '/tmp/link.ts')).toBeUndefined()
    expect(store.get(scope, '/tmp/canonical.ts')).toBeUndefined()
    expect(store.get(scope, 'a.ts')).toBeUndefined()
  })
})
