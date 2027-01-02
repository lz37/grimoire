import { spawnSync } from 'node:child_process'
import { lstatSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { devNull } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'

import { memorySpace, normalizeGitRemote, projectSpace, semanticTags } from 'legendlore'

import {
  DEFAULT_AUTO_RECALL_MS,
  isPositiveSafeInteger,
  isTimerDelay,
} from '#omp-legendlore/protocol'

import type { MemoryOptions } from 'legendlore'

export type DeliveryMode = 'direct' | 'durable'

export interface SpaceGrants {
  readonly global: boolean
  readonly node: boolean
  readonly project: boolean
  readonly extra: readonly string[]
}

export interface HindsightConfig {
  readonly url: string
  readonly bank: string
  readonly namespace: string
  readonly sourceKey: string
  readonly apiKey?: string
  readonly timeoutMs: number
  /** Provider-owned tuning options, validated by the memory service. */
  readonly providerOptions: Readonly<Record<string, unknown>>
}

export type RecallEnhancement = 'mental_models' | 'reflect'

export interface RecallConfig {
  readonly auto: boolean
  readonly limit: number
  readonly timeoutMs: number
  readonly enhance?: RecallEnhancement
}

export interface OmpLegendConfig {
  readonly version: 1
  readonly clientId: string
  readonly nodeId: string
  readonly writer: string
  readonly stateDirectory: string
  readonly delivery: DeliveryMode
  readonly hindsight: HindsightConfig
  readonly spaces: SpaceGrants
  readonly recall: RecallConfig
}

export interface ResolvedSpace {
  readonly space: string
  readonly binding: string
}

/** Safe configuration error: never includes configuration values or secrets. */
export class ConfigError extends Error {
  readonly code = 'config_invalid' as const
  readonly field: string
  /** True when a selected space or its physical identity cannot be authorized. */
  readonly denied: boolean

  constructor(field: string, denied = false) {
    super(`Invalid omp-legendlore configuration (${field})`)
    this.name = 'ConfigError'
    this.field = field
    this.denied = denied
  }
}

const TOP_KEYS = [
  'version',
  'clientId',
  'nodeId',
  'writer',
  'stateDirectory',
  'delivery',
  'hindsight',
  'spaces',
  'recall',
] as const
const HINDSIGHT_PROVIDER_KEYS = ['recallCacheMs', 'mentalModelsCacheMs', 'autoRecall'] as const
const HINDSIGHT_KEYS = [
  'url',
  'bank',
  'namespace',
  'sourceKey',
  'apiKey',
  'timeoutMs',
  ...HINDSIGHT_PROVIDER_KEYS,
] as const
const SPACE_KEYS = ['global', 'node', 'project', 'extra'] as const
const RECALL_KEYS = ['auto', 'limit', 'timeoutMs', 'enhance'] as const

const NODE_PREFIX = 'node:'
const PROJECT_PREFIX = 'project:'

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function assertKeys(
  value: Record<string, unknown>,
  allowed: readonly string[],
  field: string,
): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) throw new ConfigError(`${field}.${key}`)
  }
}

function nonempty(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value.trim() || value.includes('\0'))
    throw new ConfigError(field)
  return value
}

function absolutePath(value: unknown, field: string): string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.includes('\0') ||
    !isAbsolute(value)
  ) {
    throw new ConfigError(field)
  }
  return resolve(value)
}

function boolean(value: unknown, field: string, fallback?: boolean): boolean {
  if (value === undefined && fallback !== undefined) return fallback
  if (typeof value !== 'boolean') throw new ConfigError(field)
  return value
}

function timerDelay(value: unknown, field: string, fallback: number): number {
  const parsed = value === undefined ? fallback : value
  if (!isTimerDelay(parsed)) throw new ConfigError(field)
  return parsed
}

function literalTag(value: string, field: string): string {
  // The server supports tag globs even with strict matching. Grants are exact.
  if (/[\r\n*]/u.test(value)) throw new ConfigError(field)
  return value
}

