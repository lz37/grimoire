import fs from 'node:fs'
import path from 'node:path'

import { check } from './assertions.ts'
import {
  bootLocal,
  compactionEnds,
  compactionStarts,
  eventsOf,
  isSummaryRequest,
  lastPrompt,
  localLayout,
  outputText,
  promptHas,
  pruneEvents,
  startLocalProvider,
  writeLocalPatch,
} from './local-kit.ts'
import { assistantMessage, functionCallItem } from './protocol.ts'

import type { Check } from './assertions.ts'
import type { SdkClient } from './dsh.ts'
import type { LocalContext, LocalLayout, LocalScenario } from './local-kit.ts'
import type { ProviderHandler } from './provider.ts'

const TOOL_PROMPT = 'LOCAL-SUM-TOOL read the large result'
const TOOL_CALL = 'call_local_sum_tool'
const TOOL_MIDDLE = 'SUMMARY-TOOL-MIDDLE-MARKER'
const SEED_PROMPT = 'LOCAL-SUM-SEED remember the large note'
const TRIGGER_PROMPT = 'LOCAL-SUM-TRIGGER continue after the large note'
const AFTER_PROMPT = 'LOCAL-SUM-AFTER small follow-up'
const BIG_NOTE = 'SUMMARY-BIG-NOTE-MARKER'
const SUMMARY_TEXT = 'SUMMARY-OUTPUT-MARKER condensed earlier note'
const DISABLED_PROMPT = 'LOCAL-SUM-DISABLED large assistant note'
const DISABLED_TRIGGER = 'LOCAL-SUM-DISABLED-TRIGGER paid summary is disabled'

function largeLines(marker: string, lines: number, width: number): string {
  const rows: string[] = []
  for (let index = 1; index <= lines; index += 1) {
    const pad = `row ${String(index)} ${'local summary payload '.repeat(50)}`.slice(0, width)
    rows.push(index > 4 && index < lines - 4 ? `${pad} ${marker}` : pad)
  }
  return `${rows.join('\n')}\n`
}

function largeNote(marker: string): string {
  return `${marker} ${'summary context sentence. '.repeat(900)}`
}

function summaryReply() {
  return {
    kind: 'items' as const,
    items: [assistantMessage('msg_local_sum_summary', SUMMARY_TEXT)],
  }
}

function combinedHandler(largeFile: string): ProviderHandler {
  return (request) => {
    if (isSummaryRequest(request)) return summaryReply()
    if (promptHas(request, TOOL_PROMPT)) {
      const output = outputText(request, TOOL_CALL)
      if (output.length > 0)
        return { kind: 'items', items: [assistantMessage('msg_local_sum_tool_done', 'tool done')] }
      return {
        kind: 'items',
        items: [functionCallItem('fc_local_sum_tool', TOOL_CALL, 'read', { file_path: largeFile })],
      }
    }
    if (promptHas(request, SEED_PROMPT)) {
      return { kind: 'items', items: [assistantMessage('msg_local_sum_seed', largeNote(BIG_NOTE))] }
    }
    if (promptHas(request, TRIGGER_PROMPT)) {
      return { kind: 'items', items: [assistantMessage('msg_local_sum_trigger', 'triggered')] }
    }
    if (promptHas(request, AFTER_PROMPT)) {
      return { kind: 'items', items: [assistantMessage('msg_local_sum_after', 'after')] }
    }
    return { kind: 'items', items: [assistantMessage('msg_local_sum_unexpected', 'unexpected')] }
  }
}

function disabledHandler(): ProviderHandler {
  return (request) => {
    if (isSummaryRequest(request)) {
      return {
        kind: 'error',
        status: 500,
        body: { error: { message: 'summary must stay disabled', type: 'server_error' } },
      }
    }
    if (promptHas(request, DISABLED_PROMPT)) {
      return {
        kind: 'items',
        items: [assistantMessage('msg_local_sum_disabled', largeNote(BIG_NOTE))],
      }
    }
    if (promptHas(request, DISABLED_TRIGGER)) {
      return { kind: 'items', items: [assistantMessage('msg_local_sum_disabled_trigger', 'done')] }
    }
    return { kind: 'items', items: [assistantMessage('msg_local_sum_unexpected', 'unexpected')] }
  }
}

async function withBoot(
  ctx: LocalContext,
  layout: LocalLayout,
  options: {
    readonly boot: number
    readonly patchName: string
    readonly baseURL: string
    readonly config: string
    readonly model: { readonly contextWindow: number; readonly maxTokens?: number }
  },
  body: (boot: { readonly sdk: SdkClient; readonly layout: LocalLayout }) => Promise<void>,
): Promise<void> {
  const patchPath = writeLocalPatch(ctx.logDir, options.patchName, {
    baseURL: options.baseURL,
    model: options.model,
    config: options.config,
  })
  const sdk = await bootLocal(ctx, layout, { boot: options.boot, patchPath })
  try {
    await body({ sdk, layout })
  } finally {
    await sdk.kill().catch(() => undefined)
  }
}

