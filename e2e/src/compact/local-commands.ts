import fs from 'node:fs'
import path from 'node:path'

import { object } from '../harness/arguments.ts'

import { check } from './assertions.ts'
import {
  bootLocal,
  compactionEnds,
  compactionStarts,
  hasImageInput,
  isSummaryRequest,
  lastPrompt,
  localLayout,
  outputText,
  promptHas,
  promptWait,
  pruneEvents,
  startLocalProvider,
  userTexts,
  writeLocalPatch,
  writeLocalPlugin,
  writeNativeLocalPatch,
  SUMMARY_MARKER,
} from './local-kit.ts'
import { assistantMessage, compactionItem, functionCallItem, opacity, usage } from './protocol.ts'

import type { Check } from './assertions.ts'
import type { SdkClient } from './dsh.ts'
import type { LocalContext, LocalLayout, LocalModel, LocalScenario } from './local-kit.ts'
import type { ResponseItem } from './protocol.ts'
import type { ProviderHandler, ResponsesProvider } from './provider.ts'

const SHAKE_SEED = 'LOCAL-CMD-SHAKE read the large result'
const SHAKE_AFTER = 'LOCAL-CMD-SHAKE-AFTER continue'
const SHAKE_CALL = 'call_local_cmd_shake_read'
const SHAKE_MIDDLE = 'COMMAND-SHAKE-MIDDLE-MARKER'
const HELP_SEED = 'LOCAL-CMD-HELP small prompt'
const SUMMARY_TEXT = 'COMMAND-SUMMARY-CHECKPOINT condensed history'
const NOTE_MARKER = 'COMMAND-LARGE-NOTE-MARKER'
const SNAP_EXACT = 'Assistant history: read_history('
const FOCUS_A = 'FOCUS-ALPHA keep the deployment order'
const FOCUS_B = 'FOCUS-BETA preserve the rollback constraint'
const NATIVE_SEED = 'LOCAL-CMD-NATIVE seed a small history'
const NATIVE_AFTER = 'LOCAL-CMD-NATIVE-AFTER continue'
const NATIVE_FOCUS = 'NATIVE-FOCUS-MARKER keep this focus'
const NATIVE_WINDOW = 'COMMAND-NATIVE-WINDOW-MARKER'
const CMP_NATIVE = opacity('local_cmd_native_window')
const VETO_PLUGIN = 'before-compact-veto'
const VETO_SESSION = 'session-local-cmd-native-veto'
const VETO_SEED = 'LOCAL-CMD-NATIVE-VETO seed the veto history'
const VETO_AFTER = 'LOCAL-CMD-NATIVE-VETO-AFTER continue'

const CASES = [
  { tag: 'summary-a', kind: 'summary', focus: FOCUS_A, line: `/compact summary ${FOCUS_A}` },
  { tag: 'summary-b', kind: 'summary', focus: FOCUS_B, line: `/compact ${FOCUS_B}` },
  { tag: 'snap', kind: 'media', line: '/compact snap' },
  { tag: 'auto', kind: 'media', line: '/compact auto' },
] as const

const VETO_SOURCE = `export const name = ${JSON.stringify(VETO_PLUGIN)}
export function apply(ctx, config) {
  ctx.on('modify-memory/before-compact', async (event) => {
    if (event.session.id !== config.sessionId) return
    const { promise, resolve } = Promise.withResolvers()
    setTimeout(resolve, 20)
    await promise
    throw new Error(config.message)
  })
}
`

interface Outcome {
  readonly kind: string
  readonly text: string
}

type Effects = readonly [requests: number, prunes: number, starts: number, ends: number]

const items = (list: readonly ResponseItem[]) => ({ kind: 'items' as const, items: list })
const say = (id: string, text: string) => items([assistantMessage(id, text)])

function largeFile(): string {
  const rows: string[] = []
  for (let index = 1; index <= 30; index += 1) {
    const pad = `line ${String(index)} ${'command takeover payload '.repeat(30)}`.slice(0, 680)
    rows.push(index > 4 && index < 26 ? `${pad} ${SHAKE_MIDDLE}` : pad)
  }
  return `${rows.join('\n')}\n`
}

