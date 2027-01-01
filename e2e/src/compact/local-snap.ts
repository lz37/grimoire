import { check } from './assertions.ts'
import {
  bootLocal,
  compactionEnds,
  compactionStarts,
  eventsOf,
  hasImageInput,
  isSummaryRequest,
  localLayout,
  promptHas,
  startLocalProvider,
  writeLocalPatch,
} from './local-kit.ts'
import { assistantMessage } from './protocol.ts'

import type { Check } from './assertions.ts'
import type { SdkClient } from './dsh.ts'
import type { LocalContext, LocalScenario } from './local-kit.ts'
import type { ProviderHandler } from './provider.ts'

const SEED_PROMPT = 'LOCAL-SNAP-SEED keep the long visual note'
const TRIGGER_PROMPT = 'LOCAL-SNAP-TRIGGER pressure after the visual note'
const AFTER_PROMPT = 'LOCAL-SNAP-AFTER follow up'
const NOTE_MARKER = 'SNAP-LARGE-NOTE-MARKER'
const SNAP_EXACT = 'Assistant history: read_history('

function largeNote(): string {
  return `${NOTE_MARKER} ${'snap visual context line with recoverable detail. '.repeat(900)}`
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
    if (promptHas(request, SEED_PROMPT)) {
      return { kind: 'items', items: [assistantMessage('msg_local_snap_seed', largeNote())] }
    }
    if (promptHas(request, TRIGGER_PROMPT)) {
      return { kind: 'items', items: [assistantMessage('msg_local_snap_trigger', 'triggered')] }
    }
    if (promptHas(request, AFTER_PROMPT)) {
      return { kind: 'items', items: [assistantMessage('msg_local_snap_after', 'after')] }
    }
    return { kind: 'items', items: [assistantMessage('msg_local_snap_unexpected', 'unexpected')] }
  }
}

export const localSnapScenario: LocalScenario = {
  id: 'local-snap-when-available',
  description:
    'Vision-capable route uses Snap under pressure (real image attachment in the next request and exact recovery index); a text-only route does not Snap and preserves the note when summary is disabled.',
  async run(ctx: LocalContext): Promise<Check[]> {
    const layout = localLayout(ctx)
    const checks: Check[] = []
    const config = [
      'method: auto',
      'allowSummary: false',
      'archive: true',
      'trigger: 0.1',
      'target: 0.095',
      'coldTarget: 0.09',
    ].join('\n')

    const visionProvider = await startLocalProvider(ctx, handler(), { name: 'snap-vision' })
    let visionSdk: SdkClient | undefined
    try {
      const patch = writeLocalPatch(ctx.logDir, 'local-snap-vision-patch', {
        baseURL: visionProvider.baseURL,
        model: { contextWindow: 131_072, maxTokens: 512, input: ['text', 'image'] },
        config,
      })
      visionSdk = await bootLocal(ctx, layout, { boot: 1, patchPath: patch })
      const id = 'session-local-snap-vision'
      await visionSdk.prompt(id, SEED_PROMPT)
      await visionSdk.wait(id)
      const beforeTrigger = visionProvider.requests.length
      await visionSdk.prompt(id, TRIGGER_PROMPT)
      await visionSdk.wait(id)
      const requests = visionProvider.requests.slice(beforeTrigger)
      const triggerRequest = requests.find(
        (request) => !isSummaryRequest(request) && promptHas(request, TRIGGER_PROMPT),
      )
      const starts = compactionStarts(visionSdk, id)
      const ends = compactionEnds(visionSdk, id)
      const compactionId = starts[0]?.data['compactionId']
      checks.push(
        check(
          starts.length === 1 &&
            typeof compactionId === 'string' &&
            compactionId.startsWith('snap-v1:') &&
            ends.length === 1 &&
            ends[0]?.data['error'] === undefined,
          'pressure on the vision route records one successful snap-v1 compaction',
        ),
      )
      checks.push(
        check(
          triggerRequest !== undefined &&
            hasImageInput(triggerRequest) &&
            !JSON.stringify(triggerRequest.body).includes(NOTE_MARKER) &&
            promptHas(triggerRequest, TRIGGER_PROMPT),
          'next provider request carries a real image block instead of the shadowed note text',
        ),
      )
      checks.push(
        check(
          triggerRequest !== undefined &&
            JSON.stringify(triggerRequest.body).includes(SNAP_EXACT) &&
            !isSummaryRequest(triggerRequest) &&
            visionProvider.requests.filter((request) => isSummaryRequest(request)).length === 0,
          'Snap keeps the exact recovery index and sends no paid summary request',
        ),
      )
      const summaryEvents = eventsOf(visionSdk, id).filter(
        (event) => event.type === 'compaction/summary',
      )
      checks.push(
        check(
          summaryEvents.length === 1 &&
            JSON.stringify(summaryEvents[0]?.data).includes('"type":"image"'),
          'real session stores the Snap page as an image block in compaction/summary',
        ),
      )
      await visionSdk.prompt(id, AFTER_PROMPT)
      await visionSdk.wait(id)
      const afterRequest = visionProvider.requests.findLast((request) =>
        promptHas(request, AFTER_PROMPT),
      )
      checks.push(
        check(
          afterRequest !== undefined &&
            hasImageInput(afterRequest) &&
            !JSON.stringify(afterRequest.body).includes(NOTE_MARKER),
          'a later below-threshold request still replays the Snap window',
        ),
      )
    } finally {
      await visionSdk?.kill().catch(() => undefined)
      await visionProvider.close()
    }

    const textProvider = await startLocalProvider(ctx, handler(), { name: 'snap-text-control' })
    let textSdk: SdkClient | undefined
    try {
      const patch = writeLocalPatch(ctx.logDir, 'local-snap-text-patch', {
        baseURL: textProvider.baseURL,
        model: { contextWindow: 131_072, maxTokens: 512, input: ['text'] },
        config,
      })
      textSdk = await bootLocal(ctx, layout, { boot: 2, patchPath: patch })
      const id = 'session-local-snap-text'
      await textSdk.prompt(id, SEED_PROMPT)
      await textSdk.wait(id)
      await textSdk.prompt(id, TRIGGER_PROMPT)
      await textSdk.wait(id)
      const triggerRequest = textProvider.requests.findLast((request) =>
        promptHas(request, TRIGGER_PROMPT),
      )
      checks.push(
        check(
          compactionStarts(textSdk, id).length === 0 &&
            compactionEnds(textSdk, id).length === 0 &&
            triggerRequest !== undefined &&
            !hasImageInput(triggerRequest) &&
            JSON.stringify(triggerRequest.body).includes(NOTE_MARKER),
          'text-only route never Snap-compacts and preserves the note when summary is disabled',
        ),
      )
      checks.push(
        check(
          textProvider.requests.filter((request) => isSummaryRequest(request)).length === 0,
          'text-only control sends no paid summary request',
        ),
      )
    } finally {
      await textSdk?.kill().catch(() => undefined)
      await textProvider.close()
    }
    return checks
  },
}
