import fs from 'node:fs'
import path from 'node:path'

import { object } from '../harness/arguments.ts'

import {
  check,
  checkAbsent,
  compactItems,
  configUpdates,
  duplicateIds,
  functionOutputs,
  hasOrderedSubsequence,
  messageItems,
  orderedIds,
  windowIds,
} from './assertions.ts'
import { connectDshApi, launchSdk, writeCompactProfile } from './dsh.ts'
import {
  assistantMessage,
  compactionItem,
  configurationUpdate,
  functionCallItem,
  inputItems,
  itemText,
  opacity,
  reasoningItem,
  userMessage,
} from './protocol.ts'
import { startResponsesProvider, startStrippingProxy } from './provider.ts'

import type { Check } from './assertions.ts'
import type { SessionEvent, SdkClient } from './dsh.ts'
import type { FunctionCallOutputItem, JsonRecord, ResponseItem } from './protocol.ts'
import type {
  CapturedRequest,
  ProviderHandler,
  ProviderOptions,
  Reply,
  ResponsesProvider,
} from './provider.ts'

export const MODEL = 'fixture-model'
export const THRESHOLD = 2000

/** Loopback provider that records synthetic requests under the run's ignored artifacts. */
function startProvider(
  ctx: ScenarioContext,
  options: Omit<ProviderOptions, 'logPath'>,
): Promise<ResponsesProvider> {
  return startResponsesProvider({
    ...options,
    logPath: path.join(ctx.logDir, 'provider-requests.ndjson'),
  })
}

export interface ScenarioContext {
  readonly root: string
  readonly logDir: string
  readonly dsh: string
}

export interface CompactScenario {
  readonly id: string
  readonly description: string
  run(ctx: ScenarioContext): Promise<Check[]>
}

function items(
  list: readonly ResponseItem[],
  extra: Omit<Extract<Reply, { kind: 'items' }>, 'kind' | 'items'> = {},
): Reply {
  return { kind: 'items', items: list, ...extra }
}

/**
 * Match the newest ordinary user prompt. Runtime context snapshots are user
 * messages wrapped in `<system-reminder>`; history keeps older prompts, so only
 * the last ordinary user message identifies the request being answered.
 */
function promptHas(request: CapturedRequest, marker: string): boolean {
  const prompts = messageItems(request)
    .filter((item) => item.role === 'user')
    .map((item) => itemText(item))
    .filter((text) => !text.startsWith('<system-reminder>'))
  return (prompts.at(-1) ?? '').includes(marker)
}

/** True when any user message (including older history) carries the marker. */
function userHistoryHas(request: CapturedRequest, marker: string): boolean {
  return messageItems(request)
    .filter((item) => item.role === 'user')
    .some((item) => itemText(item).includes(marker))
}

function outputFor(request: CapturedRequest, callId: string): FunctionCallOutputItem | undefined {
  return functionOutputs(request).find((item) => item.call_id === callId)
}

function itemHasId(request: CapturedRequest, id: string): boolean {
  return orderedIds(request).includes(id)
}

function toolResults(
  events: readonly SessionEvent[],
  sessionId: string,
  toolName: string,
): { readonly callId: string; readonly ok: boolean }[] {
  const results: { readonly callId: string; readonly ok: boolean }[] = []
  for (const event of events) {
    if (
      event.sessionId !== sessionId ||
      event.type !== 'tool/call' ||
      event.data['name'] !== toolName
    )
      continue
    const callId = event.data['callId']
    if (typeof callId !== 'string') continue
    const settled = events.find((candidate) => {
      if (
        candidate.sessionId !== sessionId ||
        candidate.type !== 'tool/result' ||
        candidate.seq < event.seq
      )
        return false
      const message = candidate.data['message']
      return object(message) && message['toolCallId'] === callId
    })
    const message = settled?.data['message']
    results.push({
      callId,
      ok: settled !== undefined && object(message) && message['isError'] !== true,
    })
  }
  return results
}

function compactionEnds(
  events: readonly SessionEvent[],
  sessionId: string,
): { readonly seq: number; readonly error: unknown }[] {
  return events
    .filter((event) => event.sessionId === sessionId && event.type === 'compaction/end')
    .map((event) => ({ seq: event.seq, error: event.data['error'] }))
}

function failedTurns(events: readonly SessionEvent[], sessionId: string): number {
  return events.filter(
    (event) =>
      event.sessionId === sessionId &&
      event.type === 'turn/end' &&
      object(event.data['reason']) &&
      event.data['reason']['kind'] === 'error',
  ).length
}

function scenarioEnv(
  root: string,
  dshHome: string,
  extra: Record<string, string> = {},
): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH,
    HOME: root,
    DSH_HOME: dshHome,
    TMPDIR: path.join(root, 'tmp'),
    LANG: 'C.UTF-8',
    DSH_TELEMETRY_DISABLED: '1',
    NATIVE_TEST_KEY: 'synthetic-native-key',
    ...extra,
  }
}

interface PluginPatchOptions {
  readonly baseURL: string
  readonly auto: boolean
  readonly explicit?: boolean
  /** Mount the real Web host API to invoke SessionController fork. */
  readonly web?: boolean
  readonly model?: string
  readonly contextWindow?: number
  readonly maxOutputTokens?: number
  readonly provider?: string
  readonly protocol?: 'codex'
  readonly codexAuthEnv?: string
}

function writeNativePatch(logDir: string, name: string, options: PluginPatchOptions): string {
  const model = options.model ?? MODEL
  const provider =
    options.provider ?? (options.protocol === 'codex' ? 'native-codex' : 'native-responses')
  const lines = [
    '# Replaces the stock compaction backend in this isolated test profile only.',
    '- id: compaction-basic',
    '  disabled: true',
    '- id: tool-result-pruner',
    '  disabled: true',
    '- insert:',
    '    - id: modify-memory-native',
    '      name: dsh-modify-memory/native',
    '      config:',
    `        provider: ${provider}`,
    ...(options.protocol === undefined ? [] : [`        protocol: ${options.protocol}`]),
    `        baseURL: ${JSON.stringify(options.baseURL)}`,
    `        authorizationDomain: ${
      options.protocol === 'codex' ? 'synthetic-codex-account' : 'synthetic-account'
    }`,
    ...(options.protocol === 'codex'
      ? [`        codexAuthEnv: ${options.codexAuthEnv ?? 'CODEX_FIXTURE_AUTH'}`]
      : ['        apiKeyEnv: NATIVE_TEST_KEY']),
    '        models:',
    `          - id: ${model}`,
    `            contextWindow: ${String(options.contextWindow ?? 32_768)}`,
    ...(options.protocol === 'codex'
      ? []
      : [`            maxOutputTokens: ${String(options.maxOutputTokens ?? 2048)}`]),
  ]
  if (options.auto) lines.push(`        compactThreshold: ${String(THRESHOLD)}`)
  if (options.explicit === true) lines.push('        allowExplicitCompaction: true')
  lines.push(
    '    - id: modify-memory',
    '      name: dsh-modify-memory',
    '      config:',
    '        mode: strict',
    '        method: auto',
    '        allowSummary: false',
    '        archive: false',
  )
  if (options.web === true) {
    lines.push(
      '    - id: web-startup',
      "      name: '@deepseek-ai/dsh-web-app/startup'",
      '    - id: webserver',
      "      name: '@deepseek-ai/dsh-host-webserver'",
      '      config:',
      '        host: 127.0.0.1',
      '        port: 0',
      '    - id: web-runtime',
      "      name: '@deepseek-ai/dsh-web-app'",
      '      config:',
      '        openBrowser: false',
      '        printUrl: true',
      '        surfaceContext: false',
      '    - id: authentication-token',
      "      name: '@deepseek-ai/dsh-host-authentication-token'",
      '    - id: session-controller',
      "      name: '@deepseek-ai/dsh-api-session-controller'",
    )
  }
  const patchPath = path.join(logDir, `${name}.yml`)
  fs.writeFileSync(patchPath, `${lines.join('\n')}\n`)
  return patchPath
}

async function boot(
  ctx: ScenarioContext,
  options: {
    readonly boot: number
    readonly patchPath: string
    readonly env: NodeJS.ProcessEnv
    readonly ws: string
    readonly dshHome: string
    readonly provider?: string
  },
): Promise<SdkClient> {
  const sdk = launchSdk({
    dsh: ctx.dsh,
    profile: 'compact',
    patchPath: options.patchPath,
    cwd: options.ws,
    env: options.env,
    logDir: ctx.logDir,
    boot: options.boot,
  })
  try {
    await sdk.initialize({
      cwd: options.ws,
      provider: options.provider ?? 'native-responses',
      model: MODEL,
    })
  } catch (error) {
    await sdk.kill().catch(() => undefined)
    throw error
  }
  return sdk
}

async function promptWait(sdk: SdkClient, sessionId: string, text: string): Promise<void> {
  await sdk.prompt(sessionId, text)
  await sdk.wait(sessionId)
}

interface Layout {
  readonly ctx: ScenarioContext
  readonly root: string
  readonly ws: string
  readonly dshHome: string
  readonly env: NodeJS.ProcessEnv
}

function layout(ctx: ScenarioContext, extraEnv: Record<string, string> = {}): Layout {
  const ws = path.join(ctx.root, 'ws')
  const tmp = path.join(ctx.root, 'tmp')
  const dshHome = path.join(ctx.root, 'dsh-home')
  fs.mkdirSync(ws, { recursive: true })
  fs.mkdirSync(tmp, { recursive: true })
  fs.mkdirSync(dshHome, { recursive: true })
  writeCompactProfile({ dshHome, name: 'compact' })
  return {
    ctx,
    root: ctx.root,
    ws,
    dshHome,
    env: scenarioEnv(ctx.root, dshHome, extraEnv),
  }
}

async function closeQuietly(provider?: ResponsesProvider): Promise<void> {
  await provider?.close()
}

// ---------------------------------------------------------------------------
// N1a: automatic compaction with stream/terminal dedup, tool round trip and
// process-restart replay with creation disabled.
// ---------------------------------------------------------------------------

