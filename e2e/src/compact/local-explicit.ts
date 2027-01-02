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
import type { JsonRecord } from './protocol.ts'
import type { ProviderHandler } from './provider.ts'

const SEED_PROMPT = 'LOCAL-EXPLICIT-SEED read the large result below threshold'
const AFTER_PROMPT = 'LOCAL-EXPLICIT-AFTER continue after manual compaction'
const CALL = 'call_local_explicit_read'
const MIDDLE = 'EXPLICIT-MIDDLE-MARKER'

function largeFile(): string {
  const rows: string[] = []
  for (let index = 1; index <= 30; index += 1) {
    const pad = `line ${String(index)} ${'explicit local compaction payload '.repeat(30)}`.slice(
      0,
      680,
    )
    rows.push(index > 4 && index < 26 ? `${pad} ${MIDDLE}` : pad)
  }
  return `${rows.join('\n')}\n`
}

export const localExplicitScenario: LocalScenario = {
  id: 'local-explicit-compact',
  description:
    'Below the configured pressure threshold, explicit /compact runs local Shake without a model summary request and the next provider request keeps the reduced output plus recovery reference.',
  async run(ctx: LocalContext): Promise<Check[]> {
    const layout = localLayout(ctx)
    const file = path.join(layout.ws, 'explicit-large.txt')
    fs.writeFileSync(file, largeFile())

    const handler: ProviderHandler = (request) => {
      if (isSummaryRequest(request)) {
        return {
          kind: 'error',
          status: 500,
          body: { error: { message: 'paid summary must not run', type: 'server_error' } },
        }
      }
      if (promptHas(request, SEED_PROMPT)) {
        const output = outputText(request, CALL)
        if (output.length > 0)
          return { kind: 'items', items: [assistantMessage('msg_local_exp_done', 'seed done')] }
        return {
          kind: 'items',
          items: [functionCallItem('fc_local_exp_read', CALL, 'read', { file_path: file })],
        }
      }
      if (promptHas(request, AFTER_PROMPT)) {
        return { kind: 'items', items: [assistantMessage('msg_local_exp_after', 'after done')] }
      }
      return { kind: 'items', items: [assistantMessage('msg_local_exp_unexpected', 'unexpected')] }
    }

    const provider = await startLocalProvider(ctx, handler, { name: 'explicit-compact' })
    const patchPath = writeLocalPatch(ctx.logDir, 'local-explicit-patch', {
      baseURL: provider.baseURL,
      model: { contextWindow: 131_072, maxTokens: 512, input: ['text'] },
      config: [
        'method: shake',
        'allowSummary: false',
        'archive: true',
        'maxResultTokens: 50000',
        'trigger: 0.9',
        'target: 0.8',
        'coldTarget: 0.7',
      ].join('\n'),
    })
    const checks: Check[] = []
    let sdk: SdkClient | undefined
    try {
      sdk = await bootLocal(ctx, layout, { boot: 1, patchPath })
      const id = 'session-local-explicit'
      await sdk.prompt(id, SEED_PROMPT)
      await sdk.wait(id)
      const beforeCompact = provider.requests
      const seedRequest = beforeCompact.findLast((request) => promptHas(request, SEED_PROMPT))
      const seedOutput = seedRequest === undefined ? '' : outputText(seedRequest, CALL)
      checks.push(
        check(
          seedOutput.includes(MIDDLE) &&
            pruneEvents(sdk, id).length === 0 &&
            compactionStarts(sdk, id).length === 0,
          'below-threshold seed turn sends the full output and performs no automatic Prune or checkpoint',
        ),
      )

      const requestsBefore = provider.requests.length
      let compactResult: JsonRecord | undefined
      let compactError: string | undefined
      try {
        compactResult = await sdk.query(id, '/compact')
        await sdk.wait(id)
      } catch (error) {
        compactError = error instanceof Error ? error.message : String(error)
      }
      const execution = compactResult?.['execution']
      const result = object(execution) ? execution['result'] : undefined
      checks.push(
        check(
          compactError === undefined &&
            compactResult !== undefined &&
            compactResult['kind'] === 'command' &&
            object(result) &&
            result['kind'] === 'success',
          `explicit /compact succeeds under paid-summary disabled (${compactError ?? 'no error'})`,
        ),
      )
      const compactText = object(result) && typeof result['text'] === 'string' ? result['text'] : ''
      const replacements = /(\d+)\s+replacements?/iu.exec(compactText)?.[1]
      checks.push(
        check(
          /shake/iu.test(compactText) &&
            !/no gain|no compactable/iu.test(compactText) &&
            replacements !== undefined &&
            Number(replacements) > 0 &&
            /tokens:\s*[\d,]+\s*->\s*[\d,]+/iu.test(compactText) &&
            /%\s*saved/iu.test(compactText),
          `bare /compact follows the configured shake route and reports actual changes (${compactText})`,
        ),
      )
      checks.push(
        check(
          provider.requests.length === requestsBefore &&
            provider.requests.filter((request) => isSummaryRequest(request)).length === 0,
          'manual Shake issues no extra model request',
        ),
      )
      checks.push(
        check(
          pruneEvents(sdk, id).length >= 1 &&
            compactionStarts(sdk, id).length === 0 &&
            compactionEnds(sdk, id).length === 0,
          'manual Shake records prune replacement without a summary checkpoint',
        ),
      )

      await sdk.prompt(id, AFTER_PROMPT)
      await sdk.wait(id)
      const afterRequest = provider.requests.findLast((request) => promptHas(request, AFTER_PROMPT))
      const afterOutput = afterRequest === undefined ? '' : outputText(afterRequest, CALL)
      checks.push(
        check(
          afterOutput.includes('[... excerpt ...]') &&
            !afterOutput.includes(MIDDLE) &&
            afterOutput.includes('Recover: read_history('),
          'next provider request carries the manually Shaken tool output and recovery reference',
        ),
      )
      checks.push(
        check(
          provider.requests.filter((request) => isSummaryRequest(request)).length === 0,
          'no paid summary inference happens before or after manual compaction',
        ),
      )
      return checks
    } finally {
      await sdk?.kill().catch(() => undefined)
      await provider.close()
    }
  },
}
