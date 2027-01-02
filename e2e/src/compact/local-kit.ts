import fs from 'node:fs'
import path from 'node:path'

import { object } from '../harness/arguments.ts'

import { functionOutputs, messageItems } from './assertions.ts'
import { launchSdk, webApiRows, writeCompactProfile } from './dsh.ts'
import { itemText } from './protocol.ts'
import { startResponsesProvider } from './provider.ts'

import type { Check } from './assertions.ts'
import type { SdkClient } from './dsh.ts'
import type { JsonRecord } from './protocol.ts'
import type {
  CapturedRequest,
  ProviderHandler,
  ProviderOptions,
  ResponsesProvider,
} from './provider.ts'

export const MODEL = 'local-fixture'
export const PROVIDER = 'local-script'
export const API_KEY_ENV = 'LOCAL_TEST_KEY'

export interface LocalContext {
  readonly root: string
  readonly logDir: string
  readonly dsh: string
}

export interface LocalScenario {
  readonly id: string
  readonly description: string
  run(ctx: LocalContext): Promise<Check[]>
}

export interface LocalModel {
  readonly id?: string
  readonly contextWindow: number
  readonly maxTokens?: number
  readonly input?: readonly ('text' | 'image')[]
}

export interface LocalLayout {
  readonly root: string
  readonly ws: string
  readonly dshHome: string
  readonly env: NodeJS.ProcessEnv
}

export interface LayoutOptions {
  readonly bundles?: readonly string[]
  readonly extraEnv?: Readonly<Record<string, string>>
}

export function localLayout(ctx: LocalContext, options: LayoutOptions = {}): LocalLayout {
  const ws = path.join(ctx.root, 'ws')
  const tmp = path.join(ctx.root, 'tmp')
  const dshHome = path.join(ctx.root, 'dsh-home')
  fs.mkdirSync(ws, { recursive: true })
  fs.mkdirSync(tmp, { recursive: true })
  fs.mkdirSync(dshHome, { recursive: true })
  writeCompactProfile({
    dshHome,
    name: 'compact',
    ...(options.bundles === undefined ? {} : { bundles: options.bundles }),
  })
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: ctx.root,
    DSH_HOME: dshHome,
    TMPDIR: tmp,
    LANG: 'C.UTF-8',
    DSH_TELEMETRY_DISABLED: '1',
    [API_KEY_ENV]: 'synthetic-local-key',
    ...options.extraEnv,
  }
  return { root: ctx.root, ws, dshHome, env }
}

export function startLocalProvider(
  ctx: LocalContext,
  handler: ProviderHandler,
  options: {
    readonly name?: string
    readonly model?: string
    readonly codex?: ProviderOptions['codex']
  } = {},
): Promise<ResponsesProvider> {
  return startResponsesProvider({
    model: options.model ?? MODEL,
    handler,
    ...(options.codex === undefined ? {} : { codex: options.codex }),
    logPath: path.join(ctx.logDir, `${options.name ?? 'provider-requests'}.ndjson`),
  })
}

function yamlPolicy(config: string): readonly string[] {
  return config.length === 0
    ? []
    : [
        '      config:',
        ...config
          .split('\n')
          .filter((line) => line.length > 0)
          .map((line) => `        ${line}`),
      ]
}

function providerYaml(baseURL: string, model: LocalModel): readonly string[] {
  const id = model.id ?? MODEL
  return [
    '- id: agent-default-model',
    '  config:',
    `    provider: ${PROVIDER}`,
    `    model: ${id}`,
    '- id: llm-pi-ai',
    '  config:',
    '    providers:',
    `      ${PROVIDER}:`,
    '        displayName: Local loopback',
    '        api: openai-responses',
    `        baseURL: ${JSON.stringify(baseURL)}`,
    `        apiKeyEnv: ${API_KEY_ENV}`,
    '        models:',
    `          - id: ${id}`,
    `            name: ${id}`,
    `            contextWindow: ${String(model.contextWindow)}`,
    `            maxTokens: ${String(model.maxTokens ?? 512)}`,
    `            input: [${(model.input ?? ['text']).join(', ')}]`,
  ]
}

export interface LocalPatchOptions {
  readonly web?: boolean
  readonly baseURL: string
  readonly model: LocalModel
  /** Raw YAML policy lines placed under the modify-memory row's `config:`. */
  readonly config?: string
  /** Omit the modify-memory row and keep stock compaction disabled (plugin unloaded). */
  readonly unloaded?: boolean
}