export const n1aAutoScenario: CompactScenario = {
  id: 'n1a-auto-replay-resume',
  description:
    'Auto /responses compaction with stream+terminal duplicate items, tool roundtrip, process restart and creation-disabled replay.',
  async run(ctx) {
    const { ws, dshHome, env } = layout(ctx)
    const probeFile = path.join(ws, 'probe-alpha.txt')
    fs.writeFileSync(probeFile, 'seed-alpha-content\n')
    const OLD = 'OLD-PREFIX-ALPHA'
    const CMP = opacity('cmp_alpha')
    const RS_AFTER = opacity('rs_after')
    const CALL1 = 'call_alpha_1'
    const CALL2 = 'call_alpha_2'
    const CALL3 = 'call_alpha_3'
    const SEED_PROMPT = 'SEED-ALPHA use the write tool'
    const TURN2_PROMPT = 'TURN2-ALPHA compact and read the probe'
    const RESUME_PROMPT = 'AFTER-RESUME-ALPHA read the probe again'

    const handler: ProviderHandler = (request) => {
      if (request.endpoint === 'compact') {
        return {
          kind: 'error',
          status: 400,
          body: {
            error: { message: 'unexpected explicit compact', type: 'invalid_request_error' },
          },
        }
      }
      if (outputFor(request, CALL3) !== undefined)
        return items([assistantMessage('msg_alpha_3_done', 'tool roundtrip after resume done')])
      if (promptHas(request, RESUME_PROMPT))
        return items([functionCallItem('fc_alpha_3', CALL3, 'read', { file_path: probeFile })])
      if (promptHas(request, TURN2_PROMPT)) {
        if (outputFor(request, CALL2) !== undefined)
          return items([assistantMessage('msg_alpha_t2_done', 'turn2 tool roundtrip done')])
        return items([
          compactionItem('cmp_alpha', CMP),
          configurationUpdate('cu_alpha', { effort: 'high', format: { type: 'text' } }),
          reasoningItem('rs_after_alpha', 'post compaction reasoning', RS_AFTER),
          assistantMessage('msg_alpha_after', 'post-compaction native note'),
          functionCallItem('fc_alpha_2', CALL2, 'read', { file_path: probeFile }),
        ])
      }
      if (outputFor(request, CALL2) !== undefined)
        return items([assistantMessage('msg_alpha_t2_done', 'turn2 tool roundtrip done')])
      if (promptHas(request, SEED_PROMPT)) {
        if (outputFor(request, CALL1) !== undefined)
          return items([assistantMessage('msg_alpha_t1_done', 'turn1 tool roundtrip done')])
        return items([
          reasoningItem('rs_seed_alpha', 'seed reasoning'),
          assistantMessage('msg_seed_alpha', `seed history marker ${OLD}`),
          functionCallItem('fc_alpha_1', CALL1, 'write', {
            file_path: probeFile,
            content: 'seed-alpha-content\n',
          }),
        ])
      }
      if (outputFor(request, CALL1) !== undefined)
        return items([assistantMessage('msg_alpha_t1_done', 'turn1 tool roundtrip done')])
      return items([assistantMessage('msg_unexpected', 'unexpected request')])
    }

    const provider = await startProvider(ctx, { model: MODEL, handler })
    const checks: Check[] = []
    let sdk1: SdkClient | undefined
    let sdk2: SdkClient | undefined
    try {
      const patch1 = writeNativePatch(ctx.logDir, 'n1a-patch-auto', {
        baseURL: provider.baseURL,
        auto: true,
      })
      const sid = 'session-n1a-auto'
      sdk1 = await boot(ctx, {
        boot: 1,
        patchPath: patch1,
        env,
        ws,
        dshHome,
      })
      await promptWait(sdk1, sid, SEED_PROMPT)
      const turn2Start = provider.requests.length
      await promptWait(sdk1, sid, TURN2_PROMPT)

      const responsesBoot1 = provider.requests.slice(0, turn2Start)
      const seedRequest = responsesBoot1[0]
      const turn2Request = provider.requests[turn2Start]
      const turn2Follow = provider.requests[turn2Start + 1]
      const turn1Events = sdk1.events.filter((event) => event.sessionId === sid)
      const boot1Ends = compactionEnds(turn1Events, sid)

      checks.push(
        check(
          seedRequest !== undefined &&
            Array.isArray(seedRequest.body['context_management']) &&
            JSON.stringify(seedRequest.body['context_management']).includes(
              `"compact_threshold":${String(THRESHOLD)}`,
            ) &&
            seedRequest.body['store'] === false &&
            seedRequest.body['stream'] === true &&
            Array.isArray(seedRequest.body['include']) &&
            (seedRequest.body['include'] as unknown[]).includes('reasoning.encrypted_content'),
          'auto request carries context_management/compact_threshold, store:false, stream:true and reasoning.encrypted_content',
        ),
        check(
          turn2Request !== undefined &&
            Array.isArray(turn2Request.body['context_management']) &&
            promptHas(turn2Request, TURN2_PROMPT),
          'second auto request also carries compaction context management',
        ),
        check(
          turn2Follow !== undefined &&
            compactItems(turn2Follow).length === 1 &&
            compactItems(turn2Follow)[0]?.encrypted_content === CMP &&
            duplicateIds(turn2Follow).length === 0,
          'stream and terminal items are appended once (compaction item present once, no duplicate ids)',
        ),
        check(
          turn2Follow !== undefined &&
            configUpdates(turn2Follow).length === 1 &&
            configUpdates(turn2Follow)[0]?.reasoning?.effort === 'high' &&
            hasOrderedSubsequence(orderedIds(turn2Follow), [
              'cmp_alpha',
              'cu_alpha',
              'rs_after_alpha',
              'msg_alpha_after',
              'fc_alpha_2',
            ]) &&
            (() => {
              const list = messageItems(turn2Follow)
              return list.every((item) => typeof item === 'object')
            })(),
          'ordered auto window keeps compaction, configuration update, reasoning, text and tool call',
        ),
        check(
          turn2Follow !== undefined &&
            (() => {
              const all = turn2Follow.body['input']
              if (!Array.isArray(all)) return false
              const fc = all.findIndex(
                (item) =>
                  object(item) && item['type'] === 'function_call' && item['call_id'] === CALL2,
              )
              const out = all.findIndex(
                (item) =>
                  object(item) &&
                  item['type'] === 'function_call_output' &&
                  item['call_id'] === CALL2,
              )
              return fc !== -1 && out > fc
            })(),
          'tool result follows its call in the next request after auto compaction',
        ),
        checkAbsent(turn2Follow?.body ?? {}, OLD, 'old prefix marker is absent from next request'),
        check(
          turn2Follow !== undefined &&
            ['msg_seed_alpha', 'rs_seed_alpha', 'fc_alpha_1', 'msg_alpha_t1_done'].every(
              (id) => !itemHasId(turn2Follow, id),
            ),
          'superseded plaintext item ids are absent from next request',
        ),
        check(
          boot1Ends.length >= 1 && boot1Ends.every((end) => end.error === undefined),
          'auto compaction reported only successful compaction/end',
        ),
        check(
          turn1Events.filter(
            (event) =>
              event.type === 'tool/result' &&
              object(event.data['message']) &&
              event.data['message']['isError'] !== true,
          ).length >= 2,
          'both boot-1 tool calls produced successful results',
        ),
      )

      await sdk1.shutdown()
      sdk1 = undefined

      const patch2 = writeNativePatch(ctx.logDir, 'n1a-patch-replay-only', {
        baseURL: provider.baseURL,
        auto: false,
      })
      const boot2Start = provider.requests.length
      sdk2 = await boot(ctx, { boot: 2, patchPath: patch2, env, ws, dshHome })
      await sdk2.resume(sid)
      await promptWait(sdk2, sid, RESUME_PROMPT)
      const resumeRequest = provider.requests[boot2Start]
      const resumeFollow = provider.requests[boot2Start + 1]
      const boot2Events = sdk2.events.filter((event) => event.sessionId === sid)

      checks.push(
        check(
          resumeRequest !== undefined &&
            resumeRequest.body['context_management'] === undefined &&
            resumeRequest.body['compact_threshold'] === undefined,
          'creation-disabled resume omits context_management and compact_threshold',
        ),
        check(
          resumeRequest !== undefined &&
            compactItems(resumeRequest).length === 1 &&
            compactItems(resumeRequest)[0]?.encrypted_content === CMP &&
            duplicateIds(resumeRequest).length === 0,
          'resumed request replays the exact opaque compaction item once',
        ),
        check(
          resumeRequest !== undefined &&
            hasOrderedSubsequence(orderedIds(resumeRequest), [
              'cmp_alpha',
              'cu_alpha',
              'rs_after_alpha',
              'msg_alpha_after',
              'fc_alpha_2',
              'msg_alpha_t2_done',
            ]) &&
            promptHas(resumeRequest, RESUME_PROMPT),
          'resumed request preserves the ordered native window and appends only new input',
        ),
        checkAbsent(
          resumeRequest?.body ?? {},
          OLD,
          'resumed request contains no old plaintext prefix',
        ),
        check(
          resumeRequest !== undefined &&
            ['msg_seed_alpha', 'rs_seed_alpha', 'fc_alpha_1', 'msg_alpha_t1_done'].every(
              (id) => !itemHasId(resumeRequest, id),
            ),
          'resumed request contains no superseded item ids',
        ),
        check(
          resumeRequest !== undefined &&
            configUpdates(resumeRequest).some(
              (item) =>
                item.reasoning?.effort === 'high' &&
                object(item.text?.['format']) &&
                item.text?.['format'] !== undefined,
            ),
          'configuration update survives restart with its fields',
        ),
        check(
          resumeFollow !== undefined &&
            duplicateIds(resumeFollow).length === 0 &&
            hasOrderedSubsequence(windowIds(resumeFollow), [
              'cmp_alpha',
              'cu_alpha',
              'rs_after_alpha',
              'msg_alpha_after',
              'fc_alpha_2',
              'msg_alpha_t2_done',
              'fc_alpha_3',
            ]),
          'post-resume tool call appends after the replayed native window',
        ),
        check(
          boot2Events.some(
            (event) => event.type === 'tool/call' && event.data['name'] === 'read',
          ) &&
            toolResults(boot2Events, sid, 'read').some((row) => row.ok) &&
            toolResults(boot2Events, sid, 'read').some((row) => row.callId.includes(CALL3)),
          'resumed process completes a real read tool roundtrip',
        ),
        checkAbsent(
          resumeFollow?.body ?? {},
          OLD,
          'post-resume tool request keeps old prefix absent',
        ),
      )
      return checks
    } finally {
      await sdk1?.kill().catch(() => undefined)
      await sdk2?.kill().catch(() => undefined)
      await closeQuietly(provider)
    }
  },
}

// ---------------------------------------------------------------------------
// N1b: explicit /responses/compact with retained ordered window, configuration
// restoration and restart replay.
// ---------------------------------------------------------------------------

