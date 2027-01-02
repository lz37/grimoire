import fs from 'node:fs'
import path from 'node:path'

import { object } from '../harness/arguments.ts'

import { check } from './assertions.ts'
import {
  bootLocal,
  compactionEnds,
  compactionStarts,
  isSummaryRequest,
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
import type { LocalContext, LocalScenario } from './local-kit.ts'
import type { ProviderHandler } from './provider.ts'

const SEED_PROMPT = 'LOCAL-CONFIG-SEED read the large result'
const NEXT_PROMPT = 'LOCAL-CONFIG-NEXT re-evaluate changed config'
const UNLOAD_BIG_PROMPT = 'LOCAL-UNLOAD-BIG read another large result'
const SEED_CALL = 'call_local_config_seed'
const UNLOAD_CALL = 'call_local_unload_big'
const MIDDLE = 'CONFIG-MIDDLE-MARKER'

function largeFile(marker: string): string {
  const rows: string[] = []
  for (let index = 1; index <= 30; index += 1) {
    const pad = `line ${String(index)} ${'config local compaction payload '.repeat(30)}`.slice(
      0,
      680,
    )
    rows.push(index > 4 && index < 26 ? `${pad} ${marker}` : pad)
  }
  return `${rows.join('\n')}\n`
}

export const localConfigScenario: LocalScenario = {
  id: 'local-config-unload',
  description:
    'Changed YAML policy is re-evaluated on the next pressure without a boot probe, and a profile without the plugin performs no maintenance or summary on new large results.',
  async run(ctx: LocalContext): Promise<Check[]> {
    const layout = localLayout(ctx)
    const seedFile = path.join(layout.ws, 'config-seed.txt')
    const unloadFile = path.join(layout.ws, 'config-unload.txt')
    fs.writeFileSync(seedFile, largeFile(MIDDLE))
    fs.writeFileSync(unloadFile, largeFile('UNLOAD-MIDDLE-MARKER'))

    const handler: ProviderHandler = (request) => {
      if (isSummaryRequest(request)) {
        return {
          kind: 'error',
          status: 500,
          body: { error: { message: 'paid summary must not run', type: 'server_error' } },
        }
      }
      if (promptHas(request, UNLOAD_BIG_PROMPT)) {
        const output = outputText(request, UNLOAD_CALL)
        if (output.length > 0)
          return {
            kind: 'items',
            items: [assistantMessage('msg_local_unload_done', 'unload done')],
          }
        return {
          kind: 'items',
          items: [
            functionCallItem('fc_local_unload_read', UNLOAD_CALL, 'read', {
              file_path: unloadFile,
            }),
          ],
        }
      }
      if (promptHas(request, SEED_PROMPT)) {
        const output = outputText(request, SEED_CALL)
        if (output.length > 0)
          return {
            kind: 'items',
            items: [assistantMessage('msg_local_config_seed_done', 'seed done')],
          }
        return {
          kind: 'items',
          items: [
            functionCallItem('fc_local_config_seed', SEED_CALL, 'read', { file_path: seedFile }),
          ],
        }
      }
      if (promptHas(request, NEXT_PROMPT)) {
        return {
          kind: 'items',
          items: [assistantMessage('msg_local_config_next_done', 'next done')],
        }
      }
      return {
        kind: 'items',
        items: [assistantMessage('msg_local_config_unexpected', 'unexpected')],
      }
    }

    const provider = await startLocalProvider(ctx, handler, { name: 'config-unload' })
    const model = { contextWindow: 131_072, maxTokens: 512, input: ['text'] as const }
    const highPatch = writeLocalPatch(ctx.logDir, 'local-config-high-patch', {
      baseURL: provider.baseURL,
      model,
      config: [
        'method: auto',
        'allowSummary: false',
        'archive: true',
        'maxResultTokens: 50000',
        'trigger: 0.9',
        'target: 0.8',
        'coldTarget: 0.7',
      ].join('\n'),
    })
    const lowPatch = writeLocalPatch(ctx.logDir, 'local-config-low-patch', {
      baseURL: provider.baseURL,
      model,
      config: [
        'method: auto',
        'allowSummary: false',
        'archive: true',
        'maxResultTokens: 50000',
        'trigger: 0.1',
        'target: 0.09',
        'coldTarget: 0.08',
      ].join('\n'),
    })
    const unloadedPatch = writeLocalPatch(ctx.logDir, 'local-config-unloaded-patch', {
      baseURL: provider.baseURL,
      model,
      unloaded: true,
      web: true,
    })
    const checks: Check[] = []
    let sdk1: SdkClient | undefined
    let sdk2: SdkClient | undefined
    let sdk3: SdkClient | undefined
    const id = 'session-local-config'
    try {
      sdk1 = await bootLocal(ctx, layout, { boot: 1, patchPath: highPatch })
      await sdk1.prompt(id, SEED_PROMPT)
      await sdk1.wait(id)
      const seedRequest = provider.requests.findLast((request) => promptHas(request, SEED_PROMPT))
      const seedShown = seedRequest === undefined ? '' : outputText(seedRequest, SEED_CALL)
      checks.push(
        check(
          seedShown.includes(MIDDLE) &&
            pruneEvents(sdk1, id).length === 0 &&
            compactionStarts(sdk1, id).length === 0,
          'high-threshold config keeps the full output and performs no maintenance',
        ),
      )
      await sdk1.shutdown()
      sdk1 = undefined
      const afterBoot1 = provider.requests.length

      sdk2 = await bootLocal(ctx, layout, { boot: 2, patchPath: lowPatch })
      await sdk2.resume(id)
      const requestsBeforeNext = provider.requests.length
      checks.push(
        check(
          requestsBeforeNext === afterBoot1,
          'loading the changed config sends no provider probe before a prompt',
        ),
      )
      await sdk2.prompt(id, NEXT_PROMPT)
      await sdk2.wait(id)
      const nextRequests = provider.requests.slice(requestsBeforeNext)
      const nextRequest = nextRequests.find((request) => promptHas(request, NEXT_PROMPT))
      const nextShown = nextRequest === undefined ? '' : outputText(nextRequest, SEED_CALL)
      checks.push(
        check(
          nextRequests.length === 1 &&
            nextShown.includes('[... excerpt ...]') &&
            !nextShown.includes(MIDDLE) &&
            nextShown.includes('Recover: read_history(') &&
            pruneEvents(sdk2, id).length >= 1 &&
            !nextRequests.some((request) => isSummaryRequest(request)),
          'changed low-threshold config compacts on the next request without extra model inference',
        ),
      )
      await sdk2.shutdown()
      sdk2 = undefined
      const afterBoot2 = provider.requests.length

      sdk3 = await bootLocal(ctx, layout, { boot: 3, patchPath: unloadedPatch })
      await sdk3.resume(id)
      const beforeUnload = provider.requests.length
      checks.push(
        check(beforeUnload === afterBoot2, 'unloaded profile boot performs no provider request'),
      )
      await sdk3.prompt(id, UNLOAD_BIG_PROMPT)
      await sdk3.wait(id)
      const unloadRequests = provider.requests.slice(beforeUnload)
      const unloadRequest = unloadRequests.findLast((request) =>
        promptHas(request, UNLOAD_BIG_PROMPT),
      )
      const unloadShown = unloadRequest === undefined ? '' : outputText(unloadRequest, UNLOAD_CALL)
      checks.push(
        check(
          unloadRequests.length === 2 &&
            unloadShown.includes('UNLOAD-MIDDLE-MARKER') &&
            !unloadShown.includes('[... excerpt ...]') &&
            pruneEvents(sdk3, id).length === 0 &&
            compactionStarts(sdk3, id).length === 0 &&
            compactionEnds(sdk3, id).length === 0 &&
            !unloadRequests.some((request) => isSummaryRequest(request)),
          'unloaded profile keeps the new large tool result intact and records no compaction',
        ),
      )
      checks.push(
        check(
          unloadRequest !== undefined &&
            JSON.stringify(unloadRequest.body).includes('Recover: read_history('),
          'previously committed local replacement remains in the resumed history after unload',
        ),
      )
      const stockRequests = provider.requests.length
      const stock = await sdk3.webCommand(id, '/compact help')
      await sdk3.wait(id)
      const stockResult = stock['result']
      checks.push(
        check(
          object(stockResult) &&
            stockResult['kind'] === 'error' &&
            typeof stockResult['text'] === 'string' &&
            stockResult['text'].includes('Usage: /compact (no arguments)') &&
            provider.requests.length === stockRequests &&
            pruneEvents(sdk3, id).length === 0 &&
            compactionStarts(sdk3, id).length === 0 &&
            compactionEnds(sdk3, id).length === 0,
          'unloaded profile keeps the stock /compact command instead of the plugin takeover',
        ),
      )
      return checks
    } finally {
      await sdk1?.kill().catch(() => undefined)
      await sdk2?.kill().catch(() => undefined)
      await sdk3?.kill().catch(() => undefined)
      await provider.close()
    }
  },
}