export interface LocalPluginSpec {
  readonly id: string
  readonly name: string
  /** Raw YAML config lines placed under the inserted plugin row's `config:`. */
  readonly config?: string
}

export interface NativePatchOptions {
  readonly web?: boolean
  readonly provider: string
  readonly baseURL: string
  readonly model: string
  readonly contextWindow: number
  readonly maxOutputTokens?: number
  readonly protocol?: 'codex'
  readonly allowExplicitCompaction?: boolean
  readonly compactThreshold?: number
  readonly policy: string
  readonly plugins?: readonly LocalPluginSpec[]
}

/**
 * Profile patch for the isolated local-compaction profile: mount the loopback
 * `llm-pi-ai` Responses route and either the ModifyMemory plugin or a stock
 * compaction-disabled control (unloaded plugin).
 */
export function writeLocalPatch(logDir: string, name: string, options: LocalPatchOptions): string {
  const lines: readonly string[] = [
    '# Isolated local-compaction profile; no personal configuration.',
    '- id: tool-result-pruner',
    '  disabled: true',
    ...(options.unloaded === true
      ? ['- id: compaction-basic', '  config:', '    auto: false']
      : [
          '- id: compaction-basic',
          '  disabled: true',
          '- id: command-compact',
          '  disabled: true',
        ]),
    ...providerYaml(options.baseURL, options.model),
    ...(options.unloaded === true
      ? []
      : [
          '- insert:',
          '    - id: modify-memory',
          '      name: dsh-modify-memory',
          ...yamlPolicy(options.config ?? ''),
        ]),
    ...(options.web ? ['- insert:', ...webApiRows] : []),
  ]
  const patchPath = path.join(logDir, `${name}.yml`)
  fs.writeFileSync(patchPath, `${lines.join('\n')}\n`)
  return patchPath
}

/**
 * Profile patch for a native ModifyMemory route (explicit Responses or Codex)
 * plus the shared ModifyMemory policy row. Used by pre-step pressure and strict
 * replay controls in isolated profiles.
 */
export function writeNativeLocalPatch(
  logDir: string,
  name: string,
  options: NativePatchOptions,
): string {
  const codex = options.protocol === 'codex'
  const lines: readonly string[] = [
    '# Isolated native-pressure profile; synthetic loopback only.',
    '- id: compaction-basic',
    '  disabled: true',
    '- id: command-compact',
    '  disabled: true',
    '- id: tool-result-pruner',
    '  disabled: true',
    '- id: agent-default-model',
    '  config:',
    `    provider: ${options.provider}`,
    `    model: ${options.model}`,
    '- insert:',
    '    - id: modify-memory-native',
    '      name: dsh-modify-memory/native',
    '      config:',
    `        provider: ${options.provider}`,
    `        baseURL: ${JSON.stringify(options.baseURL)}`,
    '        authorizationDomain: synthetic-account',
    ...(codex
      ? ['        protocol: codex', '        codexAuthEnv: CODEX_FIXTURE_AUTH']
      : ['        apiKeyEnv: NATIVE_TEST_KEY']),
    '        models:',
    `          - id: ${options.model}`,
    `            contextWindow: ${String(options.contextWindow)}`,
    ...(codex || options.maxOutputTokens === undefined
      ? []
      : [`            maxOutputTokens: ${String(options.maxOutputTokens)}`]),
    ...(options.compactThreshold === undefined
      ? []
      : [`        compactThreshold: ${String(options.compactThreshold)}`]),
    ...(options.allowExplicitCompaction === true ? ['        allowExplicitCompaction: true'] : []),
    '    - id: modify-memory',
    '      name: dsh-modify-memory',
    ...yamlPolicy(options.policy),
    ...(options.web ? webApiRows : []),
    ...(options.plugins ?? []).flatMap((plugin) =>
      [`    - id: ${plugin.id}`, `      name: ${plugin.name}`].concat(
        yamlPolicy(plugin.config ?? ''),
      ),
    ),
  ]
  const patchPath = path.join(logDir, `${name}.yml`)
  fs.writeFileSync(patchPath, `${lines.join('\n')}\n`)
  return patchPath
}

/** Write a disposable local plugin package into the isolated compact profile. */
export function writeLocalPlugin(layout: LocalLayout, name: string, source: string): void {
  const directory = path.join(layout.dshHome, 'profiles', 'compact', 'node_modules', name)
  fs.mkdirSync(directory, { recursive: true })
  fs.writeFileSync(
    path.join(directory, 'package.json'),
    `${JSON.stringify({ name, type: 'module', main: 'index.js' })}\n`,
  )
  fs.writeFileSync(path.join(directory, 'index.js'), source)
}