export const n1bExplicitScenario: CompactScenario = {
  id: 'n1b-explicit-ordered-window',
  description:
    'Explicit /compact returns a complete ordered window (including retained messages), strips and restores configuration updates, and replays after restart.',
  async run(ctx) {
    const { ws, dshHome, env } = layout(ctx)
    const probeFile = path.join(ws, 'probe-beta.txt')
    fs.writeFileSync(probeFile, 'retained-beta-content\n')
    const CMP_AUTO = opacity('cmp_auto_beta')
    const CMP_BETA = opacity('cmp_beta')
    const CALL1 = 'call_beta_1'
    const CALL2 = 'call_beta_2'
    const CALL3 = 'call_beta_3'
    const OLD = 'OLD-PREFIX-BETA'
    const AUTO_PROMPT = 'AUTO-BETA seed the window'
    const SEED_PROMPT = 'SEED-BETA seed the history'
    const AFTER_EXPLICIT = 'EXPLICIT-AFTER-BETA use read'
    const RESUME_PROMPT = 'AFTER-RESUME-BETA use read again'
    const window: readonly ResponseItem[] = [
      userMessage('msg_keep_beta', 'RETAINED-CONTEXT-BETA'),
      compactionItem('cmp_beta', CMP_BETA),
      assistantMessage('msg_window_tail', 'WINDOW-TAIL-BETA'),
    ]

    const handler: ProviderHandler = (request) => {
      if (request.endpoint === 'compact') {
        const compactInput = request.body['input']
        if (
          !Array.isArray(compactInput) ||
          compactInput.some((item) => object(item) && item['type'] === 'configuration_update')
        ) {
          return {
            kind: 'error',
            status: 400,
            body: {
              error: {
                message: 'configuration_update input is rejected by /responses/compact',
                type: 'invalid_request_error',
                code: 'configuration_update_not_allowed',
              },
            },
          }
        }
        return { kind: 'window', responseId: 'cmp_resp_beta', output: window }
      }
      if (outputFor(request, CALL3) !== undefined)
        return items([assistantMessage('msg_beta_r3_done', 'resume beta done')])
      if (promptHas(request, RESUME_PROMPT))
        return items([functionCallItem('fc_beta_3', CALL3, 'read', { file_path: probeFile })])
      if (outputFor(request, CALL2) !== undefined)
        return items([assistantMessage('msg_beta_after_done', 'explicit window roundtrip done')])
      if (promptHas(request, AFTER_EXPLICIT))
        return items([functionCallItem('fc_beta_2', CALL2, 'read', { file_path: probeFile })])
      if (promptHas(request, SEED_PROMPT)) {
        if (outputFor(request, CALL1) !== undefined)
          return items([assistantMessage('msg_beta_seed_done', 'beta seed tool done')])
        return items([
          assistantMessage('msg_seed_beta', `seed history ${OLD}`),
          functionCallItem('fc_beta_1', CALL1, 'write', {
            file_path: probeFile,
            content: 'retained-beta-content\n',
          }),
        ])
      }
      if (outputFor(request, CALL1) !== undefined)
        return items([assistantMessage('msg_beta_seed_done', 'beta seed tool done')])
      if (promptHas(request, AUTO_PROMPT))
        return items([
          compactionItem('cmp_auto_beta', CMP_AUTO),
          configurationUpdate('cu_auto_beta', { effort: 'low', format: { type: 'text' } }),
          assistantMessage('msg_beta_auto_after', 'AUTO-WINDOW-BEFORE-EXPLICIT'),
        ])
      return items([assistantMessage('msg_unexpected_beta', 'unexpected request')])
    }

    const provider = await startProvider(ctx, { model: MODEL, handler })
    const checks: Check[] = []
    let sdk1: SdkClient | undefined
    let sdk2: SdkClient | undefined
    try {
      const patch1 = writeNativePatch(ctx.logDir, 'n1b-patch-auto-explicit', {
        baseURL: provider.baseURL,
        auto: true,
        explicit: true,
      })
      const sid = 'session-n1b-explicit'
      sdk1 = await boot(ctx, { boot: 1, patchPath: patch1, env, ws, dshHome })

      // Turn 1 produces a valid native window that also carries a configuration update.
      await promptWait(sdk1, sid, AUTO_PROMPT)

      // Seed additional plaintext history after the native window, using a real tool roundtrip.
      const seedStart = provider.requests.length
      await promptWait(sdk1, sid, SEED_PROMPT)
      const seedRequest = provider.requests[seedStart]
      const seedFollow = provider.requests[seedStart + 1]
      checks.push(
        check(
          seedRequest !== undefined &&
            compactItems(seedRequest).some((item) => item.encrypted_content === CMP_AUTO) &&
            configUpdates(seedRequest).some((item) => item.id === 'cu_auto_beta') &&
            messageItems(seedRequest).some((item) =>
              itemText(item).includes('AUTO-WINDOW-BEFORE-EXPLICIT'),
            ),
          'initial auto response creates a native window carrying a configuration_update item',
        ),
      )
      const compactStart = provider.requests.length
      const compactBefore = sdk1.events.length
      let compactResult: JsonRecord | undefined
      let compactFailed = false
      try {
        compactResult = await sdk1.query(sid, '/compact')
        await sdk1.wait(sid)
      } catch {
        compactFailed = true
      }
      const compactRequest = provider.requests
        .slice(compactStart)
        .find((request) => request.endpoint === 'compact')
      const manualEvents = sdk1.events.slice(compactBefore).filter((e) => e.sessionId === sid)
      const manualEnds = compactionEnds(manualEvents, sid)

      await promptWait(sdk1, sid, AFTER_EXPLICIT)
      const afterExplicit = provider.requests.find(
        (request) => request.endpoint === 'responses' && promptHas(request, AFTER_EXPLICIT),
      )
      const afterExplicitIndex =
        afterExplicit === undefined ? -1 : provider.requests.indexOf(afterExplicit)
      const afterExplicitFollow =
        afterExplicitIndex === -1 ? undefined : provider.requests[afterExplicitIndex + 1]

      checks.push(
        check(
          seedRequest !== undefined &&
            seedFollow !== undefined &&
            duplicateIds(seedFollow).length === 0 &&
            outputFor(seedFollow, CALL1) !== undefined,
          'seed turn completes a tool roundtrip after the auto window',
        ),
        check(
          !compactFailed &&
            compactResult !== undefined &&
            compactResult['kind'] === 'command' &&
            object(compactResult['execution']) &&
            object(compactResult['execution']['result']) &&
            compactResult['execution']['result']['kind'] === 'success' &&
            typeof compactResult['execution']['result']['sourceEventSeq'] === 'number',
          '/compact committed a successful command result',
        ),
        check(
          manualEnds.length === 1 && manualEnds.every((end) => end.error === undefined),
          'explicit compaction emits exactly one successful compaction/end',
        ),
        check(
          compactRequest !== undefined &&
            compactRequest.body['model'] === MODEL &&
            Array.isArray(compactRequest.body['input']) &&
            compactRequest.body['store'] === undefined &&
            compactRequest.body['previous_response_id'] === undefined &&
            (compactRequest.body['input'] as unknown[]).every(
              (item) => !(object(item) && item['type'] === 'configuration_update'),
            ),
          'explicit compact request is { model, input } with configuration updates stripped and no previous_response_id/store',
        ),
        check(
          compactRequest !== undefined &&
            messageItems(compactRequest).some((item) => itemText(item).includes('SEED-BETA')),
          'explicit compact request carries the pre-compaction history',
        ),
        check(
          afterExplicit !== undefined &&
            duplicateIds(afterExplicit).length === 0 &&
            hasOrderedSubsequence(orderedIds(afterExplicit), [
              'msg_keep_beta',
              'cmp_beta',
              'msg_window_tail',
            ]) &&
            promptHas(afterExplicit, AFTER_EXPLICIT),
          'next request keeps the entire ordered explicit window (retained message, compaction, tail) plus new input',
        ),
        check(
          afterExplicit !== undefined &&
            compactItems(afterExplicit).length === 1 &&
            compactItems(afterExplicit)[0]?.encrypted_content === CMP_BETA &&
            (() => {
              const ids = orderedIds(afterExplicit)
              return ids.filter((id) => id === 'msg_keep_beta').length === 1
            })(),
          'explicit window items are replayed once, including retained message and opaque compaction item',
        ),
        check(
          afterExplicit !== undefined &&
            configUpdates(afterExplicit).length === 1 &&
            configUpdates(afterExplicit)[0]?.reasoning?.effort === 'low' &&
            object(configUpdates(afterExplicit)[0]?.text?.['format']),
          'fresh configuration_update restores the latest effort and format after the explicit window',
        ),
        checkAbsent(
          afterExplicit?.body ?? {},
          OLD,
          'old prefix text is absent after explicit compaction',
        ),
        checkAbsent(
          afterExplicit?.body ?? {},
          'SEED-BETA',
          'superseded seed prompt is absent after explicit compaction',
        ),
        check(
          afterExplicit !== undefined &&
            ['cmp_auto_beta', 'cu_auto_beta', 'msg_beta_auto_after', 'msg_beta_seed_done'].every(
              (id) => !itemHasId(afterExplicit, id),
            ),
          'superseded window ids and old config update id are absent after explicit compaction',
        ),
        check(
          afterExplicitFollow !== undefined &&
            outputFor(afterExplicitFollow, CALL2) !== undefined &&
            hasOrderedSubsequence(orderedIds(afterExplicitFollow), [
              'msg_keep_beta',
              'cmp_beta',
              'msg_window_tail',
              'fc_beta_2',
            ]),
          'tool roundtrip after explicit compaction appends after the complete window',
        ),
      )

      await sdk1.shutdown()
      sdk1 = undefined

      const patch2 = writeNativePatch(ctx.logDir, 'n1b-patch-replay-only', {
        baseURL: provider.baseURL,
        auto: false,
      })
      const boot2Start = provider.requests.length
      sdk2 = await boot(ctx, { boot: 2, patchPath: patch2, env, ws, dshHome })
      await sdk2.resume(sid)
      await promptWait(sdk2, sid, RESUME_PROMPT)
      const resumed = provider.requests[boot2Start]
      const resumedFollow = provider.requests[boot2Start + 1]
      const boot2Events = sdk2.events.filter((event) => event.sessionId === sid)

      checks.push(
        check(
          resumed !== undefined &&
            resumed.body['context_management'] === undefined &&
            compactItems(resumed).length === 1 &&
            compactItems(resumed)[0]?.encrypted_content === CMP_BETA &&
            duplicateIds(resumed).length === 0,
          'resumed process replays the explicit native window once with creation disabled',
        ),
        check(
          resumed !== undefined &&
            hasOrderedSubsequence(orderedIds(resumed), [
              'msg_keep_beta',
              'cmp_beta',
              'msg_window_tail',
              'fc_beta_2',
              'msg_beta_after_done',
            ]) &&
            promptHas(resumed, RESUME_PROMPT),
          'resumed request preserves the explicit ordered window and later items',
        ),
        checkAbsent(resumed?.body ?? {}, OLD, 'resumed explicit request has no old prefix'),
        checkAbsent(
          resumed?.body ?? {},
          'SEED-BETA',
          'resumed explicit request has no superseded seed prompt',
        ),
        check(
          resumedFollow !== undefined &&
            outputFor(resumedFollow, CALL3) !== undefined &&
            hasOrderedSubsequence(orderedIds(resumedFollow), [
              'msg_keep_beta',
              'cmp_beta',
              'msg_window_tail',
              'fc_beta_2',
              'fc_beta_3',
            ]),
          'resumed explicit tool roundtrip appends after the preserved window',
        ),
        check(
          boot2Events.some(
            (event) => event.type === 'tool/call' && event.data['name'] === 'read',
          ) && toolResults(boot2Events, sid, 'read').some((row) => row.ok),
          'resumed explicit process completes a read tool roundtrip',
        ),
      )
      return checks
    } finally {
      await sdk1?.kill().catch(() => undefined)
      await sdk2?.kill().catch(() => undefined)
      await closeQuietly(provider)
    }
  },
}

// ---------------------------------------------------------------------------
// N3: forks before and after compaction, resumed in fresh processes.
// ---------------------------------------------------------------------------

export const forkScenario: CompactScenario = {
  id: 'n1-forks-before-after',
  description:
    'Real SessionController forks before and after compaction; parent and both children resume in fresh processes.',
  async run(ctx) {
    const { ws, dshHome, env } = layout(ctx)
    const probeFile = path.join(ws, 'probe-gamma.txt')
    fs.writeFileSync(probeFile, 'gamma-content\n')
    const CMP = opacity('cmp_gamma')
    const CALL_WRITE = 'call_gamma_write'
    const CALL_READ_EARLY = 'call_gamma_read_early'
    const CALL_READ_LATE = 'call_gamma_read_late'
    const CALL_READ_PARENT = 'call_gamma_read_parent'
    const SEED = 'FORK-SEED-GAMMA write the probe'
    const COMPACT = 'FORK-COMPACT'
    const PARENT_POST = 'FORK-PARENT-POST'
    const PARENT_AFTER = 'PARENT-AFTER'
    const EARLY_AFTER = 'EARLY-CHILD-AFTER'
    const LATE_AFTER = 'LATE-CHILD-AFTER'

    const handler: ProviderHandler = (request) => {
      if (request.endpoint === 'compact')
        return {
          kind: 'error',
          status: 400,
          body: {
            error: { message: 'unexpected explicit compact', type: 'invalid_request_error' },
          },
        }
      if (promptHas(request, PARENT_AFTER)) {
        if (outputFor(request, CALL_READ_PARENT) !== undefined)
          return items([assistantMessage('msg_parent_after_done', 'parent after done')])
        return items([
          functionCallItem('fc_parent_read', CALL_READ_PARENT, 'read', { file_path: probeFile }),
        ])
      }
      if (promptHas(request, EARLY_AFTER)) {
        if (outputFor(request, CALL_READ_EARLY) !== undefined)
          return items([assistantMessage('msg_early_after_done', 'early child after done')])
        return items([
          functionCallItem('fc_early_read', CALL_READ_EARLY, 'read', { file_path: probeFile }),
        ])
      }
      if (promptHas(request, LATE_AFTER)) {
        if (outputFor(request, CALL_READ_LATE) !== undefined)
          return items([assistantMessage('msg_late_after_done', 'late child after done')])
        return items([
          functionCallItem('fc_late_read', CALL_READ_LATE, 'read', { file_path: probeFile }),
        ])
      }
      if (promptHas(request, PARENT_POST))
        return items([assistantMessage('msg_parent_post', 'PARENT-POST-TURN')])
      if (promptHas(request, COMPACT))
        return items([
          compactionItem('cmp_gamma', CMP),
          configurationUpdate('cu_gamma', { effort: 'high' }),
          assistantMessage('msg_gamma_after', 'GAMMA-AFTER'),
        ])
      if (promptHas(request, SEED)) {
        if (outputFor(request, CALL_WRITE) !== undefined)
          return items([assistantMessage('msg_f1_done', 'gamma seed tool done')])
        return items([
          assistantMessage('msg_fork_seed', 'FORK-OLD-GAMMA seed history'),
          functionCallItem('fc_f1', CALL_WRITE, 'write', {
            file_path: probeFile,
            content: 'gamma-content\n',
          }),
        ])
      }
      if (outputFor(request, CALL_WRITE) !== undefined)
        return items([assistantMessage('msg_f1_done', 'gamma seed tool done')])
      return items([assistantMessage('msg_unexpected_gamma', 'unexpected request')])
    }

    const provider = await startProvider(ctx, { model: MODEL, handler })
    const checks: Check[] = []
    const sdks: SdkClient[] = []
    try {
      const patch1 = writeNativePatch(ctx.logDir, 'fork-patch-generate', {
        baseURL: provider.baseURL,
        auto: true,
        web: true,
      })
      const sid = 'session-fork-parent'
      let sdk = await boot(ctx, { boot: 1, patchPath: patch1, env, ws, dshHome })
      sdks.push(sdk)
      const api = await connectDshApi(await sdk.webUrl())
      await promptWait(sdk, sid, SEED)
      const earlyFork = await api.rpc('session/fork', { sessionId: sid })
      const earlyId = typeof earlyFork['sessionId'] === 'string' ? earlyFork['sessionId'] : ''
      await promptWait(sdk, sid, COMPACT)
      const lateFork = await api.rpc('session/fork', { sessionId: sid })
      const lateId = typeof lateFork['sessionId'] === 'string' ? lateFork['sessionId'] : ''
      await promptWait(sdk, sid, PARENT_POST)
      await sdk.shutdown()
      sdks.pop()

      checks.push(
        check(
          earlyId.length > 0 && lateId.length > 0 && earlyId !== lateId,
          'two real SessionController forks were created from the parent session through /api/session/fork',
        ),
      )

      const patchReplay = writeNativePatch(ctx.logDir, 'fork-patch-replay', {
        baseURL: provider.baseURL,
        auto: false,
      })
      let bootNumber = 1

      // Resume parent in a new process.
      const parentStart = provider.requests.length
      sdk = await boot(ctx, { boot: ++bootNumber, patchPath: patchReplay, env, ws, dshHome })
      sdks.push(sdk)
      await sdk.resume(sid)
      await promptWait(sdk, sid, PARENT_AFTER)
      const parentRequest = provider.requests[parentStart]
      const parentFollow = provider.requests[parentStart + 1]
      const parentEvents = sdk.events.filter((event) => event.sessionId === sid)
      checks.push(
        check(
          parentRequest !== undefined &&
            compactItems(parentRequest).length === 1 &&
            compactItems(parentRequest)[0]?.encrypted_content === CMP &&
            hasOrderedSubsequence(orderedIds(parentRequest), [
              'cmp_gamma',
              'cu_gamma',
              'msg_gamma_after',
              'msg_parent_post',
            ]) &&
            promptHas(parentRequest, PARENT_AFTER),
          'resumed parent replays native window plus post-compaction fork turn in order',
        ),
        checkAbsent(
          parentRequest?.body ?? {},
          'FORK-OLD-GAMMA',
          'parent request has no old prefix',
        ),
        check(
          parentRequest !== undefined &&
            ['msg_fork_seed', 'fc_f1', 'msg_f1_done'].every((id) => !itemHasId(parentRequest, id)),
          'parent request drops pre-compaction history',
        ),
        check(
          parentRequest !== undefined && parentRequest.body['context_management'] === undefined,
          'parent replay request has creation disabled',
        ),
        check(
          parentFollow !== undefined &&
            outputFor(parentFollow, CALL_READ_PARENT) !== undefined &&
            duplicateIds(parentFollow).length === 0,
          'parent tool roundtrip after resume appends without duplication',
        ),
        check(
          toolResults(parentEvents, sid, 'read').some((row) => row.ok),
          'parent resumed process completes a read tool roundtrip',
        ),
      )
      await sdk.shutdown()
      sdks.pop()

      // Resume the early fork (cut before compaction) in another process. It
      // never had a native window, so creation stays enabled for the strict route.
      const earlyStart = provider.requests.length
      sdk = await boot(ctx, { boot: ++bootNumber, patchPath: patch1, env, ws, dshHome })
      sdks.push(sdk)
      await sdk.resume(earlyId)
      await promptWait(sdk, earlyId, EARLY_AFTER)
      const earlyRequest = provider.requests[earlyStart]
      const earlyFollow = provider.requests[earlyStart + 1]
      const earlyEvents = sdk.events.filter((event) => event.sessionId === earlyId)
      checks.push(
        check(
          earlyRequest !== undefined &&
            promptHas(earlyRequest, EARLY_AFTER) &&
            compactItems(earlyRequest).length === 0 &&
            configUpdates(earlyRequest).length === 0,
          'early fork request has no native compaction items',
        ),
        check(
          earlyRequest !== undefined &&
            messageItems(earlyRequest).some((item) => itemText(item).includes('FORK-OLD-GAMMA')) &&
            orderedIds(earlyRequest).includes('msg_fork_seed') &&
            orderedIds(earlyRequest).includes('msg_f1_done'),
          'early fork resumes the pre-compaction plaintext turn it inherited',
        ),
        check(
          earlyRequest !== undefined &&
            !userHistoryHas(earlyRequest, COMPACT) &&
            !userHistoryHas(earlyRequest, PARENT_POST) &&
            !orderedIds(earlyRequest).includes('cmp_gamma'),
          'early fork does not inherit the later compaction or parent turn',
        ),
        check(
          earlyFollow !== undefined &&
            outputFor(earlyFollow, CALL_READ_EARLY) !== undefined &&
            toolResults(earlyEvents, earlyId, 'read').some((row) => row.ok),
          'early fork completes a distinct read tool roundtrip after resume',
        ),
      )
      await sdk.shutdown()
      sdks.pop()

      // Resume the late fork (cut after compaction) in another process.
      const lateStart = provider.requests.length
      sdk = await boot(ctx, { boot: ++bootNumber, patchPath: patchReplay, env, ws, dshHome })
      sdks.push(sdk)
      await sdk.resume(lateId)
      await promptWait(sdk, lateId, LATE_AFTER)
      const lateRequest = provider.requests[lateStart]
      const lateFollow = provider.requests[lateStart + 1]
      const lateEvents = sdk.events.filter((event) => event.sessionId === lateId)
      checks.push(
        check(
          lateRequest !== undefined &&
            compactItems(lateRequest).length === 1 &&
            compactItems(lateRequest)[0]?.encrypted_content === CMP &&
            hasOrderedSubsequence(orderedIds(lateRequest), [
              'cmp_gamma',
              'cu_gamma',
              'msg_gamma_after',
            ]) &&
            promptHas(lateRequest, LATE_AFTER),
          'late fork replays the inherited native compaction window',
        ),
        checkAbsent(
          lateRequest?.body ?? {},
          'FORK-OLD-GAMMA',
          'late fork request has no superseded plaintext prefix',
        ),
        check(
          lateRequest !== undefined &&
            !orderedIds(lateRequest).includes('msg_parent_post') &&
            !userHistoryHas(lateRequest, PARENT_POST),
          'late fork does not inherit the parent turn after its creation',
        ),
        check(
          lateFollow !== undefined &&
            outputFor(lateFollow, CALL_READ_LATE) !== undefined &&
            toolResults(lateEvents, lateId, 'read').some((row) => row.ok) &&
            orderedIds(lateFollow).includes('cmp_gamma'),
          'late fork completes a distinct read tool roundtrip after resume',
        ),
      )
      return checks
    } finally {
      // oxlint-disable-next-line no-await-in-loop -- Stop SDK processes in startup order.
      for (const sdk of sdks) await sdk.kill().catch(() => undefined)
      await closeQuietly(provider)
    }
  },
}