function largeNote(): string {
  return `${NOTE_MARKER} ${'command takeover context sentence. '.repeat(900)}`
}

async function command(sdk: SdkClient, id: string, line: string): Promise<Outcome> {
  const execution = await sdk.webCommand(id, line)
  await sdk.wait(id)
  const result = execution['result']
  if (!object(result)) throw new Error(`Command not registered: ${line}`)
  return {
    kind: typeof result['kind'] === 'string' ? result['kind'] : '',
    text: typeof result['text'] === 'string' ? result['text'] : '',
  }
}

function effects(sdk: SdkClient, provider: ResponsesProvider, id: string): Effects {
  return [
    provider.requests.length,
    pruneEvents(sdk, id).length,
    compactionStarts(sdk, id).length,
    compactionEnds(sdk, id).length,
  ]
}

function unchanged(
  sdk: SdkClient,
  provider: ResponsesProvider,
  id: string,
  before: Effects,
): boolean {
  const after = effects(sdk, provider, id)
  return after.every((value, index) => value === before[index])
}

async function expectNoEffect(
  sdk: SdkClient,
  provider: ResponsesProvider,
  id: string,
  line: string,
  kind: 'success' | 'error',
  match: (text: string) => boolean,
  label: string,
): Promise<Check> {
  const before = effects(sdk, provider, id)
  const outcome = await command(sdk, id, line)
  return check(
    outcome.kind === kind && match(outcome.text) && unchanged(sdk, provider, id, before),
    `${label} (${outcome.kind}: ${outcome.text})`,
  )
}

function positiveShakeReport(outcome: Outcome): boolean {
  if (
    outcome.kind !== 'success' ||
    /no gain/iu.test(outcome.text) ||
    !/shake/iu.test(outcome.text) ||
    !outcome.text.includes('%')
  )
    return false
  const groups = /(\d+)\s+replacements?/iu.exec(outcome.text)?.[1]
  const tokens = /tokens:\s*([\d,]+)\s*->\s*([\d,]+)/iu.exec(outcome.text)
  const before = tokens?.[1]
  const after = tokens?.[2]
  const saved = /([\d.]+)%\s*saved/iu.exec(outcome.text)?.[1]
  if (groups === undefined || before === undefined || after === undefined || saved === undefined)
    return false
  return (
    Number(groups) > 0 &&
    Number(before.replaceAll(',', '')) > Number(after.replaceAll(',', '')) &&
    Number(saved) > 0
  )
}

function handler(file: string): ProviderHandler {
  return (request) => {
    if (isSummaryRequest(request)) return say('msg_local_cmd_summary', SUMMARY_TEXT)
    if (promptHas(request, SHAKE_SEED)) {
      if (outputText(request, SHAKE_CALL).length > 0) return say('msg_local_cmd_done', 'done')
      return items([
        functionCallItem('fc_local_cmd_shake_read', SHAKE_CALL, 'read', { file_path: file }),
      ])
    }
    if (lastPrompt(request).includes('-SEED ')) return say('msg_local_cmd_note', largeNote())
    return say('msg_local_cmd_done', 'done')
  }
}

