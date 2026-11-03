/**
 * The remote image read, as `read ...:img`, as the model and the host see it.
 *
 * The node here is a stub link that streams whatever fragments a test hands it,
 * so every assertion is about the contract at the seam: which request is sent
 * before any bytes move, how fragments are validated while they arrive, when
 * bytes reach the attachment store, and what the host observes afterwards. The
 * refusals are the other half: an unsupported extension, a missing attachment
 * service, a deployment that rejects the media type, a text-only model, a file
 * above the deployment's message limit, or a chunking that is not the protocol's
 * all fail without storing or observing anything.
 *
 * Every call names the merged selector explicitly, so these tests exercise the
 * selector split that routes `read` to the image branch rather than the text
 * branch.
 */
import { describe, expect, it } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import type { ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools'
import { SigilError, type LinkRequestOptions, NodeRegistry, IMAGE_CHUNK_BYTES } from 'sigil'
import type { GrantTable } from '#src/grant'
import {
  formatImageReadOutput,
  IMAGE_REASON_ATTACHMENTS_UNAVAILABLE,
  IMAGE_REASON_INPUT_UNSUPPORTED,
  IMAGE_REASON_TYPE_NOT_ACCEPTED,
  type ImageAttachmentStore,
  type ImageRouteResolver,
  type SavedImage,
} from '#src/tools/read/resources/image'
import { createReadTool } from '#src/tools/read/tool'
import type { ImageReadValue } from '#src/tools/read/types'
import type { RemoteLink } from '#src/tools/remote'

/** One fragment the stub node sends on the request's own id. */
interface StreamFragment {
  readonly seq: number
  readonly data: string
  readonly stream?: string
  readonly lost?: boolean
}

/** What the stub node does with one `fs.image` request. */
interface ImageReply {
  readonly fragments?: readonly StreamFragment[]
  readonly result?: unknown
  readonly error?: Error
}

/** One recorded request. */
interface Call {
  readonly method: string
  readonly params: Record<string, unknown>
  readonly deadlineMs: number
  readonly agent: string | undefined
  readonly events: boolean
  /** Roots the caller's grant resolved to on this node. */
  readonly grantRoots?: readonly string[]
}

/** The plane one test runs against. */
interface Plane {
  readonly tool: ToolDefinition
  readonly calls: Call[]
  readonly saved: Array<{
    readonly data: Uint8Array
    readonly mediaType: string
    readonly name?: string
  }>
  readonly observed: Array<{ readonly event: string; readonly args: readonly unknown[] }>
}

/** The default image policy a deployment would mount, with any test overrides. */
function imageLimits(
  overrides: Partial<ImageAttachmentStore['imageLimits']> = {},
): ImageAttachmentStore['imageLimits'] {
  return {
    maxImageBytes: 8 * 1024 * 1024,
    maxMessageImageBytes: 8 * 1024 * 1024,
    maxImageDimension: 8192,
    maxImagePixels: 64_000_000,
    mediaTypes: ['image/png', 'image/jpeg', 'image/webp', 'image/gif'],
    ...overrides,
  }
}

/** A store that records what it was asked to save and answers with a fixed ref. */
function stubStore(
  saved: Plane['saved'],
  options: {
    readonly limits?: Partial<ImageAttachmentStore['imageLimits']>
    readonly fail?: Error
  } = {},
): ImageAttachmentStore {
  return {
    imageLimits: imageLimits(options.limits),
    async saveImage(input) {
      if (options.fail !== undefined) throw options.fail
      saved.push({ data: input.data, mediaType: input.mediaType, name: input.name })
      const ref: SavedImage = {
        attachmentId: 'att-1',
        mediaType: input.mediaType,
        bytes: input.data.length,
        width: 2,
        height: 3,
        ...(input.name === undefined ? {} : { name: input.name }),
      }
      return ref
    },
  }
}

/** An `llm` service whose route declares exactly these input modalities. */
function stubLlm(modalities: readonly string[]): ImageRouteResolver {
  return {
    async resolveModelInfo() {
      return { inputModalities: modalities }
    },
  }
}

/** One execution naming an image-capable route. */
const EXEC = {
  signal: new AbortController().signal,
  agent: {
    id: 'agent-1',
    session: { requestHeader: () => ({ config: { provider: 'test', model: 'vision' } }) },
    options: {},
  },
} as unknown as ToolRunContext

/**
 * Build one plane over one online node.
 * @param reply - what the stub node answers.
 * @param options - services the deployment mounts; omitted entries are absent.
 */
function plane(
  reply: (params: Record<string, unknown>) => ImageReply,
  options: {
    readonly store?: ImageAttachmentStore | null
    readonly llm?: ImageRouteResolver | null
    readonly grants?: GrantTable
  } = {},
): Plane {
  const registry = new NodeRegistry()
  registry.admit(
    {
      node_id: 'node-1',
      name: 'alpha',
      os: 'linux',
      arch: 'x86_64',
      capabilities: [],
      shells: {},
      description: '',
    },
    new Date('2026-10-30T00:00:00.000Z'),
  )
  const saved: Plane['saved'] = []
  const store = options.store === undefined ? stubStore(saved) : (options.store ?? undefined)
  const llm = options.llm === undefined ? stubLlm(['text', 'image']) : (options.llm ?? undefined)
  const services = new Map<string, unknown>()
  if (store !== undefined) services.set('attachments', store)
  if (llm !== undefined) services.set('llm', llm)

  const observed: Array<{ event: string; args: readonly unknown[] }> = []
  const ctx = {
    get: (name: string) => services.get(name),
    emit: (event: string, ...args: unknown[]) => {
      observed.push({ event, args })
    },
  } as unknown as Context

  const calls: Call[] = []
  const link: RemoteLink = {
    async request<Result>(
      method: string,
      params: unknown,
      requestOptions: LinkRequestOptions,
    ): Promise<Result> {
      const record =
        typeof params === 'object' && params !== null ? (params as Record<string, unknown>) : {}
      calls.push({
        method,
        params: record,
        deadlineMs: requestOptions.deadlineMs,
        agent: requestOptions.agent,
        events: requestOptions.onEvent !== undefined,
        grantRoots: requestOptions.grantRoots,
      })
      const answer = reply(record)
      for (const fragment of answer.fragments ?? []) {
        requestOptions.onEvent?.({
          type: 'event',
          id: 'request-1',
          stream: fragment.stream ?? 'image',
          seq: fragment.seq,
          data: fragment.data,
          ...(fragment.lost === true ? { lost: true } : {}),
        })
      }
      if (answer.error !== undefined) throw answer.error
      return answer.result as Result
    },
  }

  return {
    tool: createReadTool({
      registry,
      linkFor: (nodeId) => (nodeId === 'node-1' ? link : undefined),
      grants: options.grants ?? GRANT,
      ctx,
    }),
    calls,
    saved,
    observed,
  }
}

/**
 * One image address: the same resource path the old image tool took, with the
 * merged `read` tool's explicit selector. The selector is appended here rather
 * than hidden inside the tool so each call still states its mode.
 * @param path - a `res://fs` resource address.
 * @returns the address with the image selector.
 */
function imagePath(path: string): string {
  return `${path}:img`
}

/** One successful `fs.image` result for assembled bytes. */
function imageResult(path: string, mediaType: string, bytes: number, chunks: number): unknown {
  return { path, media_type: mediaType, bytes, chunks, version: 'v1' }
}

/** The broad grant these tests run under: the one node they connect, rooted at `/`. */
const GRANT: GrantTable = { default: { nodes: [{ name: 'alpha', roots: ['/'] }] } }

/** Base64 of one byte slice, in the padded standard alphabet the node uses. */
function base64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64')
}

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01])