// ---------------------------------------------------------------------------
// Creation-disabled replay and explicit /compact refusal.
// ---------------------------------------------------------------------------

export const noCreationScenario: CompactScenario = {
  id: 'n1-no-creation-mode',
  description:
    'With creation disabled, resume still replays native state while /compact cannot create a new checkpoint.',
  async run(ctx) {
    const { ws, dshHome, env } = layout(ctx)
    const probeFile = path.join(ws, 'probe-nc.txt')
    fs.writeFileSync(probeFile, 'nc-content\n')
    const CMP = opacity('cmp_nc')
    const CALL_WRITE = 'call_nc_write'
    const CALL_READ = 'call_nc_read'
    const OLD = 'NO-CREATE-OLD-HISTORY'
    const SEED = 'NO-CREATE-SEED'
    const COMPACT = 'NO-CREATE-COMPACT'
    const REPLAY = 'NO-CREATE-REPLAY'
    const AFTER = 'NO-CREATE-AFTER'

    const handler: ProviderHandler = (request) => {
      if (request.endpoint === 'compact')
        return {
          kind: 'window',
          responseId: 'cmp_resp_nc',
          output: [compactionItem('cmp_forbidden', opacity('cmp_forbidden'))],
        }
      if (promptHas(request, AFTER)) {
        if (outputFor(request, CALL_READ) !== undefined)
          return items([assistantMessage('msg_nc_after_done', 'nc after done')])
        return items([functionCallItem('fc_nc_read', CALL_READ, 'read', { file_path: probeFile })])
      }
      if (promptHas(request, REPLAY))
        return items([assistantMessage('msg_nc_replay', 'nc replay ordinary response')])
      if (promptHas(request, COMPACT))
        return items([
          compactionItem('cmp_nc', CMP),
          configurationUpdate('cu_nc', { effort: 'high' }),
          assistantMessage('msg_nc_after', 'NATIVE-NC-AFTER'),
        ])
      if (promptHas(request, SEED)) {
        if (outputFor(request, CALL_WRITE) !== undefined)
          return items([assistantMessage('msg_nc_seed_done', 'nc seed done')])
        return items([
          assistantMessage('msg_nc_seed', `seed history ${OLD}`),
          functionCallItem('fc_nc_write', CALL_WRITE, 'write', {
            file_path: probeFile,
            content: 'nc-content\n',
          }),
        ])
      }
      if (outputFor(request, CALL_WRITE) !== undefined)
        return items([assistantMessage('msg_nc_seed_done', 'nc seed done')])
      return items([assistantMessage('msg_unexpected_nc', 'unexpected request')])
    }

    const provider = await startProvider(ctx, { model: MODEL, handler })
    const checks: Check[] = []
    let sdk1: SdkClient | undefined
    let sdk2: SdkClient | undefined
    try {
      const patch1 = writeNativePatch(ctx.logDir, 'nc-patch-auto', {
        baseURL: provider.baseURL,
        auto: true,
      })
      const sid = 'session-n1-nc'
      sdk1 = await boot(ctx, { boot: 1, patchPath: patch1, env, ws, dshHome })
      await promptWait(sdk1, sid, SEED)
      await promptWait(sdk1, sid, COMPACT)
      const boot1Reqs = provider.requests
      checks.push(
        check(
          boot1Reqs.some(
            (request) => request.endpoint === 'responses' && promptHas(request, COMPACT),
          ),
          'boot 1 auto compaction request reached the provider',
        ),
      )
      await sdk1.shutdown()
      sdk1 = undefined

      const patch2 = writeNativePatch(ctx.logDir, 'nc-patch-disabled', {
        baseURL: provider.baseURL,
        auto: false,
      })
      const boot2Start = provider.requests.length
      sdk2 = await boot(ctx, { boot: 2, patchPath: patch2, env, ws, dshHome })
      await sdk2.resume(sid)
      await promptWait(sdk2, sid, REPLAY)
      const replayRequest = provider.requests[boot2Start]
      const compactBeforeEvents = sdk2.events.length
      let compactAttempt = 'returned'
      try {
        const result = await sdk2.query(sid, '/compact')
        await sdk2.wait(sid)
        if (
          object(result['execution']) &&
          object(result['execution']['result']) &&
          result['execution']['result']['kind'] === 'success'
        ) {
          compactAttempt = 'success'
        }
      } catch {
        compactAttempt = 'rejected'
      }
      await promptWait(sdk2, sid, AFTER)
      const afterRequest = provider.requests[boot2Start + 1]
      const afterFollow = provider.requests[boot2Start + 2]
      const boot2Events = sdk2.events.filter((event) => event.sessionId === sid)
      const lateEnds = compactionEnds(
        sdk2.events.slice(compactBeforeEvents).filter((event) => event.sessionId === sid),
        sid,
      )
      const afterIndex = provider.requests.indexOf(afterRequest)

      checks.push(
        check(
          replayRequest !== undefined &&
            replayRequest.body['context_management'] === undefined &&
            compactItems(replayRequest).length === 1 &&
            compactItems(replayRequest)[0]?.encrypted_content === CMP &&
            hasOrderedSubsequence(orderedIds(replayRequest), ['cmp_nc', 'cu_nc', 'msg_nc_after']),
          'creation-disabled resume replays the native window without new-compaction fields',
        ),
        checkAbsent(replayRequest?.body ?? {}, OLD, 'creation-disabled replay has no old prefix'),
        check(
          provider.requestsOf('compact').length === 0,
          'creation-disabled /compact sends no /responses/compact request',
        ),
        check(
          compactAttempt !== 'success' &&
            lateEnds.every((end) => end.error !== undefined || end.seq < compactBeforeEvents) &&
            lateEnds.every((end) => end.error !== undefined),
          'creation-disabled /compact does not report a successful compaction/end',
        ),
        check(
          afterRequest !== undefined &&
            afterIndex !== -1 &&
            compactItems(afterRequest).length === 1 &&
            compactItems(afterRequest)[0]?.encrypted_content === CMP &&
            hasOrderedSubsequence(orderedIds(afterRequest), ['cmp_nc', 'cu_nc', 'msg_nc_after']) &&
            promptHas(afterRequest, AFTER) &&
            !orderedIds(afterRequest).includes('cmp_forbidden'),
          'failed /compact preserves the original native window unchanged',
        ),
        check(
          afterFollow !== undefined &&
            outputFor(afterFollow, CALL_READ) !== undefined &&
            toolResults(boot2Events, sid, 'read').some((row) => row.ok) &&
            orderedIds(afterFollow).includes('cmp_nc'),
          'tool roundtrip after refused /compact keeps the original native window',
        ),
      )
      return checks
    } finally {
      await sdk1?.kill().catch(() => undefined)
      await sdk2?.kill().catch(() => undefined)
      await closeQuietly(provider)
    }
  },
}

// ---------------------------------------------------------------------------
// Failure rejection, HTTP failure, empty compaction payload and truncated
// stream: none may pollute the previous complete history.
// ---------------------------------------------------------------------------

