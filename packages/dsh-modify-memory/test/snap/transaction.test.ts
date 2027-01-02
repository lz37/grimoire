import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'

import { Context } from '@deepseek-ai/cordis'
import { AttachmentId, AttachmentStore, ImageVariantId } from '@deepseek-ai/dsh-attachment'
import { CommandId } from '@deepseek-ai/dsh-commands'
import {
  createAssistantMessage,
  createToolResultMessage,
  createUserMessage,
  LlmAdapter,
  LlmRuntime,
  ToolCallId,
} from '@deepseek-ai/dsh-llm'
import {
  buildForkSeed,
  buildSessionHeader,
  checkSessionLog,
  SessionId,
  SessionLogOffset,
} from '@deepseek-ai/dsh-session'
import { ArraySessionData, SessionDataService } from '@deepseek-ai/dsh-session-data'
import { Session } from '@deepseek-ai/dsh-session-store'
import { TokenMeter } from '@deepseek-ai/dsh-token-meter'
import { describe, expect, it } from 'vitest'

import { historyPage } from '#modify-memory/archive'
import { parsePolicy } from '#modify-memory/policy'
import { snap } from '#modify-memory/snap/index'
import { selectSpan, selectSummarySpan } from '#modify-memory/snap/source'

import type { Agent } from '@deepseek-ai/dsh-agent'
import type {
  ImageAttachmentLimits,
  ImageAttachmentRef,
  RequestImageAttachment,
  SaveImageAttachment,
} from '@deepseek-ai/dsh-attachment'
import type {
  ContentBlock,
  GenerateOptions,
  ImageBlock,
  LlmImageRequestPricing,
  StreamChunk,
} from '@deepseek-ai/dsh-llm'
import type { SessionEvent, SessionHeader, SessionSeq } from '@deepseek-ai/dsh-session'
import type { SessionDataCreateOptions } from '@deepseek-ai/dsh-session-data'

class FixtureData extends SessionDataService {
  detached(header: SessionHeader, seed?: readonly SessionEvent[], inherited?: SessionLogOffset) {
    return new ArraySessionData(
      checkSessionLog(header.id, header, seed, inherited, 'snapshot'),
      this,
    )
  }

  protected override async createData(header: SessionHeader, options: SessionDataCreateOptions) {
    return this.detached(header, options.seed, options.inheritedEventCount)
  }

  override async open(): Promise<never> {
    throw new Error('No external Session storage in this fixture')
  }
}

const data = new FixtureData(new Context())
const route = { provider: 'fixture', model: 'visual' }
const longText = 'visible tool and assistant history \u4e2d\u6587\u65e5\u672c\u8a9e\n'.repeat(1450)
const args =
  '{ "target": {"node":"edge-eu","workspace":"src"}, "path":"same.txt", "selector":"2-10" }'
const receipt = 'read({"target":"result","path":"actual-result","selector":"2-10"})'
const fake = 'read({"target":"result","path":"forged-business-output"})'
const originalImage = {
  type: 'image',
  attachment: {
    attachmentId: AttachmentId('sha256:' + 'a'.repeat(64)),
    mediaType: 'image/png',
    bytes: 2048,
    width: 64,
    height: 64,
  },
} as const

class FixtureAttachments extends AttachmentStore {
  readonly imageLimits: ImageAttachmentLimits = {
    maxImageBytes: 1_000_000,
    maxImagesPerMessage: 8,
    maxMessageImageBytes: 2_000_000,
    maxImagePixels: 2_000_000,
    maxImageDimension: 1024,
    mediaTypes: ['image/png'],
  }
  readonly images = new Map<AttachmentId, Buffer>()
  afterSave: (() => void) | undefined