/**
 * One `fs.image` answer that streams `data` exactly as the protocol chunks it:
 * full `IMAGE_CHUNK_BYTES` fragments with only the last one shorter.
 * @param data - the file bytes to send.
 * @param path - the resolved path the result names.
 * @param mediaType - the media type the result declares.
 * @returns fragments plus the result that announces them.
 */
function chunkedReply(data: Uint8Array, path: string, mediaType: string): ImageReply {
  const fragments: StreamFragment[] = []
  for (let offset = 0; offset < data.length; offset += IMAGE_CHUNK_BYTES) {
    fragments.push({
      seq: fragments.length,
      data: base64(data.subarray(offset, offset + IMAGE_CHUNK_BYTES)),
    })
  }
  return {
    fragments,
    result: imageResult(path, mediaType, data.length, fragments.length),
  }
}

/** The `fs/observed` records a plane received. */
function observations(
  bus: Plane,
): Array<{ target: Record<string, unknown>; observation: unknown }> {
  return bus.observed
    .filter((entry) => entry.event === 'fs/observed')
    .map((entry) => ({
      target: entry.args[0] as Record<string, unknown>,
      observation: entry.args[1],
    }))
}

describe('remote image reads', () => {
  it('streams the image, stores it once, and emits one present observation', async () => {
    const bus = plane(() => ({
      fragments: [{ seq: 0, data: base64(PNG) }],
      result: imageResult('/home/zero/shot.png', 'image/png', PNG.length, 1),
    }))

    const value = (await bus.tool.execute(
      { file_path: imagePath('res://fs/alpha/abs/home/zero/shot.png') },
      EXEC,
    )) as ImageReadValue

    expect(bus.calls).toHaveLength(1)
    const [call] = bus.calls
    expect(call?.method).toBe('fs.image')
    expect(call?.params).toEqual({ path: '/home/zero/shot.png' })
    expect(call?.deadlineMs).toBe(60_000)
    expect(call?.agent).toBe('agent-1')
    expect(call?.events).toBe(true)
    // The node canonicalizes the path; this side can only state the roots.
    expect(call?.grantRoots).toEqual(['/'])

    expect(bus.saved).toHaveLength(1)
    expect(bus.saved[0]?.mediaType).toBe('image/png')
    expect(bus.saved[0]?.name).toBe('shot.png')
    expect([...(bus.saved[0]?.data ?? [])]).toEqual([...PNG])

    expect(value).toEqual({
      path: '/home/zero/shot.png',
      image: {
        attachmentId: 'att-1',
        mediaType: 'image/png',
        bytes: PNG.length,
        width: 2,
        height: 3,
        name: 'shot.png',
      },
    })

    const blocks = bus.tool.output.render(
      { file_path: imagePath('res://fs/alpha/abs/home/zero/shot.png') },
      value as never,
    )
    expect(blocks[0]).toEqual({
      type: 'text',
      text: formatImageReadOutput('/home/zero/shot.png', value.image),
    })
    expect(blocks[1]).toMatchObject({ type: 'image', attachment: { attachmentId: 'att-1' } })

    const observed = observations(bus)
    expect(observed).toHaveLength(1)
    expect(observed[0]?.observation).toEqual({ kind: 'present', version: 'v1' })
    expect(observed[0]?.target).toMatchObject({
      targetKey: JSON.stringify(['node-1', '/home/zero/shot.png']),
      displayPath: 'res://fs/alpha/abs/home/zero/shot.png',
    })
  })

  it('sends the workspace-relative path with its workspace', async () => {
    const bus = plane(() => ({
      fragments: [{ seq: 0, data: base64(PNG) }],
      result: imageResult('img/a.webp', 'image/webp', PNG.length, 1),
    }))
    await bus.tool.execute({ file_path: imagePath('res://fs/alpha/ws/proj/img/a.webp') }, EXEC)
    expect(bus.calls[0]?.params).toEqual({ path: 'img/a.webp', workspace: 'proj' })
  })

  it('accepts an extension-less path by the media type the node detected', async () => {
    const bus = plane(() => ({
      fragments: [{ seq: 0, data: base64(PNG) }],
      result: imageResult('/home/zero/photo', 'image/gif', PNG.length, 1),
    }))
    await bus.tool.execute({ file_path: imagePath('res://fs/alpha/abs/home/zero/photo') }, EXEC)
    expect(bus.saved[0]?.mediaType).toBe('image/gif')
  })

  it('refuses an unsupported extension before any request', async () => {
    const bus = plane(() => ({ result: imageResult('/home/zero/x.bmp', 'image/png', 0, 0) }))
    await expect(
      bus.tool.execute({ file_path: imagePath('res://fs/alpha/abs/home/zero/x.bmp') }, EXEC),
    ).rejects.toMatchObject({ code: 'path_invalid' })
    expect(bus.calls).toHaveLength(0)
    expect(bus.saved).toHaveLength(0)
  })

  it('refuses a node media type that contradicts the extension', async () => {
    const bus = plane(() => ({
      fragments: [{ seq: 0, data: base64(PNG) }],
      result: imageResult('/home/zero/x.jpg', 'image/png', PNG.length, 1),
    }))
    await expect(
      bus.tool.execute({ file_path: imagePath('res://fs/alpha/abs/home/zero/x.jpg') }, EXEC),
    ).rejects.toMatchObject({ code: 'upstream_error' })
    expect(bus.saved).toHaveLength(0)
    expect(observations(bus)).toHaveLength(0)
  })

  it('maps an attachment decode mismatch without observing the file', async () => {
    const failure = Object.assign(new Error('declared JPEG but decoded PNG'), {
      code: 'IMAGE_TYPE_MISMATCH',
    })
    const bus = plane(
      () => ({
        fragments: [{ seq: 0, data: base64(PNG) }],
        result: imageResult('/home/zero/x.jpg', 'image/jpeg', PNG.length, 1),
      }),
      { store: stubStore([], { fail: failure }) },
    )
    await expect(
      bus.tool.execute({ file_path: imagePath('res://fs/alpha/abs/home/zero/x.jpg') }, EXEC),
    ).rejects.toMatchObject({ code: 'path_invalid' })
    expect(bus.saved).toHaveLength(0)
    expect(observations(bus)).toHaveLength(0)
  })
})