function extraSpace(value: unknown, field: string): string {
  const tag = literalTag(nonempty(value, field), field)
  if (tag === 'global' || semanticTags([tag]).length === 0) throw new ConfigError(field)
  nonempty(tag.slice(tag.indexOf(':') + 1), field)
  return tag
}

function hindsightConfig(value: unknown): HindsightConfig {
  if (!isRecord(value)) throw new ConfigError('hindsight')
  assertKeys(value, HINDSIGHT_KEYS, 'hindsight')
  const { url, bank, sourceKey, apiKey } = value
  if (typeof url !== 'string' || url.includes('\0')) {
    throw new ConfigError('hindsight.url')
  }
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    throw new ConfigError('hindsight.url')
  }
  if (
    (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
    parsed.username !== '' ||
    parsed.password !== '' ||
    parsed.search !== '' ||
    parsed.hash !== ''
  ) {
    throw new ConfigError('hindsight.url')
  }
  if (
    typeof bank !== 'string' ||
    bank.trim() === '' ||
    bank === '.' ||
    bank === '..' ||
    /[\\/\0]/u.test(bank)
  ) {
    throw new ConfigError('hindsight.bank')
  }
  const namespace = nonempty(value.namespace, 'hindsight.namespace')
  if (typeof sourceKey !== 'string' || sourceKey.length === 0 || sourceKey.includes('\0')) {
    throw new ConfigError('hindsight.sourceKey')
  }
  if (apiKey !== undefined && (typeof apiKey !== 'string' || apiKey.trim() === '')) {
    throw new ConfigError('hindsight.apiKey')
  }
  if (apiKey === sourceKey) throw new ConfigError('hindsight.sourceKey')
  const providerOptions: Record<string, unknown> = {}
  for (const key of HINDSIGHT_PROVIDER_KEYS) {
    if (value[key] !== undefined) providerOptions[key] = value[key]
  }
  return {
    url,
    bank,
    namespace,
    sourceKey,
    timeoutMs: timerDelay(value.timeoutMs, 'hindsight.timeoutMs', 5000),
    providerOptions,
    ...(apiKey === undefined ? {} : { apiKey }),
  }
}

function spacesConfig(value: unknown): SpaceGrants {
  if (value === undefined) return { global: true, node: false, project: true, extra: [] }
  if (!isRecord(value)) throw new ConfigError('spaces')
  assertKeys(value, SPACE_KEYS, 'spaces')
  const global = boolean(value.global, 'spaces.global', true)
  const node = boolean(value.node, 'spaces.node', false)
  const project = boolean(value.project, 'spaces.project', true)
  const extra: string[] = []
  if (value.extra !== undefined) {
    if (!Array.isArray(value.extra)) throw new ConfigError('spaces.extra')
    const seen = new Set<string>()
    for (const [index, entry] of value.extra.entries()) {
      const space = extraSpace(entry, `spaces.extra[${index}]`)
      if (seen.has(space)) throw new ConfigError(`spaces.extra[${index}]`)
      seen.add(space)
      extra.push(space)
    }
  }
  return { global, node, project, extra }
}

function recallConfig(value: unknown): RecallConfig {
  if (value === undefined) return { auto: true, limit: 5, timeoutMs: DEFAULT_AUTO_RECALL_MS }
  if (!isRecord(value)) throw new ConfigError('recall')
  assertKeys(value, RECALL_KEYS, 'recall')
  const limit = value.limit === undefined ? 5 : value.limit
  if (!isPositiveSafeInteger(limit)) throw new ConfigError('recall.limit')
  const enhance = value.enhance
  if (enhance !== undefined && enhance !== 'mental_models' && enhance !== 'reflect') {
    throw new ConfigError('recall.enhance')
  }
  return {
    auto: boolean(value.auto, 'recall.auto', true),
    limit,
    timeoutMs: timerDelay(value.timeoutMs, 'recall.timeoutMs', DEFAULT_AUTO_RECALL_MS),
    ...(enhance === undefined ? {} : { enhance }),
  }
}

