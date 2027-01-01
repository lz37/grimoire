import fs from 'node:fs'
import path from 'node:path'

import { check } from './assertions.ts'
import {
  bootLocal,
  compactionEnds,
  isSummaryRequest,
  lastPrompt,
  localLayout,
  outputText,
  promptHas,
  pruneEvents,
  startLocalProvider,
  toolResultEvents,
  writeBundlePatch,
} from './local-kit.ts'
import { assistantMessage, functionCallItem } from './protocol.ts'

import type { Check } from './assertions.ts'
import type { SdkClient } from './dsh.ts'
import type { LocalContext, LocalScenario } from './local-kit.ts'
import type { ProviderHandler } from './provider.ts'

const SMALL_PROMPT = 'LOCAL-MINIMAL-SMALL read the small file'
const BIG_PROMPT = 'LOCAL-MINIMAL-BIG read the large file'
const RECOVER_PROMPT = 'LOCAL-MINIMAL-RECOVER read the archived result'
const SMALL_CALL = 'call_local_min_small'
const BIG_CALL = 'call_local_min_big'
const RECOVER_CALL = 'call_local_min_recover'
const SMALL_TEXT = 'SMALL-FILE-CONTENT local-minimal'
const MIDDLE_MARKER = 'OMITTED-MIDDLE-MARKER'
const ARCHIVE_MARKER = 'ARCHIVE-MIDDLE-MARKER'
const DIAGNOSTIC_MARKER = 'DIAGNOSTIC-KEPT-MARKER'

function syntheticLargeFile(): string {
  const lines: string[] = []
  for (let index = 1; index <= 64; index += 1) {
    const pad = `line ${String(index)} ${'synthetic-local-context '.repeat(28)}`.slice(0, 690)
    if (index === 1) lines.push(`HEAD-ALPHA ${pad}`)
    else if (index === 5) lines.push(`${pad} ${ARCHIVE_MARKER}`)
    else if (index === 32) lines.push(`error: ${DIAGNOSTIC_MARKER} ${pad}`)
    else if (index >= 20 && index <= 40) lines.push(`${pad} ${MIDDLE_MARKER}`)
    else lines.push(pad)
  }
  return `${lines.join('\n')}\n`
}