describe('image stream validation', () => {
  const path = 'res://fs/alpha/abs/home/zero/shot.png'
  const params = { path: '/home/zero/shot.png' }

  it('refuses a sequence gap', async () => {
    const bus = plane(() => ({
      fragments: [
        { seq: 0, data: base64(PNG.subarray(0, 4)) },
        { seq: 2, data: base64(PNG.subarray(4)) },
      ],
      result: imageResult(params.path, 'image/png', PNG.length, 2),
    }))
    await expect(bus.tool.execute({ file_path: imagePath(path) }, EXEC)).rejects.toMatchObject({
      code: 'bad_frame',
    })
    expect(bus.saved).toHaveLength(0)
  })

  it('refuses base64 that is not the padded standard alphabet', async () => {
    const unpadded = base64(PNG.subarray(0, 5)).replace(/=+$/u, '')
    const bus = plane(() => ({
      fragments: [{ seq: 0, data: unpadded }],
      result: imageResult(params.path, 'image/png', 5, 1),
    }))
    await expect(bus.tool.execute({ file_path: imagePath(path) }, EXEC)).rejects.toMatchObject({
      code: 'bad_frame',
    })
    expect(bus.saved).toHaveLength(0)
  })

  it('refuses a fragment the node marked lost', async () => {
    const bus = plane(() => ({
      fragments: [{ seq: 0, data: base64(PNG), lost: true }],
      result: imageResult(params.path, 'image/png', PNG.length, 1),
    }))
    await expect(bus.tool.execute({ file_path: imagePath(path) }, EXEC)).rejects.toMatchObject({
      code: 'bad_frame',
    })
    expect(bus.saved).toHaveLength(0)
  })

  it('refuses an announcement that disagrees with the stream', async () => {
    // Two protocol chunks announced, only the first one sent: the arithmetic is
    // right, so the disagreement is with what actually arrived.
    const file = new Uint8Array(IMAGE_CHUNK_BYTES + 4)
    const chunks = plane(() => ({
      fragments: [{ seq: 0, data: base64(file.subarray(0, IMAGE_CHUNK_BYTES)) }],
      result: imageResult(params.path, 'image/png', file.length, 2),
    }))
    await expect(chunks.tool.execute({ file_path: imagePath(path) }, EXEC)).rejects.toMatchObject({
      code: 'bad_frame',
    })

    const bytes = plane(() => ({
      fragments: [{ seq: 0, data: base64(PNG) }],
      result: imageResult(params.path, 'image/png', PNG.length + 1, 1),
    }))
    await expect(bytes.tool.execute({ file_path: imagePath(path) }, EXEC)).rejects.toMatchObject({
      code: 'bad_frame',
    })
  })

  it('refuses a fragment larger than the protocol chunk size', async () => {
    const oversized = new Uint8Array(IMAGE_CHUNK_BYTES + 1)
    const bus = plane(() => ({
      fragments: [{ seq: 0, data: base64(oversized) }],
      result: imageResult(params.path, 'image/png', oversized.length, 2),
    }))
    await expect(bus.tool.execute({ file_path: imagePath(path) }, EXEC)).rejects.toMatchObject({
      code: 'bad_frame',
    })
    expect(bus.saved).toHaveLength(0)
  })

  it('refuses an event on another stream', async () => {
    const bus = plane(() => ({
      fragments: [{ seq: 0, data: base64(PNG), stream: 'stdout' }],
      result: imageResult(params.path, 'image/png', PNG.length, 1),
    }))
    await expect(bus.tool.execute({ file_path: imagePath(path) }, EXEC)).rejects.toMatchObject({
      code: 'bad_frame',
    })
  })
})

