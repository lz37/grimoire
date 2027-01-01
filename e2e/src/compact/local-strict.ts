import { check } from './assertions.ts'
import {
  bootLocal,
  compactionEnds,
  compactionStarts,
  eventsOf,
  isSummaryRequest,
  lastPrompt,
  localLayout,
  promptHas,
  pruneEvents,
  sessionSettled,
  startLocalProvider,
  writeNativeLocalPatch,
} from './local-kit.ts'
import { assistantMessage, compactionItem, itemText, opacity, usage } from './protocol.ts'

import type { Check } from './assertions.ts'
import type { SdkClient } from './dsh.ts'
import type { LocalContext, LocalScenario } from './local-kit.ts'
import type { JsonRecord, ResponseItem } from './protocol.ts'
import type { CapturedRequest, ProviderHandler } from './provider.ts'

const PROVIDER = 'native-responses'
const SEED_PROMPT = 'LOCAL-STRICT-SEED create history for a native window'
const BELOW_PROMPT = 'LOCAL-STRICT-BELOW replay below threshold'
const ADD_BIG_PROMPT = 'LOCAL-STRICT-BIG add a large assistant note'
const TRIGGER_PROMPT = 'LOCAL-STRICT-TRIGGER high pressure must stop'
const BIG_NOTE = 'STRICT-BIG-NOTE-MARKER'
const WINDOW_TEXT = 'STRICT-WINDOW-MARKER'
const CMP_VALUE = opacity('local_strict_window')

function bigNote(): string {
  return `${BIG_NOTE} ${'strict pressure context sentence. '.repeat(900)}`
}

function itemsReply(request: CapturedRequest, items: readonly ResponseItem[]) {
  const inputTokens = Math.ceil(JSON.stringify(request.body).length / 4)
  const outputTokens = items.reduce(
    (total, item) => total + Math.ceil(itemText(item).length / 4) + 4,
    0,
  )
  return {
    kind: 'items' as const,
    items,
    usage: usage(inputTokens, outputTokens),
  }
}

function handler(): ProviderHandler {
  return (request) => {
    if (request.endpoint === 'compact') {
      return {
        kind: 'window',
        responseId: 'resp_local_strict_compact',
        output: [
          compactionItem('cmp_local_strict_window', CMP_VALUE),
          assistantMessage('msg_local_strict_window', WINDOW_TEXT),
        ],
      }
    }
    if (request.endpoint !== 'responses') {
      return {
        kind: 'error',
        status: 400,
        body: { error: { message: 'unexpected endpoint', type: 'invalid_request_error' } },
      }
    }
    if (isSummaryRequest(request)) {
      return {
        kind: 'error',
        status: 500,
        body: { error: { message: 'paid summary must not run', type: 'server_error' } },
      }
    }
    if (promptHas(request, SEED_PROMPT)) {
      return itemsReply(request, [assistantMessage('msg_local_strict_seed', 'seed done')])
    }
    if (promptHas(request, BELOW_PROMPT)) {
      return itemsReply(request, [assistantMessage('msg_local_strict_below', 'below done')])
    }
    if (promptHas(request, ADD_BIG_PROMPT)) {
      return itemsReply(request, [assistantMessage('msg_local_strict_big', bigNote())])
    }
    if (promptHas(request, TRIGGER_PROMPT)) {
      return itemsReply(request, [assistantMessage('msg_local_strict_trigger', 'wrong')])
    }
    return itemsReply(request, [assistantMessage('msg_local_strict_unexpected', 'unexpected')])
  }
}

function errorOf(reason: JsonRecord | undefined): {
  readonly code: string
  readonly message: string
} {
  const error = reason?.['error']
  if (error === null || typeof error !== 'object') return { code: '', message: '' }
  const record = error as Record<string, unknown>
  return {
    code: typeof record['code'] === 'string' ? record['code'] : '',
    message: typeof record['message'] === 'string' ? record['message'] : '',
  }
}

