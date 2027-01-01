import {
  fileHandleText,
  offloadedImageText,
  resolveImageAttachmentAccess,
  textOnlyImageText,
} from '@deepseek-ai/dsh-llm'

import { sameRoute } from '#modify-memory/native/config'
import { invalidResponse } from '#modify-memory/native/transport'
import { hasBalancedCalls } from '#modify-memory/native/wire'

import type { Context } from '@deepseek-ai/cordis'
import type { ContentBlock, RequestMessage } from '@deepseek-ai/dsh-llm'

import type { Route } from '#modify-memory/native/config'
import type { Plan } from '#modify-memory/native/history'
import type { Item } from '#modify-memory/native/wire'

type MessageItem = Extract<Item, { type: 'message' }>
type Part = Exclude<MessageItem['content'], string>[number]

function executionPath(ctx: Context, hostPath: string): string | undefined {
  // Same read-only path projection as dsh's LlmRuntime, not host filesystem access.
  // oxlint-disable-next-line no-unsafe-type-assertion -- Cordis does not type the optional fs service here; only use dsh's path projection method.
  const fs = ctx.get('fs') as
    | { processPathFromHostPath(path: string): string | undefined }
    | undefined
  return fs?.processPathFromHostPath(hostPath)
}

async function imagePart(
  ctx: Context,
  block: Extract<ContentBlock, { type: 'image' }>,
  signal: AbortSignal,
  images: boolean,
): Promise<Part> {
  if (!images) return { type: 'input_text', text: textOnlyImageText(block.attachment) }
  const attachments = ctx.get('attachments')
  if (block.offloaded) {
    const access =
      attachments === undefined
        ? undefined
        : resolveImageAttachmentAccess(
            attachments,
            (path) => executionPath(ctx, path),
            block.attachment,
          )
    return { type: 'input_text', text: offloadedImageText(block.attachment, access) }
  }
  if (attachments === undefined) {
    throw invalidResponse('Native Responses image input requires the dsh attachment service.')
  }
  const { data, ref } = await attachments.readImage(block.attachment, signal)
  const encoded = Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('base64')
  return {
    type: 'input_image',
    image_url: `data:${ref.mediaType};base64,${encoded}`,
    detail: 'auto',
  }
}

async function appendMessage(
  ctx: Context,
  input: Item[],
  message: RequestMessage,
  signal: AbortSignal,
  images: boolean,
  protocol: Route['protocol'],
): Promise<void> {
  if (message.role === 'assistant') {
    let content: Part[] | undefined
    const pushText = (): void => {
      if (content === undefined) return
      input.push({ type: 'message', role: 'assistant', content })
      content = undefined
    }
    for (const block of message.content) {
      if (block.type === 'text') (content ??= []).push({ type: 'output_text', text: block.text })
      else if (block.type === 'tool-call') {
        pushText()
        input.push({
          type: 'function_call',
          call_id: block.id,
          name: block.name,
          arguments: block.arguments,
        })
      } else if (block.type !== 'reasoning') {
        throw invalidResponse(
          'Native Responses cannot port this assistant message to the selected route.',
        )
      }
    }
    pushText()
    return
  }
  const content: Part[] = []
  for (const block of message.content) {
    switch (block.type) {
      case 'text':
        content.push({ type: 'input_text', text: block.text })
        break
      case 'file': {
        const hostPath = ctx.get('attachments')?.fileHostPath(block.attachment)
        content.push({
          type: 'input_text',
          text: fileHandleText(
            block.attachment,
            hostPath === undefined ? undefined : executionPath(ctx, hostPath),
          ),
        })
        break
      }
      case 'image':
        // oxlint-disable-next-line no-await-in-loop -- Finish each attachment read before advancing the ordered message content.
        content.push(await imagePart(ctx, block, signal, images))
        break
      case 'reasoning':
      case 'tool-addition':
      case 'tool-removal':
        break
      default:
        throw invalidResponse(
          'Native Responses cannot safely reconstruct an unsupported dsh message block.',
        )
    }
  }
  if (message.role === 'tool') {
    input.push({
      type: 'function_call_output',
      call_id: message.toolCallId,
      output: content.length === 0 ? '' : content,
    })
  } else if (content.length > 0) {
    input.push({
      type: 'message',
      role: protocol === 'codex' && message.role === 'system' ? 'developer' : message.role,
      content,
    })
  }
}

export async function buildInput(
  ctx: Context,
  messages: readonly RequestMessage[],
  options: { route: Route; signal: AbortSignal; images: boolean; system?: string },
  plan?: Plan,
  source?: readonly RequestMessage[],
): Promise<{ input: Item[]; newItems: number; instructions?: string }> {
  const input: Item[] = plan?.base === undefined ? [] : [...plan.base]
  const baseLength = input.length
  const leading = messages[0]?.role === 'system' ? messages[0] : undefined
  const instructions =
    options.system ??
    leading?.content.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join('\n\n')
  // dsh's route projection can remove developer-only changes. The cut is over the
  // original Session window, not over the possibly shorter `messages` array.
  let cursor = 0
  const filtered = source !== undefined && source.length !== messages.length ? source : undefined
  const prefix = plan?.prefix ?? 0
  const portableThrough = plan?.portableThrough ?? -1
  for (const [position, message] of messages.entries()) {
    if (filtered === undefined) {
      cursor = position
    } else {
      while (cursor < filtered.length && filtered[cursor]?.id !== message.id) cursor++
      if (cursor === filtered.length)
        throw invalidResponse('Native Responses received a changed Session projection.')
    }
    const originalIndex = cursor++
    if (message === leading || originalIndex < prefix) continue
    const replay =
      message.id === undefined || originalIndex <= portableThrough
        ? undefined
        : plan?.replies.get(message.id)
    if (
      replay !== undefined &&
      replay.projectionRevision === plan?.projectionRevision &&
      sameRoute(replay.route, options.route)
    ) {
      for (const item of replay.items) input.push(item)
    } else {
      // oxlint-disable-next-line no-await-in-loop -- Append this message's complete projection before emitting the next history item.
      await appendMessage(
        ctx,
        input,
        message,
        options.signal,
        options.images,
        options.route.protocol,
      )
    }
  }
  if (!hasBalancedCalls(input))
    throw invalidResponse('Native Responses could not reconstruct a balanced tool-call history.')
  return {
    input,
    newItems: input.length - baseLength,
    ...(instructions === undefined ? {} : { instructions }),
  }
}