describe('image chunk contract', () => {
  const path = 'res://fs/alpha/abs/home/zero/shot.png'

  it('accepts the one legal multi-chunk shape and stores every byte', async () => {
    const file = new Uint8Array(IMAGE_CHUNK_BYTES + 4)
    file[0] = 0x89
    file[IMAGE_CHUNK_BYTES] = 0x50
    const bus = plane(() => chunkedReply(file, '/home/zero/shot.png', 'image/png'))

    const value = (await bus.tool.execute({ file_path: imagePath(path) }, EXEC)) as ImageReadValue

    expect(bus.saved).toHaveLength(1)
    expect(bus.saved[0]?.data.length).toBe(file.length)
    expect(bus.saved[0]?.data[0]).toBe(0x89)
    expect(bus.saved[0]?.data[IMAGE_CHUNK_BYTES]).toBe(0x50)
    expect(value.image.bytes).toBe(file.length)
    expect(observations(bus)).toHaveLength(1)
  })

  it('refuses a chunk count that is not the ceiling of bytes over the chunk size', async () => {
    // Two 5-byte fragments for a 10-byte file: every announced number agrees
    // with the others, but the chunking is not the shape the protocol defines,
    // so a node cannot split one file into as many frames as it likes.
    const bus = plane(() => ({
      fragments: [
        { seq: 0, data: base64(PNG.subarray(0, 5)) },
        { seq: 1, data: base64(PNG.subarray(5)) },
      ],
      result: imageResult('/home/zero/shot.png', 'image/png', PNG.length, 2),
    }))

    await expect(bus.tool.execute({ file_path: imagePath(path) }, EXEC)).rejects.toMatchObject({
      code: 'upstream_error',
    })
    expect(bus.saved).toHaveLength(0)
    expect(observations(bus)).toHaveLength(0)
  })

  it('refuses a non-final fragment shorter than the chunk size', async () => {
    // Counts and total bytes add up, so only the fragment lengths are wrong.
    const file = new Uint8Array(IMAGE_CHUNK_BYTES + 4)
    const bus = plane(() => ({
      fragments: [
        { seq: 0, data: base64(file.subarray(0, 100)) },
        { seq: 1, data: base64(file.subarray(100)) },
      ],
      result: imageResult('/home/zero/shot.png', 'image/png', file.length, 2),
    }))

    await expect(bus.tool.execute({ file_path: imagePath(path) }, EXEC)).rejects.toMatchObject({
      code: 'bad_frame',
    })
    expect(bus.saved).toHaveLength(0)
    expect(observations(bus)).toHaveLength(0)
  })
})