export const failureScenario: CompactScenario = {
  id: 'n1-failure-rejection',
  description:
    'Rejected /compact, HTTP error, failed SSE turn and invalid empty compaction payload preserve prior history.',
  async run(ctx) {
    const { ws, dshHome, env } = layout(ctx)
    const probeFile = path.join(ws, 'probe-fail.txt')
    fs.writeFileSync(probeFile, 'fail-content\n')
    const OLD = 'FAILURE-OLD-BASE'
    const CALL1 = 'call_fail_1'
    const SEED = 'FAILURE-SEED'
    const AFTER_REJECT = 'FAILURE-AFTER-REJECT'
    const AUTO_ERROR = 'FAILURE-AUTO-ERROR'
    const AFTER_ERROR = 'FAILURE-AFTER-ERROR'
    const EMPTY_PROMPT = 'FAILURE-INCOMPLETE-EMPTY'
    const AFTER_EMPTY = 'FAILURE-AFTER-EMPTY'

    const handler: ProviderHandler = (request) => {
      if (request.endpoint === 'compact') {
        return {
          kind: 'error',
          status: 400,
          body: {
            error: {
              message: 'synthetic compact rejection',
              type: 'invalid_request_error',
              code: 'synthetic_rejected',
            },
          },
        }
      }
      if (promptHas(request, AFTER_EMPTY) || promptHas(request, EMPTY_PROMPT)) {
        if (promptHas(request, EMPTY_PROMPT) && !promptHas(request, AFTER_EMPTY)) {
          return items(
            [
              {
                id: 'cmp_empty',
                type: 'compaction',
                encrypted_content: '',
              },
              assistantMessage('msg_after_empty', 'empty payload reply'),
            ],
            { responseId: 'resp_empty' },
          )
        }
        return items([assistantMessage('msg_after_empty_done', 'after empty done')])
      }
      if (promptHas(request, AFTER_ERROR)) {
        return items([assistantMessage('msg_after_error_done', 'after error done')])
      }
      if (promptHas(request, AUTO_ERROR)) {
        return {
          kind: 'error',
          status: 500,
          body: {
            error: {
              message: 'synthetic upstream server failure',
              type: 'server_error',
              code: 'synthetic_server_error',
            },
          },
        }
      }
      if (promptHas(request, AFTER_REJECT)) {
        return items([assistantMessage('msg_after_reject_done', 'after reject done')])
      }
      if (promptHas(request, SEED)) {
        if (outputFor(request, CALL1) !== undefined)
          return items([assistantMessage('msg_fail_seed_done', 'fail seed done')])
        return items([
          assistantMessage('msg_fail_seed', `seed history ${OLD}`),
          functionCallItem('fc_fail_1', CALL1, 'write', {
            file_path: probeFile,
            content: 'fail-content\n',
          }),
        ])
      }
      if (outputFor(request, CALL1) !== undefined)
        return items([assistantMessage('msg_fail_seed_done', 'fail seed done')])
      return items([assistantMessage('msg_unexpected_fail', 'unexpected request')])
    }

    const provider = await startProvider(ctx, { model: MODEL, handler })
    const checks: Check[] = []
    const sdks: SdkClient[] = []
    try {
      const patch = writeNativePatch(ctx.logDir, 'failure-patch-auto-explicit', {
        baseURL: provider.baseURL,
        auto: true,
        explicit: true,
      })
      const sid = 'session-n1-failure'
      let sdk = await boot(ctx, { boot: 1, patchPath: patch, env, ws, dshHome })
      sdks.push(sdk)
      await promptWait(sdk, sid, SEED)

      const rejectEventsStart = sdk.events.length
      let rejectFailed = false
      try {
        await sdk.query(sid, '/compact')
        await sdk.wait(sid)
      } catch {
        rejectFailed = true
      }
      const rejectEnds = compactionEnds(
        sdk.events.slice(rejectEventsStart).filter((event) => event.sessionId === sid),
        sid,
      )
      const rejectRequestCount = provider.requestsOf('compact').length
      await promptWait(sdk, sid, AFTER_REJECT)
      const afterReject = provider.requests.find(
        (request) => request.endpoint === 'responses' && promptHas(request, AFTER_REJECT),
      )
      checks.push(
        check(rejectRequestCount === 1, 'rejected /compact reached /responses/compact once'),
        check(
          rejectEnds.every((end) => end.error !== undefined),
          'rejected /compact never reported a successful compaction/end',
        ),
        check(
          !rejectFailed || rejectEnds.every((end) => end.error !== undefined),
          'rejected /compact failed visibly or logged an errored end',
        ),
        check(
          afterReject !== undefined &&
            compactItems(afterReject).length === 0 &&
            messageItems(afterReject).some((item) => itemText(item).includes(OLD)) &&
            promptHas(afterReject, AFTER_REJECT),
          'request after rejected /compact still carries prior plaintext history',
        ),
      )
      await sdk.shutdown()
      sdks.pop()

      // HTTP failure on a normal automatic request.
      sdk = await boot(ctx, { boot: 2, patchPath: patch, env, ws, dshHome })
      sdks.push(sdk)
      await sdk.resume(sid)
      const errorStart = provider.requests.length
      const errorEventsStart = sdk.events.length
      let autoFailed = false
      try {
        await promptWait(sdk, sid, AUTO_ERROR)
      } catch {
        autoFailed = true
      }
      const autoTurnFailed = failedTurns(sdk.events.slice(errorEventsStart), sid) >= 1
      checks.push(
        check(
          (autoFailed || autoTurnFailed) &&
            provider.requests.slice(errorStart).some((request) => promptHas(request, AUTO_ERROR)),
          'HTTP 500 automatic request fails the turn visibly',
        ),
      )
      await sdk.kill().catch(() => undefined)
      sdks.pop()

      sdk = await boot(ctx, { boot: 3, patchPath: patch, env, ws, dshHome })
      sdks.push(sdk)
      await sdk.resume(sid)
      await promptWait(sdk, sid, AFTER_ERROR)
      const afterError = provider.requests.find(
        (request) => request.endpoint === 'responses' && promptHas(request, AFTER_ERROR),
      )
      checks.push(
        check(
          afterError !== undefined &&
            compactItems(afterError).length === 0 &&
            messageItems(afterError).some((item) => itemText(item).includes(OLD)) &&
            promptHas(afterError, AFTER_ERROR),
          'fresh process after HTTP failure preserves prior complete history and commits no partial window',
        ),
      )
      await sdk.shutdown()
      sdks.pop()

      // Invalid empty compaction payload on a normally completed response.
      sdk = await boot(ctx, { boot: 4, patchPath: patch, env, ws, dshHome })
      sdks.push(sdk)
      await sdk.resume(sid)
      let emptyFailed = false
      try {
        await promptWait(sdk, sid, EMPTY_PROMPT)
      } catch {
        emptyFailed = true
      }
      await sdk.kill().catch(() => undefined)
      sdks.pop()

      sdk = await boot(ctx, { boot: 5, patchPath: patch, env, ws, dshHome })
      sdks.push(sdk)
      await sdk.resume(sid)
      await promptWait(sdk, sid, AFTER_EMPTY)
      const afterEmpty = provider.requests.find(
        (request) => request.endpoint === 'responses' && promptHas(request, AFTER_EMPTY),
      )
      checks.push(
        check(
          afterEmpty !== undefined &&
            !orderedIds(afterEmpty).includes('cmp_empty') &&
            compactItems(afterEmpty).length === 0 &&
            messageItems(afterEmpty).some((item) => itemText(item).includes(OLD)),
          'empty compaction payload is never replayed as native state',
        ),
        check(
          afterEmpty !== undefined && promptHas(afterEmpty, AFTER_EMPTY),
          `empty payload attempt ${emptyFailed ? 'failed' : 'completed'} without polluting the next request`,
        ),
      )
      await sdk.shutdown()
      sdks.pop()
      return checks
    } finally {
      // oxlint-disable-next-line no-await-in-loop -- Stop SDK processes in startup order.
      for (const sdk of sdks) await sdk.kill().catch(() => undefined)
      await closeQuietly(provider)
    }
  },
}

// ---------------------------------------------------------------------------
// Abort: process killed while a partial compaction stream is in flight, then a
// fresh process resumes; a later truncated stream also fails cleanly.
// ---------------------------------------------------------------------------

export const abortScenario: CompactScenario = {
  id: 'n1-abort-kill',
  description:
    'SIGKILL during a partial compaction stream and a truncated stream leave the previous history intact after restart.',
  async run(ctx) {
    const { ws, dshHome, env } = layout(ctx)
    const probeFile = path.join(ws, 'probe-abort.txt')
    fs.writeFileSync(probeFile, 'abort-content\n')
    const OLD = 'ABORT-OLD-DELTA'
    const CALL1 = 'call_abort_1'
    const CALL2 = 'call_abort_2'
    const CALL3 = 'call_abort_3'
    const SEED = 'ABORT-SEED'
    const HANG = 'ABORT-COMPACT'
    const TRUNCATED = 'ABORT-TRUNCATED'
    const AFTER_RESUME = 'ABORT-AFTER-RESUME'
    const AFTER_TRUNCATED = 'ABORT-AFTER-TRUNCATED'

    const handler: ProviderHandler = (request) => {
      if (request.endpoint === 'compact')
        return {
          kind: 'error',
          status: 400,
          body: {
            error: { message: 'unexpected explicit compact', type: 'invalid_request_error' },
          },
        }
      if (outputFor(request, CALL3) !== undefined)
        return items([assistantMessage('msg_abort_after_t_done', 'after truncated done')])
      if (promptHas(request, AFTER_TRUNCATED))
        return items([functionCallItem('fc_abort_3', CALL3, 'read', { file_path: probeFile })])
      const truncating = promptHas(request, TRUNCATED) || promptHas(request, HANG)
      if (!truncating && outputFor(request, CALL2) !== undefined)
        return items([assistantMessage('msg_abort_after_resume_done', 'after resume done')])
      if (!truncating && promptHas(request, AFTER_RESUME))
        return items([functionCallItem('fc_abort_2', CALL2, 'read', { file_path: probeFile })])
      if (truncating) {
        if (promptHas(request, TRUNCATED)) {
          return {
            kind: 'abort',
            events: [
              {
                event: 'response.created',
                data: {
                  type: 'response.created',
                  response: {
                    id: 'resp_truncated',
                    object: 'response',
                    created_at: 1_700_000_000,
                    status: 'in_progress',
                    model: MODEL,
                    output: [],
                  },
                },
              },
              {
                event: 'response.output_item.done',
                data: {
                  type: 'response.output_item.done',
                  output_index: 0,
                  item: compactionItem('cmp_truncated', opacity('cmp_truncated')),
                },
              },
            ],
          }
        }
        return {
          kind: 'hang',
          events: [
            {
              event: 'response.created',
              data: {
                type: 'response.created',
                response: {
                  id: 'resp_hang',
                  object: 'response',
                  created_at: 1_700_000_000,
                  status: 'in_progress',
                  model: MODEL,
                  output: [],
                },
              },
            },
            {
              event: 'response.output_item.done',
              data: {
                type: 'response.output_item.done',
                output_index: 0,
                item: compactionItem('cmp_partial', opacity('cmp_partial')),
              },
            },
          ],
        }
      }
      if (promptHas(request, SEED)) {
        if (outputFor(request, CALL1) !== undefined)
          return items([assistantMessage('msg_abort_seed_done', 'abort seed done')])
        return items([
          assistantMessage('msg_abort_seed', `seed history ${OLD}`),
          functionCallItem('fc_abort_1', CALL1, 'write', {
            file_path: probeFile,
            content: 'abort-content\n',
          }),
        ])
      }
      if (outputFor(request, CALL1) !== undefined)
        return items([assistantMessage('msg_abort_seed_done', 'abort seed done')])
      return items([assistantMessage('msg_unexpected_abort', 'unexpected request')])
    }

    const provider = await startProvider(ctx, { model: MODEL, handler })
    const checks: Check[] = []
    const sdks: SdkClient[] = []
    try {
      const patchAuto = writeNativePatch(ctx.logDir, 'abort-patch-auto', {
        baseURL: provider.baseURL,
        auto: true,
      })
      const sid = 'session-n1-abort'
      let sdk = await boot(ctx, { boot: 1, patchPath: patchAuto, env, ws, dshHome })
      sdks.push(sdk)
      await promptWait(sdk, sid, SEED)
      await sdk.shutdown()
      sdks.pop()

      // Boot 2: hang during compaction, then kill the process.
      sdk = await boot(ctx, { boot: 2, patchPath: patchAuto, env, ws, dshHome })
      sdks.push(sdk)
      await sdk.resume(sid)
      const hangStart = provider.requests.length
      const hangPrompt = sdk.prompt(sid, HANG)
      const hangWait = sdk.wait(sid).catch(() => 'failed')
      const hangRequest = await provider.waitForRequest(
        (request) => request.seq >= hangStart && promptHas(request, HANG),
        { after: hangStart, timeoutMs: 20_000 },
      )
      checks.push(
        check(
          hangRequest.endpoint === 'responses',
          'process-abort scenario reached the provider with a partial compaction request',
        ),
      )
      // Let dsh read the partial stream events before killing it mid-turn.
      await new Promise((resolve) => setTimeout(resolve, 300))
      await sdk.kill()
      sdks.pop()
      await hangPrompt.catch(() => undefined)
      await hangWait

      // Boot 3: resume after SIGKILL; creation stays enabled so the strict native
      // route remains admissible even though no checkpoint was ever installed.
      const resumeStart = provider.requests.length
      sdk = await boot(ctx, { boot: 3, patchPath: patchAuto, env, ws, dshHome })
      sdks.push(sdk)
      await sdk.resume(sid)
      await promptWait(sdk, sid, AFTER_RESUME)
      const resumed = provider.requests
        .slice(resumeStart)
        .find((request) => promptHas(request, AFTER_RESUME))
      const resumedFollow = provider.requests
        .slice(resumeStart)
        .find((request) => outputFor(request, CALL2) !== undefined)
      const boot3Events = sdk.events.filter((event) => event.sessionId === sid)
      checks.push(
        check(
          resumed !== undefined &&
            compactItems(resumed).length === 0 &&
            !orderedIds(resumed).includes('cmp_partial') &&
            messageItems(resumed).some((item) => itemText(item).includes(OLD)) &&
            promptHas(resumed, AFTER_RESUME),
          'killed compaction leaves no partial compaction item and preserves prior history',
        ),
        check(
          resumedFollow !== undefined &&
            outputFor(resumedFollow, CALL2) !== undefined &&
            toolResults(boot3Events, sid, 'read').some((row) => row.ok),
          'resumed process after SIGKILL completes a read tool roundtrip',
        ),
      )

      // Boot 3 continued: truncated stream on a later compaction attempt.
      const truncStart = provider.requests.length
      const truncEventsStart = sdk.events.length
      let truncFailed = false
      try {
        await promptWait(sdk, sid, TRUNCATED)
      } catch {
        truncFailed = true
      }
      const truncTurnFailed = failedTurns(sdk.events.slice(truncEventsStart), sid) >= 1
      await promptWait(sdk, sid, AFTER_TRUNCATED)
      const afterTrunc = provider.requests
        .slice(truncStart)
        .find((request) => promptHas(request, AFTER_TRUNCATED))
      const afterTruncFollow = provider.requests
        .slice(truncStart)
        .find((request) => outputFor(request, CALL3) !== undefined)
      checks.push(
        check(
          (truncFailed || truncTurnFailed) &&
            provider.requests.slice(truncStart).some((request) => promptHas(request, TRUNCATED)),
          'truncated compaction stream fails the turn',
        ),
        check(
          afterTrunc !== undefined &&
            compactItems(afterTrunc).length === 0 &&
            !orderedIds(afterTrunc).includes('cmp_truncated') &&
            messageItems(afterTrunc).some((item) => itemText(item).includes(OLD)),
          'truncated stream leaves prior history intact on the next request',
        ),
        check(
          afterTruncFollow !== undefined &&
            outputFor(afterTruncFollow, CALL3) !== undefined &&
            toolResults(
              sdk.events.filter((event) => event.sessionId === sid),
              sid,
              'read',
            ).some((row) => row.ok && row.callId.includes(CALL3)),
          'turn after truncated stream completes a read tool roundtrip',
        ),
      )
      await sdk.shutdown().catch(() => undefined)
      sdks.pop()
      return checks
    } finally {
      // oxlint-disable-next-line no-await-in-loop -- Stop SDK processes in startup order.
      for (const sdk of sdks) await sdk.kill().catch(() => undefined)
      await closeQuietly(provider)
    }
  },
}

