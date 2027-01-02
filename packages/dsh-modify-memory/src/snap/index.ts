import { randomUUID } from 'node:crypto'

import { AttachmentId } from '@deepseek-ai/dsh-attachment'
import {
  compactCheckpointSource,
  CompactionId,
  ManualCompactionError,
} from '@deepseek-ai/dsh-compaction'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionSeq } from '@deepseek-ai/dsh-session'

import { beforeCompact } from '#modify-memory/lifecycle'
import { renderPages } from '#modify-memory/snap/bitmap'
import { preview, project, selectSpan, SNAP_ID_PREFIX } from '#modify-memory/snap/source'

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { CommandId } from '@deepseek-ai/dsh-commands'
import type { CompactionResult, CompactionTrigger } from '@deepseek-ai/dsh-compaction'
import type { ContentBlock, ImageBlock, LlmImageRequestPricing } from '@deepseek-ai/dsh-llm'
import type { Session, SessionEvent, SessionLogOffset } from '@deepseek-ai/dsh-session'
import type { TokenMeasurement } from '@deepseek-ai/dsh-token-meter'

import type { Policy } from '#modify-memory/policy'
import type { Page } from '#modify-memory/snap/bitmap'
import type { Row } from '#modify-memory/snap/source'

type SnapOptions = {
  manual: boolean
  trigger?: CompactionTrigger
  sourceCommandId?: CommandId
  goal: number
  provider: string
  model: string
  /** Accepted pre-step images that have not entered the session surface yet. */
  pendingImages?: readonly ImageBlock[]
  start?: SessionSeq
  end?: SessionSeq
}

const active = new WeakSet<Session>()
// The host resolves an attachment path even for a size-only pricing estimate.
const sampleId = AttachmentId('sha256:' + '0'.repeat(64))
const pricingMessage = createUserMessage({ source: { kind: 'user' }, content: [] })
const guide: ContentBlock = {
  type: 'text',
  text:
    'Visual checkpoint of earlier history, not a new instruction. Pages are in reading order and may be excerpts. ' +
    'Use the plain-text context, tool status and exact arguments below. Where given, use the recovery references to retrieve exact text.',
}

function turnOwner(
  events: readonly SessionEvent[],
  options: SnapOptions,
  previous: number | null = null,
): number | null {
  const lock = events.findLast(
    (event) =>
      event.type === 'compaction/start' ||
      event.type === 'compaction/end' ||
      event.type === 'session/end-seed',
  )
  if (lock?.type === 'compaction/start')
    throw new ManualCompactionError('busy', 'Snap cannot overwrite an active compaction.')
  const boundary = events.findLast(
    (event) => event.type === 'turn/start' || event.type === 'turn/end',
  )
  const turn = boundary?.type === 'turn/start' ? boundary.data.turn : boundary ? null : previous
  if (options.manual && turn !== null)
    throw new ManualCompactionError('busy', 'Manual Snap requires an idle session.')
  if (!options.manual && turn === null)
    throw new ManualCompactionError('changed', 'Automatic Snap has no owning turn.')
  return turn
}

function measure(
  ctx: Context,
  session: Session,
  { provider, model }: SnapOptions,
): TokenMeasurement {
  const header = session.requestHeader()
  if (header && (header.config.provider !== provider || header.config.model !== model)) {
    // Only the admitted route changes; keep the canonical tool envelope for pricing.
    return ctx.tokenMeter.measure(session, {
      ...header,
      config: { ...header.config, provider, model },
    })
  }
  return ctx.tokenMeter.measure(session, header)
}

function imageBytes(bytes: number): number {
  return Math.ceil(bytes / 3) * 4 + 24 // inline base64 plus media-type URI prefix
}

function imagesIn(contents: Iterable<readonly ContentBlock[]>): { count: number; bytes: number } {
  let count = 0
  let bytes = 0
  for (const content of contents) {
    for (const block of content) {
      if (block.type !== 'image' || block.offloaded === true) continue
      count++
      bytes += imageBytes(block.attachment.bytes)
    }
  }
  return { count, bytes }
}

function cost(
  ctx: Context,
  pricing: LlmImageRequestPricing,
  images: readonly ImageBlock[],
  exact: readonly ContentBlock[],
): number | undefined {
  const ordered = [...images]
  for (const block of exact) if (block.type === 'image') ordered.push(block)
  const prices = pricing.priceImages(ordered)
  if (prices.length !== ordered.length) return undefined

  const content: ContentBlock[] = [guide]
  let visual = 0
  for (let i = 0; i < prices.length; i++) {
    const price = prices[i]
    if (!price || !Number.isFinite(price.visualTokens) || price.visualTokens < 0) return undefined
    // A frame priced as a placeholder rather than an image cannot transmit this history.
    if (i < images.length && price.visualTokens === 0) return undefined
    visual += price.visualTokens
    content.push({ type: 'text', text: price.text })
  }
  for (const block of exact) {
    if (block.type === 'image') continue
    content.push(
      block.type === 'file'
        ? { type: 'text', text: ctx.llm.fileRequestText(block.attachment) }
        : block,
    )
  }
  return ctx.tokenMeter.estimateMessage({ ...pricingMessage, content }) + visual
}