function nativeHandler(): ProviderHandler {
  return (request) => {
    if (request.endpoint === 'compact') {
      return {
        kind: 'window',
        responseId: 'resp_local_cmd_native_compact',
        usage: usage(12_000, 128),
        output: [
          compactionItem('cmp_local_cmd_native_window', CMP_NATIVE),
          assistantMessage('msg_local_cmd_native_window', NATIVE_WINDOW),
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
    return say('msg_local_cmd_native_reply', 'done')
  }
}

async function runTextCommands(ctx: LocalContext, layout: LocalLayout): Promise<Check[]> {
  const checks: Check[] = []
  const file = path.join(layout.ws, 'command-large.txt')
  fs.writeFileSync(file, largeFile())
  const model: LocalModel = { contextWindow: 131_072, maxTokens: 512, input: ['text', 'image'] }
  const provider = await startLocalProvider(ctx, handler(file), { name: 'command-takeover' })
  let sdk: SdkClient | undefined
  try {
    const patchPath = writeLocalPatch(ctx.logDir, 'local-command-patch', {
      web: true,
      baseURL: provider.baseURL,
      model,
      config: [
        'method: shake',
        'allowSummary: true',
        'archive: true',
        'maxResultTokens: 50000',
        'trigger: 0.9',
        'target: 0.8',
        'coldTarget: 0.7',
      ].join('\n'),
    })
    sdk = await bootLocal(ctx, layout, { boot: 1, patchPath })

    const helpId = 'session-local-cmd-help'
    await promptWait(sdk, helpId, HELP_SEED)
    for (const item of [
      {
        line: '/compact help',
        match: (text: string) => {
          const lower = text.toLowerCase()
          return (
            ['/compact', '/shake', 'auto', 'native', 'shake', 'snap', 'summary'].every((token) =>
              lower.includes(token),
            ) &&
            /default/iu.test(text) &&
            /available|unavailable|disabled/iu.test(text)
          )
        },
        label:
          'help lists both aliases, methods, configured default and availability without inference',
      },
      {
        line: '/compact shake',
        match: (text: string) =>
          /no gain/iu.test(text) && /shake/iu.test(text) && !/no compactable/iu.test(text),
        label: 'small history reports Shake no-gain without rejection or history change',
      },
    ]) {
      checks.push(
        // oxlint-disable-next-line no-await-in-loop -- Serial no-effect commands on one session.
        await expectNoEffect(sdk, provider, helpId, item.line, 'success', item.match, item.label),
      )
    }

    const shakeId = 'session-local-cmd-shake'
    await promptWait(sdk, shakeId, SHAKE_SEED)
    checks.push(
      await expectNoEffect(
        sdk,
        provider,
        shakeId,
        '/compact native',
        'error',
        (text) => /native/iu.test(text),
        '/compact native rejects on a non-native route without falling back to shake',
      ),
    )
    const beforeShake = effects(sdk, provider, shakeId)
    const shake = await command(sdk, shakeId, '/shake')
    const [requestsBefore, prunesBefore, startsBefore, endsBefore] = beforeShake
    checks.push(
      check(
        positiveShakeReport(shake) &&
          provider.requests.length === requestsBefore &&
          pruneEvents(sdk, shakeId).length > prunesBefore &&
          compactionStarts(sdk, shakeId).length === startsBefore &&
          compactionEnds(sdk, shakeId).length === endsBefore,
        `/shake reduces locally and reports replacements, tokens and saved ratio (${shake.text})`,
      ),
    )
    await promptWait(sdk, shakeId, SHAKE_AFTER)
    const shakeAfter = provider.requests.findLast((request) => promptHas(request, SHAKE_AFTER))
    const shakeAfterOutput = shakeAfter === undefined ? '' : outputText(shakeAfter, SHAKE_CALL)
    const shakeBody = JSON.stringify(shakeAfter?.body ?? {})
    checks.push(
      check(
        shakeAfterOutput.includes('[... excerpt ...]') &&
          !shakeAfterOutput.includes(SHAKE_MIDDLE) &&
          shakeAfterOutput.includes('Recover: read_history(') &&
          !shakeBody.includes('/shake') &&
          !shakeBody.includes('/compact'),
        'the next request carries the Shaken output and recovery reference without command text leaking',
      ),
    )

    for (const item of CASES) {
      const id = `session-local-cmd-${item.tag}`
      const upper = item.tag.toUpperCase()
      const seed = `LOCAL-CMD-${upper}-SEED keep the note`
      const afterPrompt = `LOCAL-CMD-${upper}-AFTER continue`
      // oxlint-disable-next-line no-await-in-loop -- Each command family path uses its own fresh session.
      await promptWait(sdk, id, seed)
      const before = effects(sdk, provider, id)
      // oxlint-disable-next-line no-await-in-loop -- Verify the command before the next table case.
      const outcome = await command(sdk, id, item.line)
      const starts = compactionStarts(sdk, id)
      const ends = compactionEnds(sdk, id)
      const requests = provider.requests.slice(before[0])
      if (item.kind === 'summary') {
        checks.push(
          check(
            outcome.kind === 'success' &&
              /summary/iu.test(outcome.text) &&
              !/no gain|no compactable/iu.test(outcome.text),
            `${item.line} reports a summary compaction (${outcome.kind}: ${outcome.text})`,
          ),
        )
        const summaryRequest = requests.find((request) => isSummaryRequest(request))
        const texts = summaryRequest === undefined ? [] : userTexts(summaryRequest)
        const instruction = texts.findIndex((text) => text.includes(SUMMARY_MARKER))
        checks.push(
          check(
            requests.filter((request) => isSummaryRequest(request)).length === 1 &&
              instruction > 0 &&
              texts[instruction - 1] === `Focus the summary on: ${item.focus}`,
            'the summary request places the complete focus message immediately before the compaction instruction',
          ),
        )
        checks.push(
          check(
            starts.length === 1 &&
              ends.length === 1 &&
              ends.every((end) => end.data['error'] === undefined) &&
              pruneEvents(sdk, id).length === before[1],
            'summary records one successful checkpoint without Shake prunes',
          ),
        )
      } else {
        checks.push(
          check(
            outcome.kind === 'success' &&
              /snap/iu.test(outcome.text) &&
              !/no gain/iu.test(outcome.text) &&
              requests.every((request) => !isSummaryRequest(request)) &&
              starts.length === 1 &&
              ends.length === 1 &&
              ends.every((end) => end.data['error'] === undefined) &&
              typeof starts[0]?.data['compactionId'] === 'string' &&
              starts[0].data['compactionId'].startsWith('snap-v1:') &&
              pruneEvents(sdk, id).length === before[1],
            `${item.line} reports a Snap checkpoint and sends no summary request (${outcome.text})`,
          ),
        )
      }
      // oxlint-disable-next-line no-await-in-loop -- Replay settles before the next table case.
      await promptWait(sdk, id, afterPrompt)
      const after = provider.requests.findLast((request) => promptHas(request, afterPrompt))
      const body = JSON.stringify(after?.body ?? {})
      checks.push(
        check(
          after !== undefined &&
            (item.kind === 'summary'
              ? body.includes(SUMMARY_TEXT) && !body.includes(item.focus)
              : hasImageInput(after) && body.includes(SNAP_EXACT)) &&
            !body.includes(NOTE_MARKER) &&
            !userTexts(after).some((text) => text.includes(item.line)) &&
            lastPrompt(after).includes(afterPrompt) &&
            provider.requests.slice(before[0]).filter((request) => isSummaryRequest(request))
              .length === (item.kind === 'summary' ? 1 : 0),
          `${item.line} next request replays the replacement without focus or command text`,
        ),
      )
    }
  } finally {
    await sdk?.kill().catch(() => undefined)
    await provider.close()
  }
  return checks
}

async function runNativeCommands(ctx: LocalContext, layout: LocalLayout): Promise<Check[]> {
  const checks: Check[] = []
  writeLocalPlugin(layout, VETO_PLUGIN, VETO_SOURCE)
  const provider = await startLocalProvider(ctx, nativeHandler(), {
    name: 'command-native',
    model: 'fixture-model',
  })
  let sdk: SdkClient | undefined
  try {
    const patch = writeNativeLocalPatch(ctx.logDir, 'local-command-native-patch', {
      web: true,
      provider: 'native-responses',
      baseURL: provider.baseURL,
      model: 'fixture-model',
      contextWindow: 131_072,
      maxOutputTokens: 512,
      allowExplicitCompaction: true,
      policy: [
        'mode: auto',
        'method: shake',
        'allowSummary: false',
        'archive: true',
        'trigger: 0.9',
        'target: 0.8',
        'coldTarget: 0.7',
      ].join('\n'),
      plugins: [
        {
          id: VETO_PLUGIN,
          name: VETO_PLUGIN,
          config: [
            `sessionId: ${VETO_SESSION}`,
            'message: synthetic before-compact rejection',
          ].join('\n'),
        },
      ],
    })
    sdk = await bootLocal(ctx, layout, {
      boot: 2,
      patchPath: patch,
      provider: 'native-responses',
      model: 'fixture-model',
    })

    const id = 'session-local-cmd-native'
    await promptWait(sdk, id, NATIVE_SEED)
    checks.push(
      await expectNoEffect(
        sdk,
        provider,
        id,
        `/compact summary ${NATIVE_FOCUS}`,
        'error',
        (text) => /allowSummary/iu.test(text),
        '/compact summary rejects when allowSummary is false without falling back',
      ),
    )
    const beforeNative = effects(sdk, provider, id)
    const native = await command(sdk, id, '/compact native')
    const compactRequests = provider.requests
      .slice(beforeNative[0])
      .filter((request) => request.endpoint === 'compact')
    const nativeStarts = compactionStarts(sdk, id)
    const nativeEnds = compactionEnds(sdk, id)
    checks.push(
      check(
        native.kind === 'success' &&
          /native/iu.test(native.text) &&
          Number(/tokens: (\d+)/iu.exec(native.text)?.[1]) > 12_000 &&
          /% saved/iu.test(native.text) &&
          compactRequests.length === 1 &&
          nativeStarts.length === 1 &&
          nativeEnds.length === 1 &&
          nativeEnds.every((end) => end.data['error'] === undefined),
        `/compact native below threshold creates one native window (${native.text})`,
      ),
    )
    await promptWait(sdk, id, NATIVE_AFTER)
    const after = provider.requests.findLast((request) => promptHas(request, NATIVE_AFTER))
    const afterBody = JSON.stringify(after?.body ?? {})
    checks.push(
      check(
        after !== undefined &&
          afterBody.includes(CMP_NATIVE) &&
          afterBody.includes(NATIVE_WINDOW) &&
          !afterBody.includes(NATIVE_SEED) &&
          !afterBody.includes(NATIVE_FOCUS) &&
          !afterBody.includes('/compact') &&
          lastPrompt(after).includes(NATIVE_AFTER) &&
          provider.requests.filter((request) => isSummaryRequest(request)).length === 0,
        'the next native request replays the window without seed, focus or command text leaking',
      ),
    )
    checks.push(
      await expectNoEffect(
        sdk,
        provider,
        id,
        '/compact shake',
        'error',
        (text) => /native/iu.test(text),
        '/compact shake cannot replace a pinned native window and rejects without fallback',
      ),
    )

    await promptWait(sdk, VETO_SESSION, VETO_SEED)
    checks.push(
      await expectNoEffect(
        sdk,
        provider,
        VETO_SESSION,
        '/compact native',
        'error',
        (text) => text.trim().length > 0,
        'an awaited modify-memory/before-compact rejection vetoes manual native dispatch without HTTP or compaction/start',
      ),
    )
    await promptWait(sdk, VETO_SESSION, VETO_AFTER)
    const vetoAfter = provider.requests.findLast((request) => promptHas(request, VETO_AFTER))
    const vetoBody = JSON.stringify(vetoAfter?.body ?? {})
    checks.push(
      check(
        vetoAfter !== undefined &&
          vetoBody.includes(VETO_SEED) &&
          !vetoBody.includes(CMP_NATIVE) &&
          lastPrompt(vetoAfter).includes(VETO_AFTER) &&
          compactionStarts(sdk, VETO_SESSION).length === 0 &&
          compactionEnds(sdk, VETO_SESSION).length === 0 &&
          provider.requests.filter((request) => isSummaryRequest(request)).length === 0,
        'history remains usable after the vetoed manual native attempt and replays intact',
      ),
    )
  } finally {
    await sdk?.kill().catch(() => undefined)
    await provider.close()
  }
  return checks
}

export const localCommandsScenario: LocalScenario = {
  id: 'local-command-takeover',
  description:
    'Modify Memory owns /compact and /shake: help, reporting, explicit methods vs configured route, summary focus payload, snap/auto, native below threshold, veto and typed rejections do not fall back.',
  async run(ctx: LocalContext): Promise<Check[]> {
    const layout = localLayout(ctx, { extraEnv: { NATIVE_TEST_KEY: 'synthetic-native-key' } })
    const checks: Check[] = []
    checks.push(...(await runTextCommands(ctx, layout)))
    checks.push(...(await runNativeCommands(ctx, layout)))
    return checks
  },
}
