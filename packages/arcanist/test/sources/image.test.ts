import { IMAGE_CHUNK_BYTES } from 'sigil'
import { describe, expect, it } from 'vitest'

import { imagePort } from '#arcanist/sources/image'

import type { ImageMediaType, RequestEvent } from 'sigil'

import type { Scope } from '#arcanist/domain/scope'
import type { ImagePort, RpcPort } from '#arcanist/ports/types'
import type { ImageAttachmentStore } from '#arcanist/sources/image'

/** One 2x2 PNG; its bytes are irrelevant to the port, which never decodes them. */
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAFElEQVR42mP4z8DwHwyBNBAw/AcAR8oI+FuapL4AAAAASUVORK5CYII=',
  'base64',
)

const scope: Scope = { node: 'alpha', workspace: 'proj' }

/** One `fs.image` metadata answer for the bytes a script announced. */
function metadata(path: string, bytes: number, chunks: number, mediaType = 'image/png') {
  return { path, media_type: mediaType, bytes, chunks, version: 'v1', workspace: 'proj' }
}

/** Ordered image fragments for one request id, as a node sends them. */
function fragments(id: string, data: Uint8Array): readonly RequestEvent[] {
  const events: RequestEvent[] = []
  for (let at = 0; at < data.length; at += IMAGE_CHUNK_BYTES) {
    events.push({
      type: 'event',
      id,
      stream: 'image',
      seq: events.length,
      data: Buffer.from(data.subarray(at, at + IMAGE_CHUNK_BYTES)).toString('base64'),
    })
  }
  return events
}

/** One RPC face that replays a fixed stream and answers with the given result. */
function scriptedRpc(
  stream: (id: string) => readonly RequestEvent[],
  result: unknown,
): { rpc: RpcPort; calls: Array<{ method: string; params: unknown; deadlineMs: number }> } {
  const calls: Array<{ method: string; params: unknown; deadlineMs: number }> = []
  const rpc: RpcPort = {
    async request<Result>(
      _node: string,
      method: string,
      params: unknown,
      options: {
        readonly deadlineMs?: number
        readonly onEvent?: (event: unknown) => void
      } = {},
    ): Promise<Result> {
      const id = `req-${calls.length + 1}`
      calls.push({ method, params, deadlineMs: options.deadlineMs ?? 0 })
      for (const event of stream(id)) options.onEvent?.(event)
      return result as Result
    },
  }
  return { rpc, calls }
}

/** One deployment store that records what it was asked to save. */
function fakeStore(limits: Partial<ImageAttachmentStore['imageLimits']> = {}): {
  store: ImageAttachmentStore
  saved: Array<{ data: Uint8Array; mediaType: ImageMediaType; name?: string }>
  fail: (error: unknown) => void
} {
  const saved: Array<{ data: Uint8Array; mediaType: ImageMediaType; name?: string }> = []
  let failure: unknown
  const store: ImageAttachmentStore = {
    imageLimits: {
      maxImageBytes: 8 * 1024 * 1024,
      maxMessageImageBytes: 8 * 1024 * 1024,
      maxImageDimension: 8192,
      maxImagePixels: 4096 * 4096,
      mediaTypes: ['image/png', 'image/jpeg', 'image/webp', 'image/gif'],
      ...limits,
    },
    async saveImage(input) {
      if (failure !== undefined) throw failure
      saved.push(input)
      return {
        attachmentId: 'att-1',
        mediaType: input.mediaType,
        bytes: input.data.length,
        width: 2,
        height: 2,
      }
    },
  }
  return {
    store,
    saved,
    fail: (error) => {
      failure = error
    },
  }
}

/** Build one port over a scripted RPC face and an optional store. */
function build(options: { rpc?: RpcPort; store?: ImageAttachmentStore | undefined }): ImagePort {
  if (options.rpc === undefined) throw new Error('the image test needs an RPC face')
  return imagePort({
    rpc: options.rpc,
    ...(options.store === undefined ? {} : { store: options.store }),
  })
}

/**
 * The image branch of `read`, as this deployment completes it.
 *
 * Two properties matter and neither is visible from the core's own tests: the
 * wire stream is validated rather than trusted, and the bytes reach the
 * deployment's attachment store exactly once, in order, before any reference is
 * handed back. The fake link below speaks the real frame contract — ordered
 * base64 `event` frames followed by one metadata response — and the fake store
 * records what it was asked to save, so a reassembly bug shows up as the wrong
 * bytes rather than as a plausible reference.
 */