describe('image message limits', () => {
  const path = 'res://fs/alpha/abs/home/zero/shot.png'

  it('refuses a file above the message limit while it streams', async () => {
    const saved: Plane['saved'] = []
    const store = stubStore(saved, { limits: { maxMessageImageBytes: 64 * 1024 } })
    const bus = plane(
      () => chunkedReply(new Uint8Array(IMAGE_CHUNK_BYTES), '/home/zero/shot.png', 'image/png'),
      { store },
    )

    await expect(bus.tool.execute({ file_path: imagePath(path) }, EXEC)).rejects.toMatchObject({
      code: 'path_invalid',
      message: expect.stringContaining(String(64 * 1024)),
      data: { reason: 'illegal_on_target', detail: 'image_too_large' },
    })
    expect(saved).toHaveLength(0)
    expect(observations(bus)).toHaveLength(0)
  })

  it('refuses a file above the per-image limit as well', async () => {
    const saved: Plane['saved'] = []
    const store = stubStore(saved, { limits: { maxImageBytes: 64 * 1024 } })
    const bus = plane(
      () => chunkedReply(new Uint8Array(IMAGE_CHUNK_BYTES), '/home/zero/shot.png', 'image/png'),
      { store },
    )

    await expect(bus.tool.execute({ file_path: imagePath(path) }, EXEC)).rejects.toMatchObject({
      code: 'path_invalid',
      data: { reason: 'illegal_on_target', detail: 'image_too_large' },
    })
    expect(saved).toHaveLength(0)
    expect(observations(bus)).toHaveLength(0)
  })

  it('accepts a file exactly at the message limit', async () => {
    const saved: Plane['saved'] = []
    const store = stubStore(saved, { limits: { maxMessageImageBytes: PNG.length } })
    const bus = plane(() => chunkedReply(PNG, '/home/zero/shot.png', 'image/png'), { store })

    await bus.tool.execute({ file_path: imagePath(path) }, EXEC)

    expect(saved).toHaveLength(1)
    expect(saved[0]?.data.length).toBe(PNG.length)
  })
})