export const localMinimalScenario: LocalScenario = {
  id: 'local-minimal-config',
  description:
    'Packaged bundle with a no-script minimal YAML profile: default auto policy Shakes a large tool result, preserves below-threshold input, keeps recovery and never calls a paid summary.',
  async run(ctx: LocalContext): Promise<Check[]> {
    const layout = localLayout(ctx, {
      bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-sdk-app', 'dsh-modify-memory'],
    })
    const smallFile = path.join(layout.ws, 'small.txt')
    const largeFile = path.join(layout.ws, 'large.txt')
    fs.writeFileSync(smallFile, `${SMALL_TEXT}\n`)
    fs.writeFileSync(largeFile, syntheticLargeFile())

    let archiveSeq: number | undefined
    const handler: ProviderHandler = (request) => {
      if (isSummaryRequest(request)) {
        return {
          kind: 'error',
          status: 500,
          body: { error: { message: 'summary must be disabled', type: 'server_error' } },
        }
      }
      if (promptHas(request, RECOVER_PROMPT)) {
        const recovered = outputText(request, RECOVER_CALL)
        if (recovered.includes('Next: read_history(')) {
          return {
            kind: 'items',
            items: [assistantMessage('msg_local_min_recover_done', 'recovered original content')],
          }
        }
        if (archiveSeq === undefined) {
          return { kind: 'items', items: [assistantMessage('msg_local_min_none', 'no seq')] }
        }
        return {
          kind: 'items',
          items: [
            functionCallItem('fc_local_min_recover', RECOVER_CALL, 'read_history', {
              seq: archiveSeq,
            }),
          ],
        }
      }
      if (promptHas(request, BIG_PROMPT)) {
        const output = outputText(request, BIG_CALL)
        const match = /read_history\(\{"seq":(\d+)\}\)/u.exec(output)
        if (match?.[1] !== undefined) archiveSeq = Number(match[1])
        if (output.length > 0)
          return { kind: 'items', items: [assistantMessage('msg_local_min_big_done', 'big done')] }
        return {
          kind: 'items',
          items: [functionCallItem('fc_local_min_big', BIG_CALL, 'read', { file_path: largeFile })],
        }
      }
      if (promptHas(request, SMALL_PROMPT)) {
        const output = outputText(request, SMALL_CALL)
        if (output.length > 0)
          return { kind: 'items', items: [assistantMessage('msg_local_min_small_done', 'ok')] }
        return {
          kind: 'items',
          items: [
            functionCallItem('fc_local_min_small', SMALL_CALL, 'read', { file_path: smallFile }),
          ],
        }
      }
      return { kind: 'items', items: [assistantMessage('msg_local_min_unexpected', 'unexpected')] }
    }

    const provider = await startLocalProvider(ctx, handler)
    const patchPath = writeBundlePatch(ctx.logDir, 'local-minimal-patch', {
      baseURL: provider.baseURL,
      model: { contextWindow: 16_384, maxTokens: 512, input: ['text'] },
    })
    const checks: Check[] = []
    let sdk: SdkClient | undefined
    try {
      const patchText = fs.readFileSync(patchPath, 'utf8')
      checks.push(check(!patchText.includes('!!js'), 'minimal user patch contains no !!js script'))
      sdk = await bootLocal(ctx, layout, { boot: 1, patchPath })
      const smallId = 'session-local-minimal-small'
      await sdk.prompt(smallId, SMALL_PROMPT)
      await sdk.wait(smallId)
      const smallRequests = provider.requests.filter((request) => promptHas(request, SMALL_PROMPT))
      const smallOutput =
        smallRequests.length === 0 ? '' : outputText(smallRequests.at(-1)!, SMALL_CALL)
      checks.push(
        check(
          smallRequests.length >= 2 && smallOutput.includes(SMALL_TEXT),
          'below-threshold read keeps its full tool output in the next provider request',
        ),
      )
      checks.push(
        check(
          pruneEvents(sdk, smallId).length === 0 &&
            !provider.requests.some((request) => isSummaryRequest(request)),
          'below-threshold turn has no prune/compaction and no paid summary request',
        ),
      )

      const bigId = 'session-local-minimal-big'
      const beforeBig = provider.requests.length
      await sdk.prompt(bigId, BIG_PROMPT)
      await sdk.wait(bigId)
      const bigRequests = provider.requests.slice(beforeBig)
      const withBigOutput = bigRequests.find((request) => outputText(request, BIG_CALL).length > 0)
      const bigOutput = withBigOutput === undefined ? '' : outputText(withBigOutput, BIG_CALL)
      checks.push(
        check(
          bigOutput.includes('[... excerpt ...]') &&
            bigOutput.includes(DIAGNOSTIC_MARKER) &&
            !bigOutput.includes(MIDDLE_MARKER),
          'default automatic Shake excerpts the large result, keeps diagnostics and drops the middle',
        ),
      )
      checks.push(
        check(
          /Recover: read_history\(\{"seq":\d+\}\)/u.test(bigOutput) &&
            !provider.requests.some((request) => isSummaryRequest(request)),
          'Shaken result keeps a recovery reference and no summary request was sent',
        ),
      )
      const replacements = toolResultEvents(sdk, bigId).filter((event) =>
        JSON.stringify(event.data['message']).includes('Recover: read_history('),
      )
      checks.push(
        check(
          pruneEvents(sdk, bigId).length >= 1 &&
            toolResultEvents(sdk, bigId).length >= 2 &&
            replacements.length >= 1 &&
            !JSON.stringify(replacements[0]?.data['message']).includes(MIDDLE_MARKER) &&
            compactionEnds(sdk, bigId).every((end) => end.data['error'] === undefined),
          'real session records the prune marker and excerpted replacement message without a failed compaction',
        ),
      )

      const beforeRecover = provider.requests.length
      await sdk.prompt(bigId, RECOVER_PROMPT)
      await sdk.wait(bigId)
      const recoverRequests = provider.requests.slice(beforeRecover)
      const withRecovered = recoverRequests.find(
        (request) => outputText(request, RECOVER_CALL).length > 0,
      )
      const recovered = withRecovered === undefined ? '' : outputText(withRecovered, RECOVER_CALL)
      checks.push(
        check(
          archiveSeq !== undefined &&
            recovered.includes(ARCHIVE_MARKER) &&
            recovered.includes('Next: read_history('),
          'archive recovery returns original line-numbered content and a next-page reference',
        ),
      )
      checks.push(
        check(
          withRecovered !== undefined && lastPrompt(withRecovered) === RECOVER_PROMPT,
          'recovery request carries the newest prompt',
        ),
      )
      checks.push(
        check(
          provider.requests.filter((request) => isSummaryRequest(request)).length === 0,
          'recovery turn also issues no paid summary request',
        ),
      )
      return checks
    } finally {
      await sdk?.kill().catch(() => undefined)
      await provider.close()
    }
  },
}