describe('image port', () => {
  it('streams one image, saves its bytes once, and returns the store reference', async () => {
    const { rpc, calls } = scriptedRpc(
      (id) => fragments(id, PNG),
      metadata('/home/zero/pic.png', PNG.length, 1),
    )
    const { store, saved } = fakeStore()

    const read = await build({ rpc, store }).read(scope, 'pic.png')

    expect(read).toEqual({
      path: '/home/zero/pic.png',
      image: {
        attachmentId: 'att-1',
        mediaType: 'image/png',
        bytes: PNG.length,
        width: 2,
        height: 2,
      },
    })
    expect(calls).toEqual([
      { method: 'fs.image', params: { path: 'pic.png', workspace: 'proj' }, deadlineMs: 60_000 },
    ])
    expect(saved).toHaveLength(1)
    expect(saved[0]?.mediaType).toBe('image/png')
    expect(saved[0]?.name).toBe('pic.png')
    expect(Buffer.from(saved[0]?.data ?? []).equals(PNG)).toBe(true)
  })

  it('reassembles multi-fragment streams in arrival order', async () => {
    const data = new Uint8Array(IMAGE_CHUNK_BYTES + 10)
    data.fill(0xab, 0, IMAGE_CHUNK_BYTES)
    data.fill(0xcd, IMAGE_CHUNK_BYTES)
    const { rpc } = scriptedRpc(
      (id) => fragments(id, data),
      metadata('/home/zero/big.png', data.length, 2),
    )
    const { store, saved } = fakeStore()

    const read = await build({ rpc, store }).read(scope, 'big.png')

    expect(read.image.bytes).toBe(data.length)
    const stored = saved[0]?.data ?? new Uint8Array()
    expect(stored.length).toBe(data.length)
    expect(stored[0]).toBe(0xab)
    expect(stored[IMAGE_CHUNK_BYTES]).toBe(0xcd)
  })

  it('refuses an extension that declares no supported image format without asking the node', async () => {
    const { rpc, calls } = scriptedRpc(() => [], metadata('/home/zero/x.txt', 1, 1))
    const { store, saved } = fakeStore()

    await expect(build({ rpc, store }).read(scope, 'notes.txt')).rejects.toMatchObject({
      code: 'path_invalid',
      message: expect.stringContaining('.txt'),
    })
    expect(calls).toEqual([])
    expect(saved).toEqual([])
  })

  it('refuses before the RPC when no attachment service is mounted', async () => {
    const { rpc, calls } = scriptedRpc(
      (id) => fragments(id, PNG),
      metadata('/p.png', PNG.length, 1),
    )

    await expect(build({ rpc }).read(scope, 'pic.png')).rejects.toMatchObject({
      code: 'path_invalid',
      data: { reason: 'attachments_unavailable' },
    })
    expect(calls).toEqual([])
  })

  it('refuses a media type the deployment policy does not accept', async () => {
    const { rpc, calls } = scriptedRpc(() => [], metadata('/p.gif', 1, 1))
    const { store } = fakeStore({ mediaTypes: ['image/png'] })

    await expect(build({ rpc, store }).read(scope, 'pic.gif')).rejects.toMatchObject({
      code: 'path_invalid',
      data: { reason: 'image_type_not_accepted' },
    })
    expect(calls).toEqual([])
  })

  it('rejects a stream whose fragments are not a gap-free base64 sequence', async () => {
    const { rpc } = scriptedRpc(
      (id) => [
        { type: 'event', id, stream: 'image', seq: 0, data: PNG.toString('base64') },
        { type: 'event', id, stream: 'image', seq: 2, data: PNG.toString('base64') },
      ],
      metadata('/p.png', PNG.length * 2, 2),
    )
    const { store, saved } = fakeStore()

    await expect(build({ rpc, store }).read(scope, 'pic.png')).rejects.toMatchObject({
      code: 'bad_frame',
      message: expect.stringContaining('where 1 was expected'),
    })
    expect(saved).toEqual([])
  })

  it('rejects a fragment that is not canonical padded base64', async () => {
    const { rpc } = scriptedRpc(
      (id) => [{ type: 'event', id, stream: 'image', seq: 0, data: 'abc' }],
      metadata('/p.png', 2, 1),
    )
    const { store } = fakeStore()

    await expect(build({ rpc, store }).read(scope, 'pic.png')).rejects.toMatchObject({
      code: 'bad_frame',
      message: expect.stringContaining('padded standard base64'),
    })
  })

  it('rejects an answer whose media type contradicts the extension', async () => {
    const { rpc } = scriptedRpc(
      (id) => fragments(id, PNG),
      metadata('/p.jpg', PNG.length, 1, 'image/png'),
    )
    const { store } = fakeStore()

    await expect(build({ rpc, store }).read(scope, 'pic.jpg')).rejects.toMatchObject({
      code: 'upstream_error',
      message: expect.stringContaining('image/png'),
    })
  })

  it('refuses an image above the deployment limit before saving it', async () => {
    const { rpc } = scriptedRpc((id) => fragments(id, PNG), metadata('/p.png', PNG.length, 1))
    const { store, saved } = fakeStore({ maxMessageImageBytes: 16 })

    await expect(build({ rpc, store }).read(scope, 'pic.png')).rejects.toMatchObject({
      code: 'path_invalid',
      data: { reason: 'illegal_on_target', detail: 'image_too_large' },
    })
    expect(saved).toEqual([])
  })

  it('maps a store validation failure onto the image failure family', async () => {
    const { rpc } = scriptedRpc((id) => fragments(id, PNG), metadata('/p.png', PNG.length, 1))
    const { store, fail } = fakeStore()
    fail(Object.assign(new Error('bytes are not a PNG'), { code: 'IMAGE_TYPE_MISMATCH' }))

    await expect(build({ rpc, store }).read(scope, 'pic.png')).rejects.toMatchObject({
      code: 'path_invalid',
      message: expect.stringContaining('different image format'),
    })
  })
})
