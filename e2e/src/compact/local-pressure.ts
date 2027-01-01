import { check } from './assertions.ts'
import {
  bootLocal,
  compactionEnds,
  compactionStarts,
  isSummaryRequest,
  lastPrompt,
  localLayout,
  promptHas,
  startLocalProvider,
  writeNativeLocalPatch,
} from './local-kit.ts'
import { assistantMessage, compactionItem, opacity } from './protocol.ts'

import type { Check } from './assertions.ts'
import type { SdkClient } from './dsh.ts'
import type { LocalContext, LocalScenario } from './local-kit.ts'
import type { ProviderHandler } from './provider.ts'

const PROVIDER = 'native-responses'
const SEED_PROMPT = 'LOCAL-PRESSURE-SEED write the long note'
const TRIGGER_PROMPT = 'LOCAL-PRESSURE-TRIGGER pressure above low threshold'
const BELOW_PROMPT = 'LOCAL-PRESSURE-BELOW small note below threshold'
const BIG_NOTE = 'PRESSURE-BIG-NOTE-MARKER'
const WINDOW_TEXT = 'NATIVE-PRESSURE-WINDOW-MARKER'
const CMP_VALUE = opacity('local_pressure_window')

function bigNote(): string {
  return `${BIG_NOTE} ${'native pressure context sentence. '.repeat(900)}`
}

function handler(): ProviderHandler {
  return (request) => {
    if (request.endpoint === 'compact') {
      return {
        kind: 'window',
        responseId: 'resp_local_pressure_compact',
        output: [
          compactionItem('cmp_local_pressure_window', CMP_VALUE),
          assistantMessage('msg_local_pressure_window', WINDOW_TEXT),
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
    if (promptHas(request, BELOW_PROMPT)) {
      return { kind: 'items', items: [assistantMessage('msg_local_pressure_below', 'below done')] }
    }
    if (promptHas(request, SEED_PROMPT)) {
      return { kind: 'items', items: [assistantMessage('msg_local_pressure_seed', bigNote())] }
    }
    if (promptHas(request, TRIGGER_PROMPT)) {
      return { kind: 'items', items: [assistantMessage('msg_local_pressure_trigger', 'done')] }
    }
    return {
      kind: 'items',
      items: [assistantMessage('msg_local_pressure_unexpected', 'unexpected')],
    }
  }
}

export const localPressureScenario: LocalScenario = {
  id: 'local-pressure-explicit',
  description:
    'Native Responses with allowExplicitCompaction under a low configured pressure threshold: pre-step pressure runs one explicit /responses/compact before the over-threshold request, preserves below-threshold turns, and sends no paid summary.',
  async run(ctx: LocalContext): Promise<Check[]> {
    const layout = localLayout(ctx, { extraEnv: { NATIVE_TEST_KEY: 'synthetic-native-key' } })
    const provider = await startLocalProvider(ctx, handler(), {
      name: 'pressure-explicit',
      model: 'fixture-model',
    })
    const patch = writeNativeLocalPatch(ctx.logDir, 'local-pressure-explicit-patch', {
      provider: PROVIDER,
      baseURL: provider.baseURL,
      model: 'fixture-model',
      contextWindow: 131_072,
      maxOutputTokens: 512,
      allowExplicitCompaction: true,
      policy: [
        'mode: auto',
        'method: auto',
        'allowSummary: false',
        'archive: true',
        'trigger: 0.1',
        'target: 0.09',
        'coldTarget: 0.08',
      ].join('\n'),
    })
    const checks: Check[] = []
    let sdk: SdkClient | undefined
    try {
      sdk = await bootLocal(ctx, layout, {
        boot: 1,
        patchPath: patch,
        provider: PROVIDER,
        model: 'fixture-model',
      })

      const belowId = 'session-local-pressure-below'
      await sdk.prompt(belowId, BELOW_PROMPT)
      await sdk.wait(belowId)
      checks.push(
        check(
          provider.requests.every((request) => request.endpoint !== 'compact') &&
            compactionStarts(sdk, belowId).length === 0,
          'below-threshold native turn sends no compaction request',
        ),
      )

      const id = 'session-local-pressure'
      await sdk.prompt(id, SEED_PROMPT)
      await sdk.wait(id)
      const beforeTrigger = provider.requests.length
      await sdk.prompt(id, TRIGGER_PROMPT)
      await sdk.wait(id)
      const batch = provider.requests.slice(beforeTrigger)
      const compactRequest = batch.find((request) => request.endpoint === 'compact')
      const compactIndex =
        compactRequest === undefined ? -1 : provider.requests.indexOf(compactRequest)
      const triggerRequest = batch.find(
        (request) => request.endpoint === 'responses' && promptHas(request, TRIGGER_PROMPT),
      )
      checks.push(
        check(
          compactRequest !== undefined &&
            JSON.stringify(compactRequest.body).includes(BIG_NOTE) &&
            !JSON.stringify(compactRequest.body).includes('CONTEXT CHECKPOINT COMPACTION'),
          'pre-step pressure issues the native explicit /responses/compact with the over-threshold history',
        ),
      )
      checks.push(
        check(
          triggerRequest !== undefined &&
            compactIndex !== -1 &&
            provider.requests.indexOf(triggerRequest) > compactIndex &&
            JSON.stringify(triggerRequest.body).includes(CMP_VALUE) &&
            JSON.stringify(triggerRequest.body).includes(WINDOW_TEXT) &&
            !JSON.stringify(triggerRequest.body).includes(BIG_NOTE) &&
            promptHas(triggerRequest, TRIGGER_PROMPT),
          'normal request after explicit pressure carries the new native window instead of the old note',
        ),
      )
      checks.push(
        check(
          compactionStarts(sdk, id).length === 1 &&
            compactionEnds(sdk, id).length === 1 &&
            compactionEnds(sdk, id).every((end) => end.data['error'] === undefined),
          'real session records one successful explicit pre-step compaction',
        ),
      )
      checks.push(
        check(
          provider.requests.filter((request) => isSummaryRequest(request)).length === 0 &&
            triggerRequest !== undefined &&
            lastPrompt(triggerRequest).includes(TRIGGER_PROMPT),
          'paid summary is disabled and no summary request is sent',
        ),
      )
      return checks
    } finally {
      await sdk?.kill().catch(() => undefined)
      await provider.close()
    }
  },
}