export const localStrictScenario: LocalScenario = {
  id: 'local-strict-replay',
  description:
    'With a created native window and creation disabled, strict mode replays below the threshold and refuses high pressure without a provider request, summary or surface rewrite.',
  async run(ctx: LocalContext): Promise<Check[]> {
    const layout = localLayout(ctx, { extraEnv: { NATIVE_TEST_KEY: 'synthetic-native-key' } })
    const provider = await startLocalProvider(ctx, handler(), {
      name: 'strict-replay',
      model: 'fixture-model',
    })
    const policy = [
      'mode: auto',
      'method: auto',
      'allowSummary: false',
      'archive: true',
      'trigger: 0.1',
      'target: 0.09',
      'coldTarget: 0.08',
    ].join('\n')
    const createPatch = writeNativeLocalPatch(ctx.logDir, 'local-strict-create-patch', {
      provider: PROVIDER,
      baseURL: provider.baseURL,
      model: 'fixture-model',
      contextWindow: 131_072,
      maxOutputTokens: 512,
      allowExplicitCompaction: true,
      policy,
    })
    const strictPolicy = [
      'mode: strict',
      'method: auto',
      'allowSummary: false',
      'archive: true',
      'trigger: 0.1',
      'target: 0.09',
      'coldTarget: 0.08',
    ].join('\n')
    const replayPatch = writeNativeLocalPatch(ctx.logDir, 'local-strict-replay-patch', {
      provider: PROVIDER,
      baseURL: provider.baseURL,
      model: 'fixture-model',
      contextWindow: 131_072,
      maxOutputTokens: 512,
      policy: strictPolicy,
    })
    const checks: Check[] = []
    let sdk1: SdkClient | undefined
    let sdk2: SdkClient | undefined
    const id = 'session-local-strict'
    try {
      sdk1 = await bootLocal(ctx, layout, {
        boot: 1,
        patchPath: createPatch,
        provider: PROVIDER,
        model: 'fixture-model',
      })
      await sdk1.prompt(id, SEED_PROMPT)
      await sdk1.wait(id)
      let compactResult: JsonRecord | undefined
      try {
        compactResult = await sdk1.query(id, '/compact')
        await sdk1.wait(id)
      } catch {
        compactResult = undefined
      }
      checks.push(
        check(
          compactResult !== undefined &&
            compactResult['kind'] === 'command' &&
            compactionStarts(sdk1, id).length === 1 &&
            compactionEnds(sdk1, id).length === 1 &&
            compactionEnds(sdk1, id).every((end) => end.data['error'] === undefined) &&
            provider.requests.some((request) => request.endpoint === 'compact'),
          'setup creates one native window through explicit /compact',
        ),
      )
      await sdk1.shutdown()
      sdk1 = undefined

      sdk2 = await bootLocal(ctx, layout, {
        boot: 2,
        patchPath: replayPatch,
        provider: PROVIDER,
        model: 'fixture-model',
      })
      await sdk2.resume(id)
      const beforeBelow = provider.requests.length
      await sdk2.prompt(id, BELOW_PROMPT)
      await sdk2.wait(id)
      const belowRequests = provider.requests.slice(beforeBelow)
      const belowRequest = belowRequests.find(
        (request) => request.endpoint === 'responses' && promptHas(request, BELOW_PROMPT),
      )
      checks.push(
        check(
          belowRequest !== undefined &&
            JSON.stringify(belowRequest.body).includes(CMP_VALUE) &&
            JSON.stringify(belowRequest.body).includes(WINDOW_TEXT) &&
            promptHas(belowRequest, BELOW_PROMPT) &&
            belowRequests.every((request) => request.endpoint !== 'compact') &&
            compactionStarts(sdk2, id).length === 0,
          'below-threshold strict resume replays the existing native window without creating a new compaction',
        ),
      )
      checks.push(
        check(
          belowRequest !== undefined &&
            !belowRequests.some((request) => isSummaryRequest(request)) &&
            lastPrompt(belowRequest).includes(BELOW_PROMPT),
          'below-threshold strict replay sends no paid summary and keeps the newest prompt',
        ),
      )

      await sdk2.prompt(id, ADD_BIG_PROMPT)
      await sdk2.wait(id)
      const bigEvents = eventsOf(sdk2, id).filter(
        (event) =>
          event.type === 'assistant/message' && JSON.stringify(event.data).includes(BIG_NOTE),
      )
      const requestsBeforeTrigger = provider.requests.length
      const eventsBeforeTrigger = sdk2.events.length
      await sdk2.prompt(id, TRIGGER_PROMPT)
      await sdk2.wait(id)
      const triggerReason = sessionSettled(sdk2, id)
      const triggerError = errorOf(triggerReason)
      const triggerEvents = sdk2.events
        .slice(eventsBeforeTrigger)
        .filter((event) => event.sessionId === id)
      checks.push(
        check(
          triggerReason?.['kind'] === 'error' &&
            (triggerError.code === 'NATIVE_UNSUPPORTED' ||
              triggerError.message.includes('native compaction')),
          `high-pressure strict turn stops with a native error (${triggerError.code || triggerError.message})`,
        ),
      )
      checks.push(
        check(
          provider.requests.length === requestsBeforeTrigger &&
            !provider.requests.some(
              (request) => request.endpoint === 'responses' && promptHas(request, TRIGGER_PROMPT),
            ) &&
            !provider.requests.some((request) => isSummaryRequest(request)),
          'high-pressure strict refusal dispatches no provider request and no summary',
        ),
      )
      checks.push(
        check(
          bigEvents.length === 1 &&
            triggerEvents.every((event) => event.type !== 'compaction/start') &&
            triggerEvents.every((event) => event.type !== 'compaction/end') &&
            pruneEvents(sdk2, id).length === 0,
          'strict refusal leaves the existing window and appended history intact without rewrite',
        ),
      )
      return checks
    } finally {
      await sdk1?.kill().catch(() => undefined)
      await sdk2?.kill().catch(() => undefined)
      await provider.close()
    }
  },
}