export function parseConfig(value: unknown): OmpLegendConfig {
  if (!isRecord(value)) throw new ConfigError('root')
  assertKeys(value, TOP_KEYS, 'root')
  if (value.version !== 1) throw new ConfigError('version')
  const clientId = nonempty(value.clientId, 'clientId')
  const nodeId = literalTag(
    value.nodeId === undefined ? clientId : nonempty(value.nodeId, 'nodeId'),
    'nodeId',
  )
  const writer = nonempty(value.writer, 'writer')
  const stateDirectory = absolutePath(value.stateDirectory, 'stateDirectory')
  const delivery = value.delivery === undefined ? 'direct' : value.delivery
  if (delivery !== 'direct' && delivery !== 'durable') throw new ConfigError('delivery')
  return {
    version: 1,
    clientId,
    nodeId,
    writer,
    stateDirectory,
    delivery,
    hindsight: hindsightConfig(value.hindsight),
    spaces: spacesConfig(value.spaces),
    recall: recallConfig(value.recall),
  }
}

export function loadConfig(path: string): OmpLegendConfig {
  if (typeof path !== 'string' || path.trim() === '' || path.includes('\0')) {
    throw new ConfigError('path')
  }
  let source: string
  try {
    source = readFileSync(path, 'utf8')
  } catch {
    throw new ConfigError('path')
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(source)
  } catch {
    throw new ConfigError('json')
  }
  return parseConfig(parsed)
}

/** Security and domain identity of the trusted config. Excludes credentials and timeout tuning. */
export function configFingerprint(config: OmpLegendConfig): string {
  const extra = config.spaces.extra.toSorted()
  return JSON.stringify([
    config.version,
    config.clientId,
    config.nodeId,
    config.writer,
    config.stateDirectory,
    config.delivery,
    config.hindsight.url,
    config.hindsight.bank,
    config.hindsight.namespace,
    config.hindsight.sourceKey,
    config.spaces.global,
    config.spaces.node,
    config.spaces.project,
    extra,
  ])
}

function canonicalCwd(cwd: string): string {
  if (!isAbsolute(cwd)) throw new ConfigError('cwd')
  try {
    const canonical = realpathSync(cwd)
    if (statSync(canonical).isDirectory()) return canonical
  } catch {
    // The cwd may have been moved or become inaccessible.
  }
  throw new ConfigError('cwd', true)
}

function directoryIdentity(path: string): string {
  try {
    const stats = statSync(path, { bigint: true })
    if (stats.isDirectory() && stats.birthtimeNs > 0n) {
      return JSON.stringify([
        stats.dev.toString(),
        stats.ino.toString(),
        stats.birthtimeNs.toString(),
      ])
    }
  } catch {
    // A failed observation is not evidence that the project is absent.
  }
  throw new ConfigError('spaces.identity', true)
}

function gitRoot(cwd: string): string | undefined {
  for (let directory = cwd; ; directory = dirname(directory)) {
    const marker = join(directory, '.git')
    try {
      const stats = lstatSync(marker, { throwIfNoEntry: false })
      if (stats?.isDirectory() || stats?.isFile()) return directory
      if (stats !== undefined) throw new ConfigError('spaces.git', true)
    } catch {
      throw new ConfigError('spaces.git', true)
    }
    if (dirname(directory) === directory) return undefined
  }
}

let gitEnvironment: NodeJS.ProcessEnv | undefined

