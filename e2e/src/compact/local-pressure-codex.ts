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
import type { JsonRecord } from './protocol.ts'
import type { CapturedRequest, ProviderHandler } from './provider.ts'

const PROVIDER = 'native-codex'
const CODE = { token: 'fixture-bearer', accountId: 'fixture-account' }
const SEED_PROMPT = 'LOCAL-CODEX-SEED write the long note'
const TRIGGER_PROMPT = 'LOCAL-CODEX-TRIGGER pressure above low threshold'
const BELOW_PROMPT = 'LOCAL-CODEX-BELOW small note below threshold'
const BIG_NOTE = 'CODEX-PRESSURE-BIG-NOTE-MARKER'
const WINDOW_TEXT = 'CODEX-PRESSURE-WINDOW-MARKER'
const CMP_VALUE = opacity('local_codex_pressure_window')

function bigNote(): string {
  return `${BIG_NOTE} ${'codex pressure context sentence. '.repeat(900)}`
}

function lastInputType(request: CapturedRequest): string | undefined {
  const input = request.body['input']
  if (!Array.isArray(input) || input.length === 0) return undefined
  const last: unknown = input.at(-1)
  if (last === null || typeof last !== 'object') return undefined
  const type = (last as JsonRecord)['type']
  return typeof type === 'string' ? type : undefined
}

function handler(): ProviderHandler {
  return (request) => {
    if (isSummaryRequest(request)) {
      return {
        kind: 'error',
        status: 500,
        body: { error: { message: 'paid summary must not run', type: 'server_error' } },
      }
    }
    if (request.endpoint !== 'codex') {
      return {
        kind: 'error',
        status: 400,
        body: {
          error: { message: 'unexpected non-codex endpoint', type: 'invalid_request_error' },
        },
      }
    }
    if (lastInputType(request) === 'compaction_trigger') {
      return {
        kind: 'items',
        responseId: 'resp_local_codex_pressure_compact',
        terminalEvent: 'response.done',
        items: [
          compactionItem('cmp_local_codex_window', CMP_VALUE),
          assistantMessage('msg_local_codex_window', WINDOW_TEXT),
        ],
      }
    }
    if (promptHas(request, BELOW_PROMPT)) {
      return { kind: 'items', items: [assistantMessage('msg_local_codex_below', 'below done')] }
    }
    if (promptHas(request, SEED_PROMPT)) {
      return { kind: 'items', items: [assistantMessage('msg_local_codex_seed', bigNote())] }
    }
    if (promptHas(request, TRIGGER_PROMPT)) {
      return { kind: 'items', items: [assistantMessage('msg_local_codex_trigger', 'done')] }
    }
    return { kind: 'items', items: [assistantMessage('msg_local_codex_unexpected', 'unexpected')] }
  }
}

function header(request: CapturedRequest, name: string): string {
  const value = request.headers[name]
  return Array.isArray(value) ? (value[0] ?? '') : (value ?? '')
}

export const localPressureCodexScenario: LocalScenario = {
  id: 'local-pressure-codex',
  description:
    'Codex native route under a low configured pressure threshold: pre-step pressure runs one same-account compaction_trigger exchange before the over-threshold codex request, preserves below-threshold turns, and sends no paid summary.',
  async run(ctx: LocalContext): Promise<Check[]> {
    const layout = localLayout(ctx, {
      extraEnv: {
        CODEX_FIXTURE_AUTH: JSON.stringify({
          accessToken: CODE.token,
          accountId: CODE.accountId,
        }),
      },
    })
    const provider = await startLocalProvider(ctx, handler(), {
      name: 'pressure-codex',
      model: 'fixture-model',
      codex: { enforceAuth: true, token: CODE.token, accountId: CODE.accountId },
    })
    const patch = writeNativeLocalPatch(ctx.logDir, 'local-pressure-codex-patch', {
      provider: PROVIDER,
      protocol: 'codex',
      baseURL: `${provider.origin}/backend-api/codex`,
      model: 'fixture-model',
      contextWindow: 131_072,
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

      const belowId = 'session-local-codex-below'
      await sdk.prompt(belowId, BELOW_PROMPT)
      await sdk.wait(belowId)
      checks.push(
        check(
          provider.requests.every((request) => lastInputType(request) !== 'compaction_trigger') &&
            compactionStarts(sdk, belowId).length === 0,
          'below-threshold Codex turn sends no compaction_trigger request',
        ),
      )

      const id = 'session-local-codex-pressure'
      await sdk.prompt(id, SEED_PROMPT)
      await sdk.wait(id)
      const beforeTrigger = provider.requests.length
      await sdk.prompt(id, TRIGGER_PROMPT)
      await sdk.wait(id)
      const batch = provider.requests.slice(beforeTrigger)
      const triggerCompaction = batch.find(
        (request) => lastInputType(request) === 'compaction_trigger',
      )
      const compactIndex =
        triggerCompaction === undefined ? -1 : provider.requests.indexOf(triggerCompaction)
      const triggerRequest = batch.find(
        (request) =>
          lastInputType(request) !== 'compaction_trigger' && promptHas(request, TRIGGER_PROMPT),
      )
      checks.push(
        check(
          triggerCompaction !== undefined &&
            triggerCompaction.endpoint === 'codex' &&
            header(triggerCompaction, 'authorization') === `Bearer ${CODE.token}` &&
            header(triggerCompaction, 'chatgpt-account-id') === CODE.accountId &&
            JSON.stringify(triggerCompaction.body).includes(BIG_NOTE) &&
            !JSON.stringify(triggerCompaction.body).includes('CONTEXT CHECKPOINT COMPACTION'),
          'pre-step pressure sends one same-account codex compaction_trigger with the over-threshold history',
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
          'next codex request carries the compacted native window instead of the old note',
        ),
      )
      checks.push(
        check(
          compactionStarts(sdk, id).length === 1 &&
            compactionEnds(sdk, id).length === 1 &&
            compactionEnds(sdk, id).every((end) => end.data['error'] === undefined),
          'real session records one successful Codex pre-step compaction',
        ),
      )
      checks.push(
        check(
          provider.requests.every((request) => request.endpoint === 'codex') &&
            provider.requests.filter((request) => isSummaryRequest(request)).length === 0 &&
            triggerRequest !== undefined &&
            lastPrompt(triggerRequest).includes(TRIGGER_PROMPT),
          'Codex profile stays on the Codex endpoint, sends no summary, and keeps the newest prompt',
        ),
      )
      return checks
    } finally {
      await sdk?.kill().catch(() => undefined)
      await provider.close()
    }
  },
}