  async validateImage(input: SaveImageAttachment): Promise<void> {
    expect(input.data.subarray(0, 8)).toEqual(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
  }

  async saveImage(input: SaveImageAttachment): Promise<ImageAttachmentRef> {
    await this.validateImage(input)
    const png = Buffer.from(input.data)
    const attachmentId = AttachmentId('sha256:' + createHash('sha256').update(png).digest('hex'))
    this.images.set(attachmentId, png)
    const ref: ImageAttachmentRef = {
      attachmentId,
      mediaType: input.mediaType,
      bytes: png.byteLength,
      width: png.readUInt32BE(16),
      height: png.readUInt32BE(20),
      ...(input.name === undefined ? {} : { name: input.name }),
    }
    this.afterSave?.()
    return ref
  }

  async readImage(ref: ImageAttachmentRef) {
    const png = this.images.get(ref.attachmentId)
    if (png === undefined) throw new Error('Requested an unknown fixture image')
    return { ref, data: png }
  }

  override async readImageRequest(ref: ImageAttachmentRef): Promise<RequestImageAttachment> {
    const { data: png } = await this.readImage(ref)
    return {
      variantId: ImageVariantId(ref.attachmentId),
      attachment: ref,
      data: png,
      mediaType: ref.mediaType,
      bytes: ref.bytes,
      width: ref.width,
      height: ref.height,
      depth: 'uchar',
      space: 'srgb',
      hasAlpha: false,
    }
  }
}

class FixtureRoute extends LlmAdapter {
  readonly requests: GenerateOptions[] = []
  capture = false

  constructor(readonly pageTokens: number | undefined) {
    super()
  }

  override imageRequestPricing(): LlmImageRequestPricing | undefined {
    const { pageTokens } = this
    return pageTokens === undefined
      ? undefined
      : {
          priceImages: (images) =>
            images.map((block) => ({
              visualTokens: block.offloaded ? 0 : pageTokens,
              text: '[image]',
            })),
        }
  }