describe('image capability refusals', () => {
  const path = 'res://fs/alpha/abs/home/zero/shot.png'

  it('refuses before the request when no attachment service is mounted', async () => {
    const bus = plane(() => ({ result: imageResult('/home/zero/shot.png', 'image/png', 0, 0) }), {
      store: null,
    })
    await expect(bus.tool.execute({ file_path: imagePath(path) }, EXEC)).rejects.toMatchObject({
      code: 'path_denied',
      data: { reason: IMAGE_REASON_ATTACHMENTS_UNAVAILABLE },
    })
    expect(bus.calls).toHaveLength(0)
  })

  it('refuses a media type this deployment does not accept', async () => {
    const bus = plane(() => ({ result: imageResult('/home/zero/shot.png', 'image/png', 0, 0) }), {
      store: stubStore([], { limits: { mediaTypes: ['image/jpeg'] } }),
    })
    await expect(bus.tool.execute({ file_path: imagePath(path) }, EXEC)).rejects.toMatchObject({
      code: 'path_denied',
      data: { reason: IMAGE_REASON_TYPE_NOT_ACCEPTED },
    })
    expect(bus.calls).toHaveLength(0)
  })

  it('refuses a detected media type the policy rejects after the stream', async () => {
    const saved: Plane['saved'] = []
    const bus = plane(() => chunkedReply(PNG, '/home/zero/photo', 'image/gif'), {
      store: stubStore(saved, { limits: { mediaTypes: ['image/png'] } }),
    })
    await expect(
      bus.tool.execute({ file_path: imagePath('res://fs/alpha/abs/home/zero/photo') }, EXEC),
    ).rejects.toMatchObject({
      code: 'path_denied',
      data: { reason: IMAGE_REASON_TYPE_NOT_ACCEPTED },
    })
    expect(bus.calls).toHaveLength(1)
    expect(saved).toHaveLength(0)
    expect(observations(bus)).toHaveLength(0)
  })

  it('refuses a route that does not declare image input', async () => {
    const bus = plane(() => ({ result: imageResult('/home/zero/shot.png', 'image/png', 0, 0) }), {
      llm: stubLlm(['text']),
    })
    await expect(bus.tool.execute({ file_path: imagePath(path) }, EXEC)).rejects.toMatchObject({
      code: 'path_denied',
      data: { reason: IMAGE_REASON_INPUT_UNSUPPORTED },
    })
    expect(bus.calls).toHaveLength(0)
  })

  it('refuses when the model route cannot be resolved at all', async () => {
    const bus = plane(() => ({ result: imageResult('/home/zero/shot.png', 'image/png', 0, 0) }), {
      llm: null,
    })
    await expect(bus.tool.execute({ file_path: imagePath(path) }, EXEC)).rejects.toMatchObject({
      code: 'path_denied',
      data: { reason: IMAGE_REASON_INPUT_UNSUPPORTED },
    })
    expect(bus.calls).toHaveLength(0)
  })
})