// ---------------------------------------------------------------------------
// Simulated forwarding layer: strips fields and rejects the explicit endpoint.
// ---------------------------------------------------------------------------

export const proxyScenario: CompactScenario = {
  id: 'n1-proxy-stripping',
  description:
    'A simulated gateway strips context_management and rejects /responses/compact; the host never fabricates native state.',
  async run(ctx) {
    const { ws, dshHome, env } = layout(ctx)
    const OLD = 'PROXY-OLD-HISTORY'
    const A = 'PROXY-A'
    const B = 'PROXY-B'
    const C = 'PROXY-C'
    const handler: ProviderHandler = (request) => {
      if (request.endpoint === 'compact')
        return {
          kind: 'window',
          responseId: 'cmp_resp_proxy',
          output: [compactionItem('cmp_proxy', opacity('cmp_proxy'))],
        }
      if (promptHas(request, A))
        return items([assistantMessage('msg_proxy_a', `proxy reply A ${OLD}`)])
      if (promptHas(request, B)) return items([assistantMessage('msg_proxy_b', 'proxy reply B')])
      if (promptHas(request, C)) return items([assistantMessage('msg_proxy_c', 'proxy reply C')])
      return items([assistantMessage('msg_proxy_unexpected', 'unexpected request')])
    }

    const provider = await startProvider(ctx, { model: MODEL, handler })
    const proxy = await startStrippingProxy({
      upstreamOrigin: provider.origin,
      stripRequestFields: ['context_management', 'compact_threshold'],
      rejectCompactStatus: 404,
    })
    const checks: Check[] = []
    let sdk: SdkClient | undefined
    try {
      const patch = writeNativePatch(ctx.logDir, 'proxy-patch-auto-explicit', {
        baseURL: proxy.baseURL,
        auto: true,
        explicit: true,
      })
      const sid = 'session-n1-proxy'
      sdk = await boot(ctx, { boot: 1, patchPath: patch, env, ws, dshHome })
      await promptWait(sdk, sid, A)
      const requestA = provider.requests[0]
      const exchangeA = proxy.exchanges[0]
      checks.push(
        check(
          exchangeA !== undefined &&
            Array.isArray(exchangeA.clientBody['context_management']) &&
            exchangeA.forwardedBody['context_management'] === undefined &&
            exchangeA.forwardedBody['compact_threshold'] === undefined,
          'simulated proxy strips context_management and compact_threshold before forwarding',
        ),
        check(
          requestA !== undefined &&
            requestA.endpoint === 'responses' &&
            requestA.body['context_management'] === undefined &&
            promptHas(requestA, A),
          'provider receives the stripped auto request',
        ),
        check(
          compactionEnds(
            sdk.events.filter((event) => event.sessionId === sid),
            sid,
          ).every((end) => end.error !== undefined) &&
            !sdk.events.some(
              (event) =>
                event.sessionId === sid &&
                event.type === 'compaction/end' &&
                event.data['error'] === undefined,
            ),
          'stripped auto request never reports successful native compaction',
        ),
      )

      await promptWait(sdk, sid, B)
      const requestB = provider.requests[1]
      checks.push(
        check(
          requestB !== undefined &&
            compactItems(requestB).length === 0 &&
            requestB.body['context_management'] === undefined &&
            messageItems(requestB).some((item) => itemText(item).includes(OLD)) &&
            promptHas(requestB, B),
          'after stripped auto request the next request carries full plaintext history and no native items',
        ),
      )

      let compactFailed = false
      try {
        await sdk.query(sid, '/compact')
        await sdk.wait(sid)
      } catch {
        compactFailed = true
      }
      const compactAttemptExchanges = proxy.exchanges.filter(
        (exchange) => exchange.endpoint === 'compact',
      )
      await promptWait(sdk, sid, C)
      const requestC = provider.requests.find(
        (request) => request.endpoint === 'responses' && promptHas(request, C),
      )
      checks.push(
        check(
          compactAttemptExchanges.length === 1 &&
            compactAttemptExchanges[0]?.responseStatus === 404 &&
            compactAttemptExchanges[0]?.rejected === 'compact endpoint unsupported' &&
            provider.requestsOf('compact').length === 0,
          'proxy rejection of compact reaches the client and nothing is forwarded upstream',
        ),
        check(
          compactFailed ||
            !sdk.events.some(
              (event) =>
                event.sessionId === sid &&
                event.type === 'compaction/end' &&
                event.data['error'] === undefined,
            ),
          'rejected explicit compaction does not report success',
        ),
        check(
          requestC !== undefined &&
            compactItems(requestC).length === 0 &&
            messageItems(requestC).some((item) => itemText(item).includes(OLD)) &&
            promptHas(requestC, C),
          'request after rejected /compact preserves prior plaintext history with no fabricated window',
        ),
      )
      return checks
    } finally {
      await sdk?.kill().catch(() => undefined)
      await proxy.close()
      await closeQuietly(provider)
    }
  },
}

const CODEX_ACCOUNT_A = { token: 'fixture-bearer', accountId: 'fixture-account' } as const
const CODEX_ACCOUNT_B = { token: 'fixture-bearer-b', accountId: 'fixture-account-b' } as const

function codexAuthSnapshot(identity: {
  readonly token: string
  readonly accountId: string
}): string {
  return JSON.stringify({ accessToken: identity.token, accountId: identity.accountId })
}

function headerOf(request: CapturedRequest, name: string): string | undefined {
  const value = request.headers[name.toLowerCase()]
  return Array.isArray(value) ? value[0] : value
}

function lastInputType(request: CapturedRequest): string | undefined {
  return inputItems(request.body).at(-1)?.type
}

function codexHeadersMatch(
  request: CapturedRequest,
  identity: { readonly token: string; readonly accountId: string },
): boolean {
  return (
    request.endpoint === 'codex' &&
    request.path === '/backend-api/codex/responses' &&
    headerOf(request, 'authorization') === `Bearer ${identity.token}` &&
    headerOf(request, 'chatgpt-account-id') === identity.accountId &&
    headerOf(request, 'openai-beta') === 'responses=experimental'
  )
}

// ---------------------------------------------------------------------------
// N2: Codex protocol compaction_trigger, same-account replay, second
// compaction, creation-disabled refusal and response.done terminal.
// ---------------------------------------------------------------------------