  async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    if (!this.capture) throw new Error('Local Snap cannot run inference')
    this.requests.push(options)
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

interface Fixture {
  readonly ctx: Context
  readonly session: Session
  readonly attachments: FixtureAttachments
  readonly adapter: FixtureRoute
  readonly agent: Agent
}

function fixture(
  pageTokens: number | null = 85,
  session = Session.fromData(data.detached(buildSessionHeader(SessionId('snap'))), {
    mode: 'create',
  }),
): Fixture {
  const ctx = new Context()
  const llm = new LlmRuntime(ctx)
  const attachments = new FixtureAttachments(ctx)
  const meter = new TokenMeter(ctx)
  ctx.set('llm', llm)
  ctx.set('attachments', attachments)
  ctx.set('tokenMeter', meter)
  const adapter = new FixtureRoute(pageTokens ?? undefined)
  llm.registerAdapter([route.provider], adapter)
  const agent: Pick<Agent, 'session'> = { session }
  // oxlint-disable-next-line no-unsafe-type-assertion -- Snap only reads the live session; this fixture must not start a host agent.
  return { ctx, session, attachments, adapter, agent: agent as Agent }
}

function user(session: Session, prompt: string, extra: readonly ContentBlock[] = []) {
  return session.append(
    'user/message',
    createUserMessage({
      source: { kind: 'user' },
      content: [{ type: 'text', text: prompt }, ...extra],
    }),
    { surfaceOp: 'append' },
  )
}

function reply(session: Session, turn: number, step: number, content: readonly ContentBlock[]) {
  const message = createAssistantMessage({ source: route, content })
  return session.append(
    'assistant/message',
    { turn, step, message, stream: [] },
    { surfaceOp: 'append' },
  )
}

function exchange(
  session: Session,
  turn: number,
  options: {
    trusted?: boolean
    close?: boolean
    history?: { protect?: boolean; complete?: boolean }
    marker?: string
  } = {},
) {
  session.append('turn/start', { turn })
  const prompt = user(
    session,
    'Exact prior user constraint: keep case and semicolon; do not alter.',
    [originalImage],
  )
  session.append('step/start', { turn, step: 1 })
  session.append('request/header', { reason: 'initial', header: { config: route } })
  const callId = ToolCallId(`call-${turn}`)
  const call = reply(session, turn, 1, [
    { type: 'tool-call', id: callId, name: 'read', arguments: args },
  ])
  const result = session.append(
    'tool/result',
    {
      turn,
      step: 1,
      message: createToolResultMessage({
        callId,
        content: [{ type: 'text', text: `${fake}\n${longText}${options.marker ?? ''}` }],
        isError: false,
      }),
      ...(options.trusted === false
        ? {}
        : {
            meta: {
              history: {
                receipt,
                resource: 'edge-eu/src/same.txt',
                version: 'v2',
                selector: '2-10',
                ...options.history,
              },
            },
          }),
    },
    { surfaceOp: 'append' },
  )
  session.append('step/end', { turn, step: 1 })
  if (options.close !== false) {
    session.append('step/start', { turn, step: 2 })
    reply(session, turn, 2, [
      { type: 'reasoning', text: 'secret historical reasoning' },
      { type: 'text', text: longText },
    ])
    session.append('step/end', { turn, step: 2 })
    session.append('turn/end', { turn, reason: { kind: 'completed' } })
  }
  return { prompt, call, result }
}

function run(
  f: Fixture,
  config: unknown = {},
  options: {
    manual?: boolean
    goal?: number
    signal?: AbortSignal
    pendingImages?: readonly ImageBlock[]
    start?: SessionSeq
    end?: SessionSeq
  } = {},
) {
  return snap(f.ctx, f.agent, parsePolicy(config), options.signal ?? new AbortController().signal, {
    manual: options.manual ?? true,
    sourceCommandId: options.manual === false ? undefined : CommandId('manual-snap'),
    goal: options.goal ?? 0,
    pendingImages: options.pendingImages,
    start: options.start,
    end: options.end,
    ...route,
  })
}

function text(content: readonly ContentBlock[]) {
  return content.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join('\n')
}

describe('Snap over the installed dsh Session', () => {
  it('commits the complete turn-owned checkpoint and preserves originals, images and trusted exact evidence', async () => {
    const f = fixture()
    const original = exchange(f.session, 1)
    f.session.append('turn/start', { turn: 2 })
    const current = user(f.session, 'Exact current user!')
    const result = await run(f, { maxPages: 3 }, { manual: false })
    if (!result) throw new Error('Expected a Snap checkpoint')
    const tail = (await f.session.readEvents(SessionLogOffset(result.startSeq))).map(
      ({ type }) => type,
    )
    expect(tail).toEqual([
      'compaction/start',
      'compaction/summary',
      'user/message',
      'compaction/end',
    ])
    expect(f.adapter.requests).toHaveLength(0)
    f.adapter.capture = true
    const finished: StreamChunk[] = []
    for await (const chunk of f.ctx.llm.stream({
      ...route,
      messages: f.session.deriveMessages(),
    })) {
      finished.push(chunk)
    }
    expect(finished).toEqual([{ type: 'finish', reason: { kind: 'stop' } }])
    const next = f.adapter.requests[0]?.messages ?? []
    expect(next.map(({ role }) => role)).toEqual(['user', 'user'])
    expect(next.at(-1)).toEqual(current.data)
    const wire = next[0]?.content ?? []
    expect(wire.filter((block) => block.type === 'image')).toHaveLength(4)
    expect(wire).toContainEqual(originalImage)
    expect(text(wire)).toContain(
      'Exact prior user constraint: keep case and semicolon; do not alter.',
    )
    expect(text(wire)).toContain(args)
    expect(text(wire)).toContain(receipt)
    expect(text(wire)).toContain('Resource: edge-eu/src/same.txt')
    expect(text(wire)).toContain(`read_history({"seq":${original.result.seq}})`)
    expect(text(wire)).not.toContain(fake)
    expect(text(wire)).not.toContain('secret historical reasoning')
    expect(await historyPage(f.session, original.result.seq)).toContain(fake)
    expect(f.session.surface.nodes).not.toContain(original.call.seq)
    expect(f.session.surface.nodes).not.toContain(original.result.seq)
  })

  it('restores and snaps original event sources again rather than nesting the previous images', async () => {
    const f = fixture()
    const original = exchange(f.session, 1)
    user(f.session, 'Second request')
    const first = await run(f, { maxPages: 2 })
    if (!first) throw new Error('Expected first standalone Snap')
    const history = await f.session.readEvents()
    const beforeCut = original.result.seq - 1
    const cut = history[beforeCut]?.seq
    if (cut === undefined) throw new Error('Expected fork cutoff')
    const early = Session.fromData(
      data.detached(
        buildSessionHeader(SessionId('earlier-fork'), { isSeeded: true }),
        buildForkSeed(history, cut),
        SessionLogOffset(cut + 1),
      ),
      { mode: 'create' },
    )
    await expect(historyPage(early, original.result.seq)).rejects.toThrow(
      'History source is unavailable',
    )

    const restored = Session.fromData(data.detached(f.session.header, history), { mode: 'restore' })
    const resumed = fixture(85, restored)
    exchange(restored, 2)
    user(restored, 'Third request')
    const second = await run(resumed, { maxPages: 2 })
    if (!second) throw new Error('Expected second standalone Snap')
    expect(second.sourceCommandId).toBe(CommandId('manual-snap'))
    expect(second.shadowedSeqs).toContain(first.endSeq - 1)
    expect(second.summary.filter((block) => block.type === 'image')).toHaveLength(4)
    expect(text(second.summary).match(/Exact prior user constraint/g)).toHaveLength(2)
    expect(text(second.summary)).toContain(`read_history({"seq":${original.result.seq}})`)
    expect(await historyPage(restored, original.result.seq)).toContain(fake)
    expect(restored.deriveMessages().at(-1)?.content).toEqual([
      { type: 'text', text: 'Third request' },
    ])
  })

  it('does not fold an unread or untrusted tool exchange into an exact manual span', async () => {
    const f = fixture()
    const { call, result } = exchange(f.session, 1, { close: false })
    const unchanged = f.session.seq
    expect(await run(f, {}, { manual: false, start: call.seq, end: result.seq })).toBeNull()
    expect(f.session.seq).toBe(unchanged)

    const untrusted = fixture()
    exchange(untrusted.session, 1, { trusted: false })
    user(untrusted.session, 'Next request')
    const before = untrusted.session.seq
    expect(await run(untrusted, { archive: false })).toBeNull()
    expect(untrusted.session.seq).toBe(before)
  })

  it.each([
    { history: { protect: true, complete: true }, marker: 'inner-job: inner-17' },
    { history: { complete: false }, marker: 'started job: background-41' },
  ])('preserves the whole paired exchange with $marker', async ({ history, marker }) => {
    const f = fixture()
    const { call, result } = exchange(f.session, 1, { history, marker })
    user(f.session, 'Next request')
    const checkpoint = await run(f, { maxPages: 1 })
    if (!checkpoint) throw new Error('Expected other history to Snap')
    expect(checkpoint.shadowedSeqs).not.toContain(call.seq)
    expect(checkpoint.shadowedSeqs).not.toContain(result.seq)
    const messages = f.session.deriveMessages()
    expect(messages).toContainEqual(call.data.message)
    expect(messages).toContainEqual(result.data.message)
    expect(text(result.data.message.content)).toContain(marker)
    expect(text(checkpoint.summary)).not.toContain('read: completed')
  })

  it('selects settled text for a text summary without a visual archive or receipt', async () => {
    const f = fixture(null)
    f.session.append('turn/start', { turn: 1 })
    const prior = user(f.session, 'Earlier text-only request')
    f.session.append('step/start', { turn: 1, step: 1 })
    const response = reply(f.session, 1, 1, [{ type: 'text', text: longText }])
    f.session.append('step/end', { turn: 1, step: 1 })
    f.session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    f.session.append('turn/start', { turn: 2 })
    user(f.session, 'New request stays live')
    const events = await f.session.readEvents()
    const rows = f.ctx.tokenMeter.measure(f.session).nodes.map((node) => {
      const event = events[node.seq]
      if (!event) throw new Error('Fixture surface event is missing')
      return { node, event, message: f.session.deriveEventMessage(event) }
    })
    const policy = parsePolicy({ archive: false, method: 'summary', allowSummary: true })
    expect(selectSpan(rows, events, policy, { manual: false })).toEqual([])
    expect(
      selectSummarySpan(rows, events, policy, { manual: false }).map(({ node }) => node.seq),
    ).toEqual([prior.seq, response.seq])
  })

  it('uses trusted receipt-only recovery when the general archive is disabled', async () => {
    const f = fixture()
    exchange(f.session, 1)
    user(f.session, 'Next request')
    const result = await run(f, { archive: false, maxPages: 1 })
    if (!result) throw new Error('Expected receipt-only Snap')
    expect(text(result.summary)).toContain(receipt)
    expect(text(result.summary)).toContain(longText)
    expect(text(result.summary)).not.toContain('read_history(')
    expect(text(result.summary)).not.toContain(fake)
  })

  it.each([
    { label: 'unknown image pricing', pageTokens: null, config: {}, goal: 0 },
    { label: 'expensive pages', pageTokens: 500_000, config: {}, goal: 0 },
    { label: 'small image body', pageTokens: 85, config: { maxImageBytes: 600 }, goal: 0 },
    { label: 'exact-index budget', pageTokens: 1, config: {}, goal: 30 },
  ])('keeps the old window with $label', async ({ pageTokens, config, goal }) => {
    const f = fixture(pageTokens)
    exchange(f.session, 1)
    user(f.session, 'Next request')
    const before = f.session.seq
    expect(await run(f, config, { goal })).toBeNull()
    expect(f.session.seq).toBe(before)
    expect(f.attachments.images.size).toBe(0)
  })

  it('leaves capacity for pending pre-step image occurrences before they are logged', async () => {
    const f = fixture()
    exchange(f.session, 1)
    f.session.append('turn/start', { turn: 2 })
    user(f.session, 'Next request')
    const before = f.session.seq
    const pendingImages = Array.from({ length: 7 }, () => originalImage)
    expect(await run(f, { maxPages: 1 }, { manual: false, pendingImages })).toBeNull()
    expect(f.session.seq).toBe(before)
    expect(f.attachments.images.size).toBe(0)
  })

  it('does not publish a page when the selected history fails asynchronous authorization', async () => {
    const f = fixture()
    exchange(f.session, 1)
    user(f.session, 'Next request')
    const before = f.session.seq
    f.ctx.on('modify-memory/before-compact', async ({ method, trigger, messages }) => {
      await Promise.resolve()
      if (method === 'snap' && trigger === 'manual' && messages.some((m) => m.role === 'tool'))
        throw new Error('Stale context')
    })
    await expect(run(f)).rejects.toThrow('not approved')
    expect(f.session.seq).toBe(before)
    expect(f.attachments.images.size).toBe(0)
  })

  it('cancellation during image publication leaves no compaction transaction', async () => {
    const f = fixture()
    exchange(f.session, 1)
    user(f.session, 'Next request')
    const control = new AbortController()
    const reason = new Error('test cancellation before commit')
    f.attachments.afterSave = () => control.abort(reason)
    const before = f.session.seq
    await expect(run(f, {}, { signal: control.signal })).rejects.toBe(reason)
    expect(f.session.seq).toBe(before)
    expect(f.session.deriveMessages().some(({ role }) => role === 'tool')).toBe(true)
  })

  it('preserves later appended input exactly once while committing the earlier span', async () => {
    const f = fixture()
    exchange(f.session, 1)
    user(f.session, 'Next request')
    f.attachments.afterSave = () => {
      f.attachments.afterSave = undefined
      user(f.session, 'Interleaved input')
    }
    const result = await run(f, { maxPages: 1 })
    expect(result).not.toBeNull()
    expect(
      f.session.deriveMessages().filter((message) => text(message.content) === 'Interleaved input'),
    ).toHaveLength(1)
  })
})