describe('image failures never store or observe', () => {
  const path = 'res://fs/alpha/abs/home/zero/shot.png'

  it('keeps the node path failure, its code, structured detail, and cause', async () => {
    const nodeFailure = new SigilError('path_invalid', 'not a regular file', {
      data: {
        reason: 'illegal_on_target',
        detail: 'not_a_regular_file',
        path: '/home/zero/shot.png',
      },
    })
    const bus = plane(() => ({ error: nodeFailure }))

    const caught = await bus.tool.execute({ file_path: imagePath(path) }, EXEC).then(
      () => undefined,
      (error: unknown) => error,
    )

    expect(caught).toBeInstanceOf(SigilError)
    const kept = caught as SigilError
    expect(kept.code).toBe('path_invalid')
    expect(kept.message).toBe('alpha: not a regular file')
    expect(kept.data).toEqual({
      reason: 'illegal_on_target',
      detail: 'not_a_regular_file',
      path: '/home/zero/shot.png',
    })
    expect(kept.cause).toBe(nodeFailure)
    expect(bus.saved).toHaveLength(0)
    expect(observations(bus)).toHaveLength(0)
  })

  it('maps a decode mismatch from the store without observing', async () => {
    const mismatch = Object.assign(new Error('mismatch'), { code: 'IMAGE_TYPE_MISMATCH' })
    const bus = plane(
      () => ({
        fragments: [{ seq: 0, data: base64(PNG) }],
        result: imageResult('/home/zero/shot.png', 'image/png', PNG.length, 1),
      }),
      { store: stubStore([], { fail: mismatch }) },
    )
    await expect(bus.tool.execute({ file_path: imagePath(path) }, EXEC)).rejects.toMatchObject({
      code: 'path_invalid',
    })
    expect(observations(bus)).toHaveLength(0)
  })

  it('refuses an ungranted node before any image request', async () => {
    const bus = plane(() => ({ result: imageResult('/home/zero/shot.png', 'image/png', 0, 0) }), {
      grants: {},
    })
    await expect(
      bus.tool.execute({ file_path: imagePath('res://fs/alpha/abs/home/zero/shot.png') }, EXEC),
    ).rejects.toMatchObject({
      code: 'grant_denied',
      data: { node: 'alpha', reason: 'no_grant' },
    })
    expect(bus.calls).toEqual([])
    expect(bus.saved).toEqual([])
  })
})