function gitRemote(root: string, timeout: number): string | undefined {
  // Query only the selected repository's local config, not includes, rewrite
  // rules, inherited Git settings, credential helpers or any remote services.
  gitEnvironment ??= {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/iu.test(key))),
    GIT_CONFIG_GLOBAL: devNull,
    GIT_CONFIG_NOSYSTEM: '1',
  }
  const result = spawnSync(
    'git',
    [
      '--git-dir=.git',
      'config',
      '--local',
      '--no-includes',
      '--null',
      '--get-regexp',
      '^remote\\.',
    ],
    {
      cwd: root,
      env: gitEnvironment,
      encoding: 'utf8',
      timeout,
      killSignal: 'SIGKILL',
      windowsHide: true,
    },
  )
  if (result.error === undefined && result.status === 1 && result.stderr === '') return undefined
  if (result.error !== undefined || result.status !== 0) throw new ConfigError('spaces.git', true)

  const remotes = new Map<string, string | undefined>()
  for (const entry of result.stdout.split('\0')) {
    if (entry === '') continue
    const newline = entry.indexOf('\n')
    const key = newline === -1 ? entry : entry.slice(0, newline)
    // This names a preferred remote, not another remote section.
    if (key === 'remote.pushdefault') continue
    const dot = key.lastIndexOf('.')
    if (dot <= 'remote.'.length) throw new ConfigError('spaces.git', true)
    const name = key.slice(0, dot)
    if (!remotes.has(name)) remotes.set(name, undefined)
    if (key.slice(dot + 1) !== 'url') continue
    const remote = newline === -1 ? undefined : normalizeGitRemote(entry.slice(newline + 1))
    if (remote === undefined || (remotes.get(name) ?? remote) !== remote) {
      throw new ConfigError('spaces.git', true)
    }
    remotes.set(name, remote)
  }
  let remote: string | undefined
  for (const value of remotes.values()) {
    if (value === undefined || (remote !== undefined && remote !== value)) {
      throw new ConfigError('spaces.git', true)
    }
    remote = value
  }
  return remote
}

/** Resolve every requested space before admitting the set; never substitute Global on failure. */
export function resolveSpace(
  config: OmpLegendConfig,
  cwd: string,
  selection?: readonly string[],
): ResolvedSpace {
  const canonical = canonicalCwd(cwd)
  const { global, node, project, extra } = config.spaces
  const ownNode = `${NODE_PREFIX}${config.nodeId}`
  const discover =
    selection === undefined ||
    selection.some((tag) => tag === 'project' || tag.startsWith(PROJECT_PREFIX))
  const repo = discover ? gitRoot(canonical) : undefined
  // In a non-Git directory, only an explicit request for this path selects it.
  const pathProject =
    repo === undefined && discover && selection !== undefined
      ? projectSpace(config.nodeId, canonical)
      : undefined
  const selectedPath =
    pathProject !== undefined &&
    selection?.some((tag) => tag === 'project' || tag === pathProject) === true
  const root = repo ?? (selectedPath ? canonical : undefined)
  const physical = root === undefined ? undefined : directoryIdentity(root)
  const remote = repo === undefined ? undefined : gitRemote(repo, config.hindsight.timeoutMs)
  if (repo !== undefined && directoryIdentity(repo) !== physical) {
    throw new ConfigError('spaces.identity', true)
  }
  const currentProject =
    repo === undefined
      ? selectedPath
        ? pathProject
        : undefined
      : projectSpace(config.nodeId, repo, remote)
  const selected = selection ?? [currentProject ?? 'global']
  let boundToProject = false
  const tags = selected.map((selector) => {
    const tag = selector === 'project' ? currentProject : selector === 'node' ? ownNode : selector
    if (tag === 'global' && global) return tag
    if (tag !== undefined && tag === currentProject && project) {
      boundToProject = true
      return tag
    }
    if (
      tag !== undefined &&
      tag !== currentProject &&
      ((tag === ownNode && node) || extra.includes(tag))
    ) {
      return tag
    }
    throw new ConfigError('spaces.authorization', true)
  })
  const space = memorySpace(tags)
  const binding = JSON.stringify([
    'omp-legendlore-v1',
    config.clientId,
    config.nodeId,
    space,
    ...(boundToProject ? [currentProject, root, physical] : []),
  ])
  return { space, binding }
}

/** The public legendlore factory configuration for the trusted Hindsight domain. */
export function memoryOptions(config: OmpLegendConfig): MemoryOptions {
  const { hindsight } = config
  const options: Record<string, unknown> = {
    url: hindsight.url,
    bank: hindsight.bank,
    namespace: hindsight.namespace,
    writer: config.writer,
    sourceKey: hindsight.sourceKey,
    timeoutMs: hindsight.timeoutMs,
  }
  if (hindsight.apiKey !== undefined) options.apiKey = hindsight.apiKey
  Object.assign(options, hindsight.providerOptions)
  return { provider: 'hindsight', options }
}