export const localSummaryScenario: LocalScenario = {
  id: 'local-summary-vs-shake',
  description:
    'Low-threshold auto route: Shake alone meets the recovery goal without paid summary; a large assistant note uses dsh text summary; with allowSummary disabled no hidden summary or rewrite happens.',
  async run(ctx: LocalContext): Promise<Check[]> {
    const layout = localLayout(ctx)
    const largeFile = path.join(layout.ws, 'summary-large.txt')
    fs.writeFileSync(largeFile, largeLines(TOOL_MIDDLE, 30, 680))
    const model = { contextWindow: 131_072, maxTokens: 512, input: ['text'] as const }
    const checks: Check[] = []

    const provider = await startLocalProvider(ctx, combinedHandler(largeFile), {
      name: 'summary-auto',
    })
    const configAuto = [
      'method: auto',
      'allowSummary: true',
      'archive: true',
      'maxResultTokens: 128',
      'trigger: 0.1',
      'target: 0.09',
      'coldTarget: 0.08',
    ].join('\n')
    try {
      await withBoot(
        ctx,
        layout,
        {
          boot: 1,
          patchName: 'local-summary-auto-patch',
          baseURL: provider.baseURL,
          config: configAuto,
          model,
        },
        async ({ sdk }) => {
          const toolId = 'session-local-sum-tool'
          await sdk.prompt(toolId, TOOL_PROMPT)
          await sdk.wait(toolId)
          const toolRequests = provider.requests.filter((request) =>
            promptHas(request, TOOL_PROMPT),
          )
          const withOutput = toolRequests.find(
            (request) => outputText(request, TOOL_CALL).length > 0,
          )
          const shown = withOutput === undefined ? '' : outputText(withOutput, TOOL_CALL)
          checks.push(
            check(
              shown.includes('[... excerpt ...]') &&
                !shown.includes(TOOL_MIDDLE) &&
                shown.includes('Recover: read_history('),
              'automatic Shake reduces the tool result below the configured low threshold',
            ),
          )
          checks.push(
            check(
              !provider.requests.some((request) => isSummaryRequest(request)) &&
                pruneEvents(sdk, toolId).length >= 1,
              'Shake reaching the recovery goal sends no paid summary request',
            ),
          )

          const noteId = 'session-local-sum-note'
          const beforeNote = provider.requests.length
          await sdk.prompt(noteId, SEED_PROMPT)
          await sdk.wait(noteId)
          await sdk.prompt(noteId, TRIGGER_PROMPT)
          await sdk.wait(noteId)
          const noteRequests = provider.requests.slice(beforeNote)
          const summaryRequests = noteRequests.filter((request) => isSummaryRequest(request))
          const summaryRequest = summaryRequests[0]
          const triggerRequest = noteRequests.find(
            (request) => !isSummaryRequest(request) && promptHas(request, TRIGGER_PROMPT),
          )
          checks.push(
            check(
              summaryRequests.length === 1 &&
                summaryRequest !== undefined &&
                JSON.stringify(summaryRequest.body).includes(BIG_NOTE) &&
                Array.isArray(summaryRequest.body['tools']) &&
                lastPrompt(summaryRequest).includes('CONTEXT CHECKPOINT COMPACTION'),
              'pressure over the large assistant note issues exactly one dsh summary request replaying the shadowed conversation span',
            ),
          )
          checks.push(
            check(
              triggerRequest !== undefined &&
                !JSON.stringify(triggerRequest.body).includes(BIG_NOTE) &&
                JSON.stringify(triggerRequest.body).includes(SUMMARY_TEXT) &&
                promptHas(triggerRequest, TRIGGER_PROMPT),
              'next normal request after summary carries the checkpoint instead of the shadowed note',
            ),
          )
          const events = eventsOf(sdk, noteId)
          checks.push(
            check(
              compactionStarts(sdk, noteId).length === 1 &&
                compactionEnds(sdk, noteId).length === 1 &&
                compactionEnds(sdk, noteId).every((end) => end.data['error'] === undefined) &&
                events.some(
                  (event) =>
                    event.type === 'compaction/summary' &&
                    JSON.stringify(event.data).includes(SUMMARY_TEXT),
                ),
              'real session records one successful compaction with the scripted summary text',
            ),
          )
          await sdk.prompt(noteId, AFTER_PROMPT)
          await sdk.wait(noteId)
          checks.push(
            check(
              provider.requests.filter((request) => isSummaryRequest(request)).length === 1,
              'later below-threshold turn performs no additional summary inference',
            ),
          )
        },
      )
    } finally {
      await provider.close()
    }

    const disabledProvider = await startLocalProvider(ctx, disabledHandler(), {
      name: 'summary-disabled',
    })
    const configDisabled = [
      'method: auto',
      'allowSummary: false',
      'archive: true',
      'trigger: 0.1',
      'target: 0.05',
      'coldTarget: 0.04',
    ].join('\n')
    try {
      await withBoot(
        ctx,
        layout,
        {
          boot: 2,
          patchName: 'local-summary-disabled-patch',
          baseURL: disabledProvider.baseURL,
          config: configDisabled,
          model,
        },
        async ({ sdk }) => {
          const id = 'session-local-sum-disabled'
          await sdk.prompt(id, DISABLED_PROMPT)
          await sdk.wait(id)
          await sdk.prompt(id, DISABLED_TRIGGER)
          await sdk.wait(id)
          const requests = disabledProvider.requests
          const triggerRequest = requests.findLast(
            (request) => !isSummaryRequest(request) && promptHas(request, DISABLED_TRIGGER),
          )
          checks.push(
            check(
              requests.filter((request) => isSummaryRequest(request)).length === 0 &&
                triggerRequest !== undefined &&
                JSON.stringify(triggerRequest.body).includes(BIG_NOTE) &&
                compactionEnds(sdk, id).length === 0,
              'allowSummary:false sends no summary, keeps the original history and records no checkpoint',
            ),
          )
          checks.push(
            check(
              compactionStarts(sdk, id).length === 0 && pruneEvents(sdk, id).length === 0,
              'paid-summary-disabled pressure path silently rewrites nothing locally',
            ),
          )
        },
      )
    } finally {
      await disabledProvider.close()
    }
    return checks
  },
}