export const n2CodexScenario: CompactScenario = {
  id: 'n2-codex-compaction-resume',
  description:
    'Codex compaction_trigger on /responses, response.done terminal, same-account restart replay, second compaction and creation-disabled refusal.',
  async run(ctx) {
    const { ws, dshHome, env } = layout(ctx, {
      CODEX_FIXTURE_AUTH: codexAuthSnapshot(CODEX_ACCOUNT_A),
    })
    const probeFile = path.join(ws, 'probe-codex.txt')
    fs.writeFileSync(probeFile, 'codex-content\n')
    const CMP1 = opacity('cmp_codex_1')
    const CMP2 = opacity('cmp_codex_2')
    const CALL_W1 = 'call_codex_w1'
    const CALL_R1 = 'call_codex_r1'
    const CALL_R2 = 'call_codex_r2'
    const CALL_R3 = 'call_codex_r3'
    const SEED = 'CODEX-SEED-ONE write the probe'
    const AFTER1 = 'CODEX-AFTER-ONE read the probe'
    const SECOND = 'CODEX-SECOND-SEED'
    const AFTER2 = 'CODEX-AFTER-TWO read the probe'
    const RESUME = 'CODEX-RESUME read the probe'
    const REFUSED = 'CODEX-AFTER-REFUSED'
    let triggerCount = 0

    const handler: ProviderHandler = (request) => {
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
        triggerCount += 1
        if (triggerCount === 1) {
          return {
            kind: 'items',
            responseId: 'resp_codex_compact_1',
            terminalEvent: 'response.done',
            items: [
              compactionItem('cmp_codex_1', CMP1),
              assistantMessage('msg_codex_after_1', 'CODEX-WINDOW-ONE'),
            ],
          }
        }
        return {
          kind: 'items',
          responseId: 'resp_codex_compact_2',
          terminalEvent: 'response.done',
          items: [
            compactionItem('cmp_codex_2', CMP2),
            assistantMessage('msg_codex_after_2', 'CODEX-WINDOW-TWO'),
          ],
        }
      }
      if (promptHas(request, SEED)) {
        if (outputFor(request, CALL_W1) !== undefined)
          return items([assistantMessage('msg_codex_seed_done', 'codex seed tool done')])
        return items([
          assistantMessage('msg_codex_seed', 'CODEX-OLD-HISTORY seed marker'),
          functionCallItem('fc_codex_w1', CALL_W1, 'write', {
            file_path: probeFile,
            content: 'codex-content\n',
          }),
        ])
      }
      if (promptHas(request, AFTER1)) {
        if (outputFor(request, CALL_R1) !== undefined)
          return items([assistantMessage('msg_codex_after1_done', 'codex after1 done')])
        return items([functionCallItem('fc_codex_r1', CALL_R1, 'read', { file_path: probeFile })])
      }
      if (promptHas(request, SECOND))
        return items([assistantMessage('msg_codex_second_seed', 'CODEX-SECOND-OLD marker')])
      if (promptHas(request, AFTER2)) {
        if (outputFor(request, CALL_R2) !== undefined)
          return items([assistantMessage('msg_codex_after2_done', 'codex after2 done')])
        return items([functionCallItem('fc_codex_r2', CALL_R2, 'read', { file_path: probeFile })])
      }
      if (promptHas(request, RESUME)) {
        if (outputFor(request, CALL_R3) !== undefined)
          return items([assistantMessage('msg_codex_resume_done', 'codex resume done')])
        return items([functionCallItem('fc_codex_r3', CALL_R3, 'read', { file_path: probeFile })])
      }
      if (promptHas(request, REFUSED))
        return items([assistantMessage('msg_codex_refused', 'codex refused compact reply')])
      if (outputFor(request, CALL_W1) !== undefined)
        return items([assistantMessage('msg_codex_seed_done', 'codex seed tool done')])
      return items([assistantMessage('msg_unexpected_codex', 'unexpected codex request')])
    }

    const provider = await startProvider(ctx, {
      model: MODEL,
      codex: { enforceAuth: true, accounts: [CODEX_ACCOUNT_A] },
      handler,
    })
    const codexBaseURL = `${provider.origin}/backend-api/codex`
    const checks: Check[] = []
    let sdk1: SdkClient | undefined
    let sdk2: SdkClient | undefined
    try {
      const patch1 = writeNativePatch(ctx.logDir, 'n2-patch-create', {
        baseURL: codexBaseURL,
        auto: false,
        explicit: true,
        protocol: 'codex',
      })
      const sid = 'session-n2-codex'
      sdk1 = await boot(ctx, {
        boot: 1,
        patchPath: patch1,
        env,
        ws,
        dshHome,
        provider: 'native-codex',
      })
      await promptWait(sdk1, sid, SEED)
      const seedRequest = provider.requests[0]
      const seedFollow = provider.requests[1]
      const firstCompactStart = provider.requests.length
      const firstCompactEvents = sdk1.events.length
      let firstCompactFailed = false
      let firstCompactResult: JsonRecord | undefined
      try {
        firstCompactResult = await sdk1.query(sid, '/compact')
        await sdk1.wait(sid)
      } catch {
        firstCompactFailed = true
      }
      const firstCompactRequest = provider.requests
        .slice(firstCompactStart)
        .find((request) => lastInputType(request) === 'compaction_trigger')
      const firstEnds = compactionEnds(
        sdk1.events.slice(firstCompactEvents).filter((event) => event.sessionId === sid),
        sid,
      )
      const after1Start = provider.requests.length
      await promptWait(sdk1, sid, AFTER1)
      const after1Request = provider.requests[after1Start]
      const after1Follow = provider.requests[after1Start + 1]

      checks.push(
        check(
          seedRequest !== undefined &&
            codexHeadersMatch(seedRequest, CODEX_ACCOUNT_A) &&
            seedRequest.body['store'] === false &&
            seedRequest.body['stream'] === true &&
            typeof seedRequest.body['instructions'] === 'string' &&
            seedRequest.body['instructions'].length > 0 &&
            seedRequest.body['context_management'] === undefined &&
            promptHas(seedRequest, SEED) &&
            duplicateIds(seedRequest).length === 0,
          'Codex normal request uses /backend-api/codex/responses with synthetic auth headers, instructions, explicit input and no Responses context_management',
        ),
        check(
          seedFollow !== undefined && outputFor(seedFollow, CALL_W1) !== undefined,
          'Codex seed turn completes a write tool roundtrip before compaction',
        ),
        check(
          !firstCompactFailed &&
            firstCompactResult !== undefined &&
            firstCompactResult['kind'] === 'command' &&
            object(firstCompactResult['execution']) &&
            object(firstCompactResult['execution']['result']) &&
            firstCompactResult['execution']['result']['kind'] === 'success' &&
            typeof firstCompactResult['execution']['result']['sourceEventSeq'] === 'number',
          '/compact commits a successful Codex native window command',
        ),
        check(
          firstCompactRequest !== undefined &&
            codexHeadersMatch(firstCompactRequest, CODEX_ACCOUNT_A) &&
            lastInputType(firstCompactRequest) === 'compaction_trigger' &&
            firstCompactRequest.body['store'] === false &&
            firstCompactRequest.body['stream'] === true &&
            firstCompactRequest.body['context_management'] === undefined &&
            typeof firstCompactRequest.body['instructions'] === 'string' &&
            messageItems(firstCompactRequest).some((item) =>
              itemText(item).includes('CODEX-OLD-HISTORY'),
            ),
          'manual Codex compaction sends compaction_trigger as the final input item on the generation endpoint',
        ),
        check(
          firstEnds.length === 1 && firstEnds.every((end) => end.error === undefined),
          'Codex compaction appends exactly one successful compaction/end',
        ),
        check(
          after1Request !== undefined &&
            codexHeadersMatch(after1Request, CODEX_ACCOUNT_A) &&
            after1Request.body['context_management'] === undefined &&
            compactItems(after1Request).length === 1 &&
            compactItems(after1Request)[0]?.encrypted_content === CMP1 &&
            duplicateIds(after1Request).length === 0 &&
            hasOrderedSubsequence(orderedIds(after1Request), [
              'cmp_codex_1',
              'msg_codex_after_1',
            ]) &&
            promptHas(after1Request, AFTER1),
          'same-account Codex replay carries the exact opaque window once in order',
        ),
        checkAbsent(
          after1Request?.body ?? {},
          'CODEX-OLD-HISTORY',
          'Codex replay drops the superseded plaintext prefix',
        ),
        check(
          after1Request !== undefined &&
            ['msg_codex_seed', 'fc_codex_w1', 'msg_codex_seed_done'].every(
              (id) => !itemHasId(after1Request, id),
            ),
          'Codex replay omits superseded seed item ids',
        ),
        check(
          after1Follow !== undefined &&
            outputFor(after1Follow, CALL_R1) !== undefined &&
            hasOrderedSubsequence(orderedIds(after1Follow), [
              'cmp_codex_1',
              'msg_codex_after_1',
              'fc_codex_r1',
            ]) &&
            toolResults(sdk1.events, sid, 'read').some((row) => row.ok),
          'Codex replay completes a read tool roundtrip after compaction',
        ),
      )

      await promptWait(sdk1, sid, SECOND)
      const secondCompactStart = provider.requests.length
      const secondCompactEvents = sdk1.events.length
      let secondCompactFailed = false
      try {
        await sdk1.query(sid, '/compact')
        await sdk1.wait(sid)
      } catch {
        secondCompactFailed = true
      }
      const secondCompactRequest = provider.requests
        .slice(secondCompactStart)
        .find((request) => lastInputType(request) === 'compaction_trigger')
      const secondEnds = compactionEnds(
        sdk1.events.slice(secondCompactEvents).filter((event) => event.sessionId === sid),
        sid,
      )
      const after2Start = provider.requests.length
      await promptWait(sdk1, sid, AFTER2)
      const after2Request = provider.requests[after2Start]
      const after2Follow = provider.requests[after2Start + 1]
      checks.push(
        check(
          !secondCompactFailed &&
            secondCompactRequest !== undefined &&
            lastInputType(secondCompactRequest) === 'compaction_trigger' &&
            compactItems(secondCompactRequest).some((item) => item.encrypted_content === CMP1) &&
            secondEnds.length === 1 &&
            secondEnds.every((end) => end.error === undefined),
          'second Codex compaction sends the previous native window and commits one successful end',
        ),
        check(
          after2Request !== undefined &&
            compactItems(after2Request).length === 1 &&
            compactItems(after2Request)[0]?.encrypted_content === CMP2 &&
            duplicateIds(after2Request).length === 0 &&
            hasOrderedSubsequence(orderedIds(after2Request), [
              'cmp_codex_2',
              'msg_codex_after_2',
            ]) &&
            promptHas(after2Request, AFTER2),
          'second Codex window replays the new opaque compaction item once',
        ),
        check(
          after2Request !== undefined &&
            !orderedIds(after2Request).includes('cmp_codex_1') &&
            !orderedIds(after2Request).includes('msg_codex_after_1') &&
            !orderedIds(after2Request).includes('msg_codex_second_seed'),
          'second Codex window replaces the earlier native window and superseded text',
        ),
        checkAbsent(
          after2Request?.body ?? {},
          'CODEX-OLD-HISTORY',
          'second Codex window has no original plaintext prefix',
        ),
        checkAbsent(
          after2Request?.body ?? {},
          'CODEX-SECOND-OLD',
          'second Codex window drops the intermediate seed text',
        ),
        check(
          after2Follow !== undefined &&
            outputFor(after2Follow, CALL_R2) !== undefined &&
            toolResults(sdk1.events, sid, 'read').some((row) => row.ok),
          'second Codex window completes a read tool roundtrip',
        ),
      )

      await sdk1.shutdown()
      sdk1 = undefined

      const patch2 = writeNativePatch(ctx.logDir, 'n2-patch-replay-only', {
        baseURL: codexBaseURL,
        auto: false,
        protocol: 'codex',
      })
      const boot2Start = provider.requests.length
      sdk2 = await boot(ctx, {
        boot: 2,
        patchPath: patch2,
        env,
        ws,
        dshHome,
        provider: 'native-codex',
      })
      await sdk2.resume(sid)
      await promptWait(sdk2, sid, RESUME)
      const resumed = provider.requests[boot2Start]
      const resumedFollow = provider.requests[boot2Start + 1]
      checks.push(
        check(
          resumed !== undefined &&
            codexHeadersMatch(resumed, CODEX_ACCOUNT_A) &&
            resumed.body['context_management'] === undefined &&
            compactItems(resumed).length === 1 &&
            compactItems(resumed)[0]?.encrypted_content === CMP2 &&
            duplicateIds(resumed).length === 0 &&
            hasOrderedSubsequence(orderedIds(resumed), [
              'cmp_codex_2',
              'msg_codex_after_2',
              'fc_codex_r2',
              'msg_codex_after2_done',
            ]) &&
            promptHas(resumed, RESUME),
          'same-account process restart replays the exact Codex window and later items',
        ),
        checkAbsent(
          resumed?.body ?? {},
          'CODEX-OLD-HISTORY',
          'Codex resume keeps old prefix absent',
        ),
        checkAbsent(
          resumed?.body ?? {},
          'CODEX-SECOND-OLD',
          'Codex resume keeps intermediate seed absent',
        ),
        check(
          resumedFollow !== undefined &&
            outputFor(resumedFollow, CALL_R3) !== undefined &&
            hasOrderedSubsequence(orderedIds(resumedFollow), [
              'cmp_codex_2',
              'msg_codex_after_2',
              'fc_codex_r3',
            ]) &&
            toolResults(sdk2.events, sid, 'read').some((row) => row.ok),
          'resumed Codex process completes a read tool roundtrip',
        ),
      )

      const attemptStart = provider.requests.length
      const attemptEvents = sdk2.events.length
      let refusedSuccess = false
      let refusedError = false
      try {
        const result = await sdk2.query(sid, '/compact')
        await sdk2.wait(sid)
        if (
          object(result['execution']) &&
          object(result['execution']['result']) &&
          result['execution']['result']['kind'] === 'success'
        )
          refusedSuccess = true
      } catch {
        refusedError = true
      }
      const refusedEnds = compactionEnds(
        sdk2.events.slice(attemptEvents).filter((event) => event.sessionId === sid),
        sid,
      )
      await promptWait(sdk2, sid, REFUSED)
      const refusedRequest = provider.requests.find(
        (request) => request.endpoint === 'codex' && promptHas(request, REFUSED),
      )
      checks.push(
        check(
          !refusedSuccess &&
            (refusedError || refusedEnds.every((end) => end.error !== undefined)) &&
            provider.requests
              .slice(attemptStart)
              .every((request) => lastInputType(request) !== 'compaction_trigger') &&
            triggerCount === 2,
          'creation-disabled Codex /compact neither sends compaction_trigger nor reports success',
        ),
        check(
          refusedRequest !== undefined &&
            compactItems(refusedRequest).length === 1 &&
            compactItems(refusedRequest)[0]?.encrypted_content === CMP2 &&
            promptHas(refusedRequest, REFUSED) &&
            hasOrderedSubsequence(orderedIds(refusedRequest), ['cmp_codex_2', 'msg_codex_after_2']),
          'refused Codex compaction preserves the previous native window unchanged',
        ),
      )
      return checks
    } finally {
      await sdk1?.kill().catch(() => undefined)
      await sdk2?.kill().catch(() => undefined)
      await closeQuietly(provider)
    }
  },
}

// ---------------------------------------------------------------------------
// N2 failures: rejection, truncated stream, missing/invalid login and account
// change. Changed account reconstructs from Session surface without ciphertext.
// ---------------------------------------------------------------------------

