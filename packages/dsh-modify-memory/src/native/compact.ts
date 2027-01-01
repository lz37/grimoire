import { streamResponse } from '#modify-memory/native/stream'
import { invalidResponse, post, readJson } from '#modify-memory/native/transport'
import {
  explicitInput,
  hasBalancedCalls,
  isWindow,
  record,
  toTools,
  usage,
} from '#modify-memory/native/wire'

import type { Context } from '@deepseek-ai/cordis'
import type { ReasoningEffortId, TokenUsage, ToolSchema } from '@deepseek-ai/dsh-llm'

import type { Route } from '#modify-memory/native/config'
import type { Authorization } from '#modify-memory/native/transport'
import type { Item } from '#modify-memory/native/wire'

interface CompactRequest {
  readonly route: Route
  readonly input: readonly Item[]
  readonly instructions?: string
  readonly tools?: readonly ToolSchema[]
  readonly reasoningEffort?: ReasoningEffortId
  readonly signal: AbortSignal
  readonly auth: Authorization
}

function newCompaction(output: readonly Item[], input: readonly Item[]): boolean {
  return output.some(
    (item) =>
      item.type === 'compaction' &&
      !input.some(
        (previous) =>
          previous.type === 'compaction' && previous.encrypted_content === item.encrypted_content,
      ),
  )
}

export async function compactWindow(
  ctx: Context,
  request: CompactRequest,
): Promise<{
  readonly items: readonly Item[]
  readonly usage?: TokenUsage
}> {
  const { route, input, signal, auth } = request
  if (route.protocol === 'codex') {
    // The signed-in backend uses a control item on the generation endpoint,
    // not the public Responses standalone endpoint or context_management.
    const tools = toTools(request.tools)
    const response = await post(
      ctx,
      route.endpoint,
      {
        model: route.model,
        store: false,
        stream: true,
        input: [...input, { type: 'compaction_trigger' }],
        instructions: request.instructions ?? '',
        tool_choice: 'auto',
        parallel_tool_calls: true,
        include: ['reasoning.encrypted_content'],
        ...(tools === undefined || tools.length === 0 ? {} : { tools }),
        ...(request.reasoningEffort === undefined
          ? {}
          : { reasoning: { effort: request.reasoningEffort } }),
      },
      'event-stream',
      signal,
      auth,
    )
    let items: readonly Item[] | undefined
    let tokens: TokenUsage | undefined
    for await (const chunk of streamResponse(
      response,
      signal,
      { route, mode: 'compact' },
      (output) => {
        items = output
      },
    )) {
      if (chunk.type === 'usage') tokens = chunk.usage
    }
    if (items === undefined || !hasBalancedCalls(items) || !newCompaction(items, input)) {
      throw invalidResponse('Codex did not return a complete new native window.')
    }
    return { items, ...(tokens === undefined ? {} : { usage: tokens }) }
  }
  const standalone = explicitInput(input)
  // The standalone endpoint is stateless and does not define a `store` parameter.
  const response = await post(
    ctx,
    `${route.endpoint}/compact`,
    {
      model: route.model,
      input: standalone.input,
      ...(request.instructions ? { instructions: request.instructions } : {}),
      ...(request.reasoningEffort === undefined
        ? {}
        : { reasoning: { effort: request.reasoningEffort } }),
    },
    'json',
    signal,
    auth,
  )
  const value = await readJson(response, signal)
  if (
    !record(value) ||
    value.object !== 'response.compaction' ||
    (value.status !== undefined && value.status !== 'completed') ||
    value.error != null ||
    value.incomplete_details != null ||
    (value.model !== undefined && value.model !== route.responseModel) ||
    !isWindow(value.output) ||
    !hasBalancedCalls(value.output) ||
    !newCompaction(value.output, input)
  ) {
    throw invalidResponse(
      'Native Responses standalone compaction did not return a complete new window.',
    )
  }
  const tokens = usage(value.usage)
  return {
    items: standalone.update === undefined ? value.output : [...value.output, standalone.update],
    ...(tokens === undefined ? {} : { usage: tokens }),
  }
}