/**
 * Minimal user patch for the packaged bundle: only the loopback provider is
 * configured. The plugin row and its defaults come from the package's own
 * bundle patch, so the file carries no script expressions.
 */
export function writeBundlePatch(
  logDir: string,
  name: string,
  options: { readonly baseURL: string; readonly model: LocalModel },
): string {
  const patchPath = path.join(logDir, `${name}.yml`)
  fs.writeFileSync(patchPath, `${providerYaml(options.baseURL, options.model).join('\n')}\n`)
  return patchPath
}

export async function bootLocal(
  ctx: LocalContext,
  layout: LocalLayout,
  options: {
    readonly boot: number
    readonly patchPath: string
    readonly provider?: string
    readonly model?: string
  },
): Promise<SdkClient> {
  const sdk = launchSdk({
    dsh: ctx.dsh,
    profile: 'compact',
    patchPath: options.patchPath,
    cwd: layout.ws,
    env: layout.env,
    logDir: ctx.logDir,
    boot: options.boot,
  })
  try {
    await sdk.initialize({
      cwd: layout.ws,
      provider: options.provider ?? PROVIDER,
      model: options.model ?? MODEL,
    })
  } catch (error) {
    await sdk.kill().catch(() => undefined)
    throw error
  }
  return sdk
}

export async function promptWait(sdk: SdkClient, sessionId: string, text: string): Promise<void> {
  await sdk.prompt(sessionId, text)
  await sdk.wait(sessionId)
}

export function eventsOf(sdk: SdkClient, sessionId: string) {
  return sdk.events.filter((event) => event.sessionId === sessionId)
}

export function compactionEnds(sdk: SdkClient, sessionId: string) {
  return eventsOf(sdk, sessionId)
    .filter((event) => event.type === 'compaction/end')
    .map((event) => ({ seq: event.seq, data: event.data }))
}

export function compactionStarts(sdk: SdkClient, sessionId: string) {
  return eventsOf(sdk, sessionId)
    .filter((event) => event.type === 'compaction/start')
    .map((event) => ({ seq: event.seq, data: event.data }))
}

export function userTexts(request: CapturedRequest): string[] {
  return messageItems(request)
    .filter((item) => item.role === 'user')
    .map((item) => itemText(item))
}

/** Last ordinary user prompt, ignoring runtime-context snapshots. */
export function lastPrompt(request: CapturedRequest): string {
  const prompts = userTexts(request).filter(
    (text) => !text.trimStart().startsWith('<system-reminder>'),
  )
  return prompts.at(-1) ?? ''
}

export function promptHas(request: CapturedRequest, marker: string): boolean {
  return lastPrompt(request).includes(marker)
}

export const SUMMARY_MARKER = 'You are performing a CONTEXT CHECKPOINT COMPACTION'

export function isSummaryRequest(request: CapturedRequest): boolean {
  return userTexts(request).some((text) => text.includes(SUMMARY_MARKER))
}

export function outputText(request: CapturedRequest, callId: string): string {
  const outputs = functionOutputs(request).filter((item) => item.call_id === callId)
  return outputs
    .map((item) => (typeof item.output === 'string' ? item.output : JSON.stringify(item.output)))
    .join('\n')
}

export function hasImageInput(request: CapturedRequest): boolean {
  const input = request.body['input']
  if (!Array.isArray(input)) return false
  return input.some((entry: unknown) => {
    if (!object(entry)) return false
    if (entry['type'] === 'input_image' || entry['type'] === 'image') return true
    const content = entry['content']
    return (
      Array.isArray(content) &&
      content.some(
        (block: unknown) =>
          object(block) &&
          (block['type'] === 'input_image' ||
            block['type'] === 'image' ||
            typeof block['image_url'] === 'string'),
      )
    )
  })
}

export function sessionSettled(sdk: SdkClient, sessionId: string): JsonRecord | undefined {
  const ends = eventsOf(sdk, sessionId).filter((event) => event.type === 'turn/end')
  const reason = ends.at(-1)?.data['reason']
  return object(reason) ? reason : undefined
}

export function toolResultEvents(sdk: SdkClient, sessionId: string) {
  return eventsOf(sdk, sessionId).filter((event) => event.type === 'tool/result')
}

export function pruneEvents(sdk: SdkClient, sessionId: string) {
  return eventsOf(sdk, sessionId).filter((event) => event.type === 'compaction/prune')
}