export const n2CodexFailureScenario: CompactScenario = {
  id: 'n2-codex-failure-account',
  description:
    'Codex compaction rejection, truncated stream, missing/invalid login and changed account handling.',
  async run(ctx) {
    const base = layout(ctx)
    const { ws, dshHome } = base
    const probeFile = path.join(ws, 'probe-codex-fail.txt')
    fs.writeFileSync(probeFile, 'codex-fail-content\n')
    const envA = { ...base.env, CODEX_FIXTURE_AUTH: codexAuthSnapshot(CODEX_ACCOUNT_A) }
    const envB = { ...base.env, CODEX_FIXTURE_AUTH: codexAuthSnapshot(CODEX_ACCOUNT_B) }
    const CMP_GOOD = opacity('cmp_codex_good')
    const CMP_PARTIAL = opacity('cmp_codex_partial')
    const CALL_FW = 'call_codex_fw'
    const CALL_G1 = 'call_codex_g1'
    const CALL_G2 = 'call_codex_g2'
    const CALL_ACC = 'call_codex_acc'
    const SEED_FAIL = 'CODEX-FAIL-SEED write the probe'
    const AFTER_REJECT = 'CODEX-AFTER-REJECT'
    const SEED_OK = 'CODEX-OK-SEED'
    const AFTER_GOOD = 'CODEX-AFTER-GOOD read the probe'
    const AFTER_ABORT = 'CODEX-AFTER-ABORT read the probe'
    const AFTER_ACCOUNT = 'CODEX-AFTER-ACCOUNT read the probe'
    const AUTH_FAIL_PROMPT = 'CODEX-AUTH-FAIL-PROMPT'
    let triggerMode: 'reject' | 'abort' | 'ok' = 'reject'

    const handler: ProviderHandler = (request) => {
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
        if (triggerMode === 'reject') {
          return {
            kind: 'error',
            status: 400,
            body: {
              error: {
                message: 'synthetic codex compaction rejection',
                type: 'invalid_request_error',
                code: 'synthetic_rejected',
              },
            },
          }
        }
        if (triggerMode === 'abort') {
          return {
            kind: 'abort',
            events: [
              {
                event: 'response.created',
                data: {
                  type: 'response.created',
                  response: {
                    id: 'resp_codex_abort',
                    object: 'response',
                    created_at: 1_700_000_000,
                    status: 'in_progress',
                    model: MODEL,
                    output: [],
                  },
                },
              },
              {
                event: 'response.output_item.done',
                data: {
                  type: 'response.output_item.done',
                  output_index: 0,
                  item: compactionItem('cmp_codex_partial', CMP_PARTIAL),
                },
              },
            ],
          }
        }
        return {
          kind: 'items',
          responseId: 'resp_codex_good',
          terminalEvent: 'response.done',
          items: [
            compactionItem('cmp_codex_good', CMP_GOOD),
            assistantMessage('msg_codex_good_after', 'CODEX-GOOD-WINDOW'),
          ],
        }
      }
      if (promptHas(request, SEED_FAIL)) {
        if (outputFor(request, CALL_FW) !== undefined)
          return items([assistantMessage('msg_codex_fail_seed_done', 'codex fail seed done')])
        return items([
          assistantMessage('msg_codex_fail_seed', 'CODEX-OLD-HISTORY-FAIL seed marker'),
          functionCallItem('fc_codex_fw', CALL_FW, 'write', {
            file_path: probeFile,
            content: 'codex-fail-content\n',
          }),
        ])
      }
      if (promptHas(request, AFTER_REJECT))
        return items([assistantMessage('msg_codex_after_reject', 'after reject reply')])
      if (promptHas(request, SEED_OK))
        return items([assistantMessage('msg_codex_ok_seed', 'CODEX-BEFORE-GOOD-COMPACT')])
      if (promptHas(request, AFTER_GOOD)) {
        if (outputFor(request, CALL_G1) !== undefined)
          return items([assistantMessage('msg_codex_after_good_done', 'after good done')])
        return items([functionCallItem('fc_codex_g1', CALL_G1, 'read', { file_path: probeFile })])
      }
      if (promptHas(request, AFTER_ABORT)) {
        if (outputFor(request, CALL_G2) !== undefined)
          return items([assistantMessage('msg_codex_after_abort_done', 'after abort done')])
        return items([functionCallItem('fc_codex_g2', CALL_G2, 'read', { file_path: probeFile })])
      }
      if (promptHas(request, AFTER_ACCOUNT)) {
        if (outputFor(request, CALL_ACC) !== undefined)
          return items([assistantMessage('msg_codex_after_account_done', 'after account done')])
        return items([functionCallItem('fc_codex_acc', CALL_ACC, 'read', { file_path: probeFile })])
      }
      if (promptHas(request, AUTH_FAIL_PROMPT))
        return items([
          assistantMessage('msg_codex_auth_unexpected', 'auth failure should stop earlier'),
        ])
      if (outputFor(request, CALL_FW) !== undefined)
        return items([assistantMessage('msg_codex_fail_seed_done', 'codex fail seed done')])
      return items([
        assistantMessage('msg_unexpected_codex_fail', 'unexpected codex failure request'),
      ])
    }

    const provider = await startProvider(ctx, {
      model: MODEL,
      codex: { enforceAuth: true, accounts: [CODEX_ACCOUNT_A, CODEX_ACCOUNT_B] },
      handler,
    })
    const codexBaseURL = `${provider.origin}/backend-api/codex`
    const checks: Check[] = []
    const sdks: SdkClient[] = []
    try {
      const patchCreate = writeNativePatch(ctx.logDir, 'n2-fail-patch-create', {
        baseURL: codexBaseURL,
        auto: false,
        explicit: true,
        protocol: 'codex',
      })
      const patchReplay = writeNativePatch(ctx.logDir, 'n2-fail-patch-replay', {
        baseURL: codexBaseURL,
        auto: false,
        protocol: 'codex',
      })
      const sid = 'session-n2-codex-failure'
      let sdk = await boot(ctx, {
        boot: 1,
        patchPath: patchCreate,
        env: envA,
        ws,
        dshHome,
        provider: 'native-codex',
      })
      sdks.push(sdk)
      await promptWait(sdk, sid, SEED_FAIL)

      triggerMode = 'reject'
      const rejectStart = provider.requests.length
      const rejectEvents = sdk.events.length
      let rejectSuccess = false
      let rejectError = false
      try {
        const result = await sdk.query(sid, '/compact')
        await sdk.wait(sid)
        if (
          object(result['execution']) &&
          object(result['execution']['result']) &&
          result['execution']['result']['kind'] === 'success'
        )
          rejectSuccess = true
      } catch {
        rejectError = true
      }
      const rejectRequest = provider.requests
        .slice(rejectStart)
        .find((request) => lastInputType(request) === 'compaction_trigger')
      const rejectEnds = compactionEnds(
        sdk.events.slice(rejectEvents).filter((event) => event.sessionId === sid),
        sid,
      )
      await promptWait(sdk, sid, AFTER_REJECT)
      const afterReject = provider.requests.find(
        (request) => request.endpoint === 'codex' && promptHas(request, AFTER_REJECT),
      )
      checks.push(
        check(
          rejectRequest !== undefined &&
            (rejectError || !rejectSuccess) &&
            rejectEnds.every((end) => end.error !== undefined),
          'rejected Codex compaction fails visibly and never reports a successful compaction/end',
        ),
        check(
          afterReject !== undefined &&
            compactItems(afterReject).length === 0 &&
            messageItems(afterReject).some((item) =>
              itemText(item).includes('CODEX-OLD-HISTORY-FAIL'),
            ),
          'rejected Codex compaction preserves prior plaintext history',
        ),
      )

      await promptWait(sdk, sid, SEED_OK)
      triggerMode = 'ok'
      const goodStart = provider.requests.length
      const goodEvents = sdk.events.length
      await sdk.query(sid, '/compact')
      await sdk.wait(sid)
      const goodRequest = provider.requests
        .slice(goodStart)
        .find((request) => lastInputType(request) === 'compaction_trigger')
      const goodEnds = compactionEnds(
        sdk.events.slice(goodEvents).filter((event) => event.sessionId === sid),
        sid,
      )
      const afterGoodStart = provider.requests.length
      await promptWait(sdk, sid, AFTER_GOOD)
      const afterGood = provider.requests[afterGoodStart]
      const afterGoodFollow = provider.requests[afterGoodStart + 1]
      checks.push(
        check(
          goodRequest !== undefined &&
            codexHeadersMatch(goodRequest, CODEX_ACCOUNT_A) &&
            goodEnds.length === 1 &&
            goodEnds.every((end) => end.error === undefined),
          'Codex compaction succeeds with one successful compaction/end under the original account',
        ),
        check(
          afterGood !== undefined &&
            compactItems(afterGood).length === 1 &&
            compactItems(afterGood)[0]?.encrypted_content === CMP_GOOD &&
            promptHas(afterGood, AFTER_GOOD) &&
            duplicateIds(afterGood).length === 0,
          'successful Codex window replays under the same account',
        ),
        checkAbsent(
          afterGood?.body ?? {},
          'CODEX-OLD-HISTORY-FAIL',
          'successful Codex compaction drops the prior plaintext prefix',
        ),
        check(
          afterGoodFollow !== undefined &&
            outputFor(afterGoodFollow, CALL_G1) !== undefined &&
            toolResults(sdk.events, sid, 'read').some((row) => row.ok),
          'Codex tool roundtrip after successful compaction',
        ),
      )

      triggerMode = 'abort'
      const abortStart = provider.requests.length
      const abortEvents = sdk.events.length
      let abortSuccess = false
      let abortError = false
      try {
        const result = await sdk.query(sid, '/compact')
        await sdk.wait(sid)
        if (
          object(result['execution']) &&
          object(result['execution']['result']) &&
          result['execution']['result']['kind'] === 'success'
        )
          abortSuccess = true
      } catch {
        abortError = true
      }
      const abortRequest = provider.requests
        .slice(abortStart)
        .find((request) => lastInputType(request) === 'compaction_trigger')
      const abortEnds = compactionEnds(
        sdk.events.slice(abortEvents).filter((event) => event.sessionId === sid),
        sid,
      )
      const afterAbortStart = provider.requests.length
      await promptWait(sdk, sid, AFTER_ABORT)
      const afterAbort = provider.requests[afterAbortStart]
      const afterAbortFollow = provider.requests[afterAbortStart + 1]
      checks.push(
        check(
          abortRequest !== undefined &&
            (abortError || !abortSuccess) &&
            abortEnds.every((end) => end.error !== undefined),
          'truncated Codex compaction stream fails and never reports successful compaction/end',
        ),
        check(
          afterAbort !== undefined &&
            compactItems(afterAbort).length === 1 &&
            compactItems(afterAbort)[0]?.encrypted_content === CMP_GOOD &&
            !orderedIds(afterAbort).includes('cmp_codex_partial') &&
            !messageItems(afterAbort).some((item) => itemText(item).includes(CMP_PARTIAL)) &&
            promptHas(afterAbort, AFTER_ABORT),
          'truncated stream leaves the previous Codex window intact with no partial checkpoint',
        ),
        checkAbsent(
          afterAbort?.body ?? {},
          'CODEX-OLD-HISTORY-FAIL',
          'truncated Codex compaction keeps old prefix absent',
        ),
        check(
          afterAbortFollow !== undefined &&
            outputFor(afterAbortFollow, CALL_G2) !== undefined &&
            toolResults(sdk.events, sid, 'read').some((row) => row.ok),
          'Codex tool roundtrip after truncated stream succeeds with old window',
        ),
      )
      await sdk.shutdown()
      sdks.pop()

      const accountStart = provider.requests.length
      sdk = await boot(ctx, {
        boot: 2,
        patchPath: patchReplay,
        env: envB,
        ws,
        dshHome,
        provider: 'native-codex',
      })
      sdks.push(sdk)
      await sdk.resume(sid)
      await promptWait(sdk, sid, AFTER_ACCOUNT)
      const accountRequest = provider.requests[accountStart]
      const accountFollow = provider.requests[accountStart + 1]
      const accountEvents = sdk.events.filter((event) => event.sessionId === sid)
      checks.push(
        check(
          accountRequest !== undefined &&
            codexHeadersMatch(accountRequest, CODEX_ACCOUNT_B) &&
            accountRequest.body['context_management'] === undefined,
          'changed Codex account sends the new synthetic identity headers',
        ),
        check(
          accountRequest !== undefined &&
            compactItems(accountRequest).length === 0 &&
            !JSON.stringify(accountRequest.body).includes(CMP_GOOD) &&
            !orderedIds(accountRequest).includes('cmp_codex_good'),
          'changed Codex account never sends the previous account ciphertext or native window',
        ),
        check(
          accountRequest !== undefined &&
            messageItems(accountRequest).some((item) =>
              itemText(item).includes('CODEX-OLD-HISTORY-FAIL'),
            ) &&
            messageItems(accountRequest).some((item) =>
              itemText(item).includes('CODEX-BEFORE-GOOD-COMPACT'),
            ) &&
            promptHas(accountRequest, AFTER_ACCOUNT),
          'changed Codex account reconstructs plaintext history from the original Session surface',
        ),
        check(
          accountFollow !== undefined &&
            outputFor(accountFollow, CALL_ACC) !== undefined &&
            toolResults(accountEvents, sid, 'read').some((row) => row.ok),
          'changed Codex account completes a read tool roundtrip',
        ),
      )
      await sdk.shutdown()
      sdks.pop()

      const authFailures: { readonly label: string; readonly env: NodeJS.ProcessEnv }[] = []
      const missing = { ...base.env }
      delete missing['CODEX_FIXTURE_AUTH']
      authFailures.push({ label: 'missing login env', env: missing })
      authFailures.push({
        label: 'malformed login snapshot',
        env: { ...base.env, CODEX_FIXTURE_AUTH: 'not-json' },
      })
      let bootNumber = 2
      for (const failure of authFailures) {
        const before = provider.requests.length
        let failedVisible = false
        let authTurnFailed = false
        let local: SdkClient | undefined
        try {
          // oxlint-disable-next-line no-await-in-loop -- Each login failure boots sequentially before the next attempt.
          local = await boot(ctx, {
            boot: ++bootNumber,
            patchPath: patchReplay,
            env: failure.env,
            ws,
            dshHome,
            provider: 'native-codex',
          })
          // oxlint-disable-next-line no-await-in-loop -- Resume the same session before its next prompt.
          await local.resume(sid)
          const eventsStart = local.events.length
          // oxlint-disable-next-line no-await-in-loop -- Observe the failed turn before the next auth attempt.
          await promptWait(local, sid, AUTH_FAIL_PROMPT)
          authTurnFailed = local.events
            .slice(eventsStart)
            .some(
              (event) =>
                event.sessionId === sid &&
                event.type === 'turn/end' &&
                object(event.data['reason']) &&
                object(event.data['reason']['error']) &&
                event.data['reason']['error']['code'] === 'AUTH',
            )
        } catch {
          failedVisible = true
        } finally {
          // oxlint-disable-next-line no-await-in-loop -- Stop the failed client before the next auth attempt.
          await local?.kill().catch(() => undefined)
        }
        checks.push(
          check(
            (failedVisible || authTurnFailed) && provider.requests.length === before,
            `${failure.label}: login failure stops visibly before provider transport`,
          ),
        )
      }
      return checks
    } finally {
      // oxlint-disable-next-line no-await-in-loop -- Stop SDK processes in startup order.
      for (const sdk of sdks) await sdk.kill().catch(() => undefined)
      await closeQuietly(provider)
    }
  },
}

export const SCENARIOS: readonly CompactScenario[] = [
  n1aAutoScenario,
  n1bExplicitScenario,
  forkScenario,
  noCreationScenario,
  failureScenario,
  abortScenario,
  proxyScenario,
  n2CodexScenario,
  n2CodexFailureScenario,
]