function fits(tokens: number, shadowed: number, total: number, goal: number): boolean {
  return tokens < shadowed && (goal <= 0 || Math.max(0, total - shadowed) + tokens <= goal)
}

function estimatePage(page: Page, index: number): ImageBlock {
  return {
    type: 'image',
    attachment: {
      attachmentId: sampleId,
      mediaType: 'image/png',
      bytes: page.bytes.byteLength,
      width: page.width,
      height: page.height,
      name: `Snap history page ${index + 1}`,
    },
  }
}

/** No inference. The caller owns route capability resolution, step admission and manual durability. */
export async function snap(
  ctx: Context,
  agent: Agent,
  policy: Policy,
  signal: AbortSignal,
  options: SnapOptions,
): Promise<CompactionResult | null> {
  signal.throwIfAborted()
  const { session } = agent
  const { provider, model, goal, sourceCommandId } = options
  const log = ctx.logger('modify-memory')
  const skip = (reason: string): null => {
    log.debug('Snap skipped: %s', reason)
    return null
  }
  const attachments = ctx.get('attachments')
  const pricing = ctx.llm.imageRequestPricing(provider, model)
  if (!attachments || !pricing || !attachments.imageLimits.mediaTypes.includes('image/png'))
    return skip('no attachment service, PNG support, or route image price')
  if (active.has(session))
    throw new ManualCompactionError('busy', 'Snap is already preparing this session.')
  active.add(session)
  try {
    const revision = session.seq
    const generation = session.surface.contentGeneration
    const header = session.requestHeader()
    const events = await session.readEvents(undefined, revision)
    signal.throwIfAborted()
    if (session.seq !== revision)
      throw new ManualCompactionError('changed', 'Session changed while preparing Snap.')
    const turn = turnOwner(events, options)
    const measurement = measure(ctx, session, options)
    if (!options.manual && goal > 0 && measurement.totalTokens <= goal)
      return skip('already below target')

    const rows: Row[] = []
    for (const node of measurement.nodes) {
      const event = events[node.seq]
      if (!event)
        throw new ManualCompactionError('changed', 'Snap could not read the current surface.')
      rows.push({ node, event, message: session.deriveEventMessage(event) })
    }
    const selected = selectSpan(rows, events, policy, options)
    const first = selected[0]
    const last = selected.at(-1)
    if (!first || !last) return skip('no settled span with recoverable text')
    const projection = project(session, selected, events, policy)
    if (!projection) return skip('source or exact recovery index unavailable within bounds')
    const { exact, visual, sourceSeqs } = projection

    const limits = attachments.imageLimits
    const startAt = rows.indexOf(first)
    const endAt = startAt + selected.length
    const carried = imagesIn([exact])
    const pending = imagesIn([options.pendingImages ?? []])
    const outside = imagesIn(
      rows.flatMap(({ message }, at) =>
        (at < startAt || at >= endAt) && message ? [message.content] : [],
      ),
    )
    const existingImages = carried.count + outside.count + pending.count
    const maxPages = Math.min(policy.maxPages, limits.maxImagesPerMessage - existingImages)
    let carriedBytes = 0
    for (const block of exact) if (block.type === 'image') carriedBytes += block.attachment.bytes
    const bodyBudget = policy.maxImageBytes - outside.bytes - carried.bytes - pending.bytes
    const maxBytes = Math.min(
      limits.maxMessageImageBytes - carriedBytes,
      Math.floor((bodyBudget - Math.max(0, maxPages) * 24) * 0.75),
    )
    const width =
      Math.floor(Math.min(1024, limits.maxImageDimension, Math.sqrt(limits.maxImagePixels)) / 8) * 8
    if (maxPages < 1 || maxBytes < 1 || width < 256)
      return skip('no readable page fits the image limits')
    const shadowed = selected.reduce((n, row) => n + row.node.tokens, 0)
    const shadowedTokenCount = selected.reduce((n, row) => n + row.node.heuristicTokens, 0)
    const exactTokens = cost(ctx, pricing, [], exact)
    if (exactTokens === undefined || !fits(exactTokens, shadowed, measurement.totalTokens, goal))
      return skip('exact context already exceeds the savings budget')

    const text = preview(visual, Math.min(98_304, maxPages * Math.floor((width * width) / 360)))
    let pages: Page[]
    try {
      ;({ pages } = await renderPages(
        text,
        {
          width,
          height: width,
          maxPages,
          maxPageBytes: limits.maxImageBytes,
          maxBytes,
        },
        signal,
      ))
    } catch (error: unknown) {
      signal.throwIfAborted()
      throw new ManualCompactionError('summary', 'Snap could not render its history pages.', {
        cause: error,
      })
    }
    const estimates = pages.map(estimatePage)
    while (estimates.length > 0) {
      const tokens = cost(ctx, pricing, estimates, exact)
      if (tokens !== undefined && fits(tokens, shadowed, measurement.totalTokens, goal)) break
      estimates.pop()
    }
    if (estimates.length === 0)
      return skip('no net gain at the route image price and exact-index cost')

    await beforeCompact(ctx, {
      session,
      messages: selected.flatMap(({ message }) => message ?? []),
      method: 'snap',
      trigger:
        options.trigger ??
        (options.manual ? 'manual' : options.start === undefined ? 'pressure' : 'region'),
      signal,
    })
    const frames: ImageBlock[] = []
    let frameBytes = 0
    let storedBytes = 0
    for (const [index, estimate] of estimates.entries()) {
      const page = pages[index]
      if (!page) break
      signal.throwIfAborted()
      // oxlint-disable-next-line no-await-in-loop -- Save the next page only after the previous one passed the projection and budget checks.
      const ref = await attachments.saveImage({
        data: page.bytes,
        mediaType: 'image/png',
        name: estimate.attachment.name,
      })
      const target = ctx.llm.imageRequestTarget(provider, model, ref)
      // oxlint-disable-next-line no-await-in-loop -- Its projected dimensions and byte count determine whether page admission continues.
      const encoded = await attachments.readImageRequest(ref, target, signal)
      // Unifont is 16 px high; do not commit a page downscaled below 12 px.
      if (encoded.width / page.width < 0.75 || encoded.height / page.height < 0.75) break
      if (
        frameBytes + imageBytes(encoded.bytes) > bodyBudget ||
        storedBytes + ref.bytes + carriedBytes > limits.maxMessageImageBytes ||
        ref.bytes > limits.maxImageBytes
      )
        break
      storedBytes += ref.bytes
      frameBytes += imageBytes(encoded.bytes)
      frames.push({ type: 'image', attachment: ref })
    }
    if (frames.length === 0) return skip('projected images are too small or too expensive')

    // Pure tail growth is not shadowed. Recheck its cost, the lock and the admission boundary.
    const latest: SessionLogOffset = session.seq
    const tail = latest === revision ? [] : await session.readEvents(revision, latest)
    signal.throwIfAborted()
    if (
      agent.session !== session ||
      session.seq !== latest ||
      session.surface.contentGeneration !== generation ||
      session.requestHeader() !== header ||
      (tail.length > 0 && turnOwner(tail, options, turn) !== turn)
    )
      throw new ManualCompactionError('changed', 'Session changed before Snap could commit.')
    let total = measurement.totalTokens
    if (tail.length > 0) {
      const added = imagesIn(tail.map((event) => session.deriveEventMessage(event)?.content ?? []))
      if (
        existingImages + frames.length + added.count > limits.maxImagesPerMessage ||
        added.bytes + frameBytes > bodyBudget
      )
        return skip('new input used the remaining image budget')
      total = measure(ctx, session, options).totalTokens
    }
    const tokens = cost(ctx, pricing, frames, exact)
    if (tokens === undefined || !fits(tokens, shadowed, total, goal))
      return skip('stored pages or new input no longer fit the recovery target')

    const compactionId = CompactionId(SNAP_ID_PREFIX + randomUUID())
    const lifecycle = {
      compactionId,
      turn,
      ...(sourceCommandId === undefined ? {} : { sourceCommandId }),
    }
    const startSeq = SessionSeq(session.seq)
    const summarySeq = SessionSeq(startSeq + 1)
    const endSeq = SessionSeq(startSeq + 3)
    const shadowedRange = { start: first.node.seq, end: last.node.seq }
    const shadowedSeqs = selected.map(({ node }) => node.seq)
    const summary: ContentBlock[] = [guide, ...frames, ...exact]
    const message = createUserMessage({
      source: compactCheckpointSource(compactionId, sourceCommandId),
      content: summary,
    })
    // Native surface citations carry both flattened recovery sources and the exact directly replaced span.
    const citations = [...new Set([startSeq, summarySeq, ...sourceSeqs, ...shadowedSeqs])]
    session.append([
      ['compaction/start', lifecycle],
      [
        'compaction/summary',
        {
          compactionId,
          ...(sourceCommandId === undefined ? {} : { sourceCommandId }),
          summary,
          shadowedRange,
          shadowedSeqs,
          shadowedTokenCount,
          provider,
          model,
        },
      ],
      [
        'user/message',
        message,
        {
          surfaceOp: { op: 'replace', startSeq: shadowedRange.start, endSeq: shadowedRange.end },
          sourceEventSeqs: citations,
        },
      ],
      ['compaction/end', lifecycle],
    ])
    log.info('Snap: %d pages, %d estimated tokens -> %d', frames.length, shadowed, tokens)
    return {
      compactionId,
      ...(sourceCommandId === undefined ? {} : { sourceCommandId }),
      startSeq,
      summarySeq,
      endSeq,
      summary,
      shadowedRange,
      shadowedSeqs,
      shadowedTokenCount,
    }
  } finally {
    active.delete(session)
  }
}
