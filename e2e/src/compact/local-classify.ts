import fs from 'node:fs'
import path from 'node:path'

import { check } from './assertions.ts'
import {
  bootLocal,
  compactionEnds,
  eventsOf,
  isSummaryRequest,
  localLayout,
  outputText,
  promptHas,
  pruneEvents,
  sessionSettled,
  startLocalProvider,
  writeLocalPatch,
} from './local-kit.ts'
import { assistantMessage, functionCallItem } from './protocol.ts'

import type { Check } from './assertions.ts'
import type { SdkClient } from './dsh.ts'
import type { LocalContext, LocalLayout, LocalModel, LocalScenario } from './local-kit.ts'
import type { ProviderHandler, ResponsesProvider } from './provider.ts'

const PROMPT = 'LOCAL-CLASSIFY read the large file'
const CALL = 'call_local_classify_read'
const MIDDLE = 'CLASSIFY-MIDDLE-MARKER'
const MODEL: LocalModel = { contextWindow: 131_072, maxTokens: 512, input: ['text'] }

function bigFile(): string {
  const rows: string[] = []
  for (let index = 1; index <= 30; index += 1) {
    const pad = `line ${String(index)} ${'classify local compaction payload '.repeat(30)}`.slice(
      0,
      680,
    )
    rows.push(index > 4 && index < 26 ? `${pad} ${MIDDLE}` : pad)
  }
  return `${rows.join('\n')}\n`
}

function handler(file: string): ProviderHandler {
  return (request) => {
    if (isSummaryRequest(request)) {
      return {
        kind: 'error',
        status: 500,
        body: { error: { message: 'paid summary must not run', type: 'server_error' } },
      }
    }
    if (promptHas(request, PROMPT)) {
      const output = outputText(request, CALL)
      if (output.length > 0)
        return { kind: 'items', items: [assistantMessage('msg_local_cls_done', 'done')] }
      return {
        kind: 'items',
        items: [functionCallItem('fc_local_cls_read', CALL, 'read', { file_path: file })],
      }
    }
    return { kind: 'items', items: [assistantMessage('msg_local_cls_unexpected', 'unexpected')] }
  }
}

async function runOne(
  ctx: LocalContext,
  layout: LocalLayout,
  boot: number,
  name: string,
  classifyYaml: string,
  file: string,
): Promise<{ sdk: SdkClient; provider: ResponsesProvider }> {
  const provider = await startLocalProvider(ctx, handler(file), { name })
  const patch = writeLocalPatch(ctx.logDir, `${name}-patch`, {
    baseURL: provider.baseURL,
    model: MODEL,
    config: [
      'method: auto',
      'allowSummary: false',
      'archive: false',
      'maxResultTokens: 64',
      'trigger: 0.1',
      'target: 0.05',
      'coldTarget: 0.04',
      `classify: ${classifyYaml}`,
    ].join('\n'),
  })
  const sdk = await bootLocal(ctx, layout, { boot, patchPath: patch })
  return { sdk, provider }
}

export const localClassifyScenario: LocalScenario = {
  id: 'local-classify-js',
  description:
    'Trusted !!js classify callback supplies excerpt/recovery and protect handling, and a throwing callback fails the turn before provider dispatch without mutating the session surface.',
  async run(ctx: LocalContext): Promise<Check[]> {
    const layout = localLayout(ctx)
    const file = path.join(layout.ws, 'classify-large.txt')
    fs.writeFileSync(file, bigFile())
    const checks: Check[] = []

    const working = await runOne(
      ctx,
      layout,
      1,
      'classify-working',
      `!!js "(evidence) => evidence.name === 'read' ? { excerpt: (text) => 'CUSTOM-EXCERPT ' + text.slice(0, 24), recovery: 'custom-recover-ref' } : { protect: true }"`,
      file,
    )
    try {
      const id = 'session-local-classify-working'
      await working.sdk.prompt(id, PROMPT)
      await working.sdk.wait(id)
      const request = working.provider.requests.findLast((item) => promptHas(item, PROMPT))
      const shown = request === undefined ? '' : outputText(request, CALL)
      checks.push(
        check(
          shown.includes('CUSTOM-EXCERPT ') &&
            shown.includes('Recover: custom-recover-ref') &&
            !shown.includes(MIDDLE) &&
            pruneEvents(working.sdk, id).length >= 1,
          'opt-in !!js classify excerpt and recovery control the Shake replacement',
        ),
      )
      checks.push(
        check(
          working.provider.requests.filter((item) => isSummaryRequest(item)).length === 0 &&
            compactionEnds(working.sdk, id).length === 0,
          'classify callback path adds no summary or checkpoint',
        ),
      )
    } finally {
      await working.sdk.kill().catch(() => undefined)
      await working.provider.close()
    }

    const protectedRun = await runOne(
      ctx,
      layout,
      2,
      'classify-protect',
      `!!js "() => ({ protect: true })"`,
      file,
    )
    try {
      const id = 'session-local-classify-protect'
      await protectedRun.sdk.prompt(id, PROMPT)
      await protectedRun.sdk.wait(id)
      const request = protectedRun.provider.requests.findLast((item) => promptHas(item, PROMPT))
      const shown = request === undefined ? '' : outputText(request, CALL)
      checks.push(
        check(
          shown.includes(MIDDLE) &&
            !shown.includes('CUSTOM-EXCERPT') &&
            pruneEvents(protectedRun.sdk, id).length === 0,
          'classify protect keeps the full tool result in the next provider request',
        ),
      )
    } finally {
      await protectedRun.sdk.kill().catch(() => undefined)
      await protectedRun.provider.close()
    }

    const failing = await runOne(
      ctx,
      layout,
      3,
      'classify-fail',
      `!!js "(evidence) => { throw new Error('trusted classify failed') }"`,
      file,
    )
    try {
      const id = 'session-local-classify-fail'
      await failing.sdk.prompt(id, PROMPT)
      await failing.sdk.wait(id)
      const reason = sessionSettled(failing.sdk, id)
      const error = reason?.['error']
      const message =
        error &&
        typeof error === 'object' &&
        'message' in error &&
        typeof error.message === 'string'
          ? error.message
          : JSON.stringify(reason)
      const events = eventsOf(failing.sdk, id)
      checks.push(
        check(
          reason?.['kind'] === 'error' && message.includes('trusted classify failed'),
          `throwing !!js classify fails the turn with its error (${message})`,
        ),
      )
      checks.push(
        check(
          failing.provider.requests.length === 1 &&
            failing.provider.requests.filter((item) => isSummaryRequest(item)).length === 0,
          'throwing classify fails before the follow-up provider request is dispatched',
        ),
      )
      checks.push(
        check(
          pruneEvents(failing.sdk, id).length === 0 &&
            events.filter((event) => event.type === 'compaction/start').length === 0 &&
            events.filter((event) => event.type === 'tool/result').length === 1,
          'throwing classify leaves the append-only tool result without any replacement or checkpoint',
        ),
      )
      await failing.sdk.prompt(id, PROMPT)
      await failing.sdk.wait(id)
      const repeated = sessionSettled(failing.sdk, id)
      checks.push(
        check(
          repeated?.['kind'] === 'error' &&
            failing.provider.requests.length === 1 &&
            pruneEvents(failing.sdk, id).length === 0,
          'repeated pressure with the failing callback stays bounded and sends nothing',
        ),
      )
    } finally {
      await failing.sdk.kill().catch(() => undefined)
      await failing.provider.close()
    }
    return checks
  },
}
