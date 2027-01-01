import { readFileSync, realpathSync } from 'node:fs'
import { isAbsolute, resolve } from 'node:path'

import { directoryIdentity, matchWorkspacePin } from '#omp-legendlore/pins'

import type { MemoryOptions } from 'legendlore'

export type BankMode = 'shared' | 'per-space'
export type DeliveryMode = 'direct' | 'durable'

export interface ProjectGrant {
  /** Absolute configured workspace path. Only the directory this path resolves to is confirmed. */
  readonly path: string
  /** Logical project identifier; the logical space is `project:<project>`. */
  readonly project: string
  /** Operator confirmation changed when a different physical directory takes the same path. */
  readonly confirmation?: string
}

export interface SpaceGrants {
  readonly global: boolean
  readonly node: boolean
  readonly projects: readonly ProjectGrant[]
  readonly extra: readonly string[]
}

export interface HindsightConfig {
  readonly url: string
  readonly bank: string
  readonly bankMode: BankMode
  readonly namespace: string
  readonly sourceKey: string
  readonly provisionBanks: boolean
  readonly singleTagGuard?: boolean
  readonly rawlessBankGuard?: boolean
  readonly apiKey?: string
  readonly timeoutMs: number
  /** Trusted signed migration catalog path; omitted unless historical facts are admitted. */
  readonly migrationCatalog?: string
}

export interface RecallConfig {
  readonly auto: boolean
  readonly limit: number
  readonly timeoutMs: number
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

export type SpaceScope = 'project' | 'global'

export interface SpaceSelector {
  readonly space?: string
  readonly scope?: SpaceScope
}

export interface ResolvedSpace {
  readonly space: string
  readonly binding: string
  readonly nodeId?: string
}

/** Safe configuration error: never includes configuration values or secrets. */
export class ConfigError extends Error {
  readonly code = 'config_invalid' as const
  readonly field: string
  /** True when a trusted mapping or physical workspace identity is no longer confirmed. */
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
const HINDSIGHT_KEYS = [
  'url',
  'bank',
  'bankMode',
  'namespace',
  'sourceKey',
  'provisionBanks',
  'singleTagGuard',
  'rawlessBankGuard',
  'apiKey',
  'timeoutMs',
  'migrationCatalog',
] as const
const SPACE_KEYS = ['global', 'node', 'projects', 'extra'] as const
const PROJECT_KEYS = ['path', 'project', 'confirmation'] as const
const RECALL_KEYS = ['auto', 'limit', 'timeoutMs'] as const

const NODE_SPACE = /^node:[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u
const PROJECT_SPACE = /^project:[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u
const PROJECT_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u
const ENTITY_NAME = /^[A-Za-z0-9][A-Za-z0-9._:@+-]{0,127}$/u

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

function entityName(value: unknown, field: string): string {
  if (typeof value !== 'string' || !ENTITY_NAME.test(value)) throw new ConfigError(field)
  return value
}

function projectName(value: unknown, field: string): string {
  if (typeof value !== 'string' || !PROJECT_NAME.test(value)) throw new ConfigError(field)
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

function confirmationField(value: unknown, field: string): string {
  if (
    typeof value !== 'string' ||
    value.trim() === '' ||
    value.length > 512 ||
    value.includes('\0')
  ) {
    throw new ConfigError(field)
  }
  return value
}

function boolean(value: unknown, field: string, fallback?: boolean): boolean {
  if (value === undefined && fallback !== undefined) return fallback
  if (typeof value !== 'boolean') throw new ConfigError(field)
  return value
}

function positiveInteger(value: unknown, field: string, fallback: number, max: number): number {
  const parsed = value === undefined ? fallback : value
  if (typeof parsed !== 'number' || !Number.isSafeInteger(parsed) || parsed < 1 || parsed > max) {
    throw new ConfigError(field)
  }
  return parsed
}

function logicalSpace(value: unknown, field: string): string {
  if (value === 'global') return value
  if (typeof value !== 'string') throw new ConfigError(field)
  if (NODE_SPACE.test(value) || PROJECT_SPACE.test(value)) return value
  throw new ConfigError(field)
}

function hindsightConfig(value: unknown): HindsightConfig {
  if (!isRecord(value)) throw new ConfigError('hindsight')
  assertKeys(value, HINDSIGHT_KEYS, 'hindsight')
  const { url, bank, bankMode, namespace, sourceKey, apiKey, migrationCatalog } = value
  if (typeof url !== 'string' || url.length > 2048 || url.includes('\0')) {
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
  if (bankMode !== 'shared' && bankMode !== 'per-space') throw new ConfigError('hindsight.bankMode')
  if (typeof namespace !== 'string' || !ENTITY_NAME.test(namespace)) {
    throw new ConfigError('hindsight.namespace')
  }
  if (typeof sourceKey !== 'string' || sourceKey.length < 16 || sourceKey.includes('\0')) {
    throw new ConfigError('hindsight.sourceKey')
  }
  if (apiKey !== undefined && (typeof apiKey !== 'string' || apiKey.trim() === '')) {
    throw new ConfigError('hindsight.apiKey')
  }
  if (typeof apiKey === 'string' && apiKey === sourceKey) {
    throw new ConfigError('hindsight.sourceKey')
  }
  if (
    migrationCatalog !== undefined &&
    (typeof migrationCatalog !== 'string' ||
      migrationCatalog.trim() === '' ||
      migrationCatalog.includes('\0') ||
      !isAbsolute(migrationCatalog))
  ) {
    throw new ConfigError('hindsight.migrationCatalog')
  }
  let config: HindsightConfig = {
    url,
    bank,
    bankMode,
    namespace,
    sourceKey,
    provisionBanks: boolean(value.provisionBanks, 'hindsight.provisionBanks', false),
    timeoutMs: positiveInteger(value.timeoutMs, 'hindsight.timeoutMs', 5000, 2_147_483_647),
  }
  if (typeof apiKey === 'string') config = { ...config, apiKey }
  if (typeof migrationCatalog === 'string') {
    config = { ...config, migrationCatalog: resolve(migrationCatalog) }
  }
  return hindsightFlags(value, config)
}

function hindsightFlags(value: Record<string, unknown>, config: HindsightConfig): HindsightConfig {
  let result = config
  if (value.singleTagGuard !== undefined) {
    if (typeof value.singleTagGuard !== 'boolean') throw new ConfigError('hindsight.singleTagGuard')
    result = { ...result, singleTagGuard: value.singleTagGuard }
  }
  if (value.rawlessBankGuard !== undefined) {
    if (typeof value.rawlessBankGuard !== 'boolean') {
      throw new ConfigError('hindsight.rawlessBankGuard')
    }
    result = { ...result, rawlessBankGuard: value.rawlessBankGuard }
  }
  return result
}

function spacesConfig(value: unknown): SpaceGrants {
  if (value === undefined) return { global: false, node: false, projects: [], extra: [] }
  if (!isRecord(value)) throw new ConfigError('spaces')
  assertKeys(value, SPACE_KEYS, 'spaces')
  const global = boolean(value.global, 'spaces.global', false)
  const node = boolean(value.node, 'spaces.node', false)
  const projects: ProjectGrant[] = []
  const paths = new Set<string>()
  if (value.projects !== undefined) {
    if (!Array.isArray(value.projects)) throw new ConfigError('spaces.projects')
    for (const [index, entry] of value.projects.entries()) {
      const field = `spaces.projects[${index}]`
      if (!isRecord(entry)) throw new ConfigError(field)
      assertKeys(entry, PROJECT_KEYS, field)
      const path = absolutePath(entry.path, `${field}.path`)
      const project = projectName(entry.project, `${field}.project`)
      const confirmation =
        entry.confirmation === undefined
          ? undefined
          : confirmationField(entry.confirmation, `${field}.confirmation`)
      if (paths.has(path)) throw new ConfigError(`${field}.path`)
      paths.add(path)
      projects.push({
        path,
        project,
        ...(confirmation === undefined ? {} : { confirmation }),
      })
    }
  }
  const extra: string[] = []
  if (value.extra !== undefined) {
    if (!Array.isArray(value.extra)) throw new ConfigError('spaces.extra')
    const seen = new Set<string>()
    for (const [index, entry] of value.extra.entries()) {
      const space = logicalSpace(entry, `spaces.extra[${index}]`)
      if (seen.has(space)) throw new ConfigError(`spaces.extra[${index}]`)
      seen.add(space)
      extra.push(space)
    }
  }
  return { global, node, projects, extra }
}

function recallConfig(value: unknown): RecallConfig {
  if (value === undefined) return { auto: true, limit: 5, timeoutMs: 900 }
  if (!isRecord(value)) throw new ConfigError('recall')
  assertKeys(value, RECALL_KEYS, 'recall')
  return {
    auto: boolean(value.auto, 'recall.auto', true),
    limit: positiveInteger(value.limit, 'recall.limit', 5, 100),
    timeoutMs: positiveInteger(value.timeoutMs, 'recall.timeoutMs', 900, 60_000),
  }
}

export function parseConfig(value: unknown): OmpLegendConfig {
  if (!isRecord(value)) throw new ConfigError('root')
  assertKeys(value, TOP_KEYS, 'root')
  if (value.version !== 1) throw new ConfigError('version')
  const clientId = entityName(value.clientId, 'clientId')
  const nodeId = entityName(value.nodeId, 'nodeId')
  const writer = entityName(value.writer, 'writer')
  const stateDirectory = absolutePath(value.stateDirectory, 'stateDirectory')
  if (value.delivery !== 'direct' && value.delivery !== 'durable') {
    throw new ConfigError('delivery')
  }
  const hindsight = hindsightConfig(value.hindsight)
  if (hindsight.sourceKey === hindsight.apiKey) throw new ConfigError('hindsight.sourceKey')
  return {
    version: 1,
    clientId,
    nodeId,
    writer,
    stateDirectory,
    delivery: value.delivery,
    hindsight,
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
  const projects = config.spaces.projects.map(
    (entry) => [entry.path, entry.project, entry.confirmation ?? ''] as const,
  )
  projects.sort(([left], [right]) => left.localeCompare(right))
  const extra = [...config.spaces.extra].sort()
  return JSON.stringify([
    config.version,
    config.clientId,
    config.nodeId,
    config.writer,
    config.stateDirectory,
    config.delivery,
    config.hindsight.url,
    config.hindsight.bank,
    config.hindsight.bankMode,
    config.hindsight.namespace,
    config.hindsight.sourceKey,
    config.hindsight.provisionBanks,
    config.hindsight.singleTagGuard ?? false,
    config.hindsight.rawlessBankGuard ?? false,
    config.hindsight.migrationCatalog ?? null,
    config.spaces.global,
    config.spaces.node,
    projects,
    extra,
  ])
}

export function canonicalCwd(cwd: string): string {
  if (typeof cwd !== 'string' || cwd.length === 0 || cwd.includes('\0') || !isAbsolute(cwd)) {
    throw new ConfigError('cwd')
  }
  try {
    return realpathSync(cwd)
  } catch {
    throw new ConfigError('cwd')
  }
}

function canonicalConfigured(path: string): string | undefined {
  try {
    return realpathSync(path)
  } catch {
    return undefined
  }
}

function projectGrant(config: OmpLegendConfig, cwd: string): ProjectGrant | undefined {
  const canonical = canonicalCwd(cwd)
  return config.spaces.projects.find((entry) => canonicalConfigured(entry.path) === canonical)
}

function currentProject(config: OmpLegendConfig, cwd: string): string | undefined {
  const grant = projectGrant(config, cwd)
  return grant === undefined ? undefined : `project:${grant.project}`
}

function workspaceIdentity(config: OmpLegendConfig, grant: ProjectGrant, cwd: string): string {
  let physical: string
  try {
    physical = directoryIdentity(cwd)
  } catch {
    throw new ConfigError('spaces.identity', true)
  }
  const approval = JSON.stringify([
    'omp-legendlore-workspace-pin-v1',
    grant.path,
    grant.project,
    grant.confirmation ?? null,
  ])
  let matched: boolean
  try {
    matched = matchWorkspacePin(config.stateDirectory, approval, physical)
  } catch {
    throw new ConfigError('spaces.identity', true)
  }
  if (!matched) throw new ConfigError('spaces.identity', true)
  return physical
}

export function spaceAuthorized(config: OmpLegendConfig, cwd: string, space: string): boolean {
  if (space === 'global') return config.spaces.global
  if (NODE_SPACE.test(space)) {
    const node = space.slice('node:'.length)
    if (node === config.nodeId && config.spaces.node) return true
    return config.spaces.extra.includes(space)
  }
  if (PROJECT_SPACE.test(space)) {
    const project = currentProject(config, cwd)
    if (project === space) return true
    return config.spaces.extra.includes(space)
  }
  return false
}

/**
 * Resolve one request to a confirmed logical space. Only the exact configured
 * workspace path, the current logical node, or an explicitly listed extra space
 * can be selected. Nothing is inferred from directory names or Git remotes.
 */
export function resolveSpace(
  config: OmpLegendConfig,
  cwd: string,
  selector: SpaceSelector,
): ResolvedSpace {
  if (selector.space !== undefined && selector.scope !== undefined) {
    throw new ConfigError('spaces.selector')
  }
  let space: string | undefined
  if (selector.scope === 'project') {
    space = currentProject(config, cwd)
  } else if (selector.scope === 'global') {
    space = 'global'
  } else if (selector.scope !== undefined) {
    throw new ConfigError('spaces.scope')
  } else if (selector.space === undefined || selector.space === 'project') {
    space = currentProject(config, cwd)
  } else if (selector.space === 'node') {
    space = `node:${config.nodeId}`
  } else if (selector.space === 'global') {
    space = 'global'
  } else {
    space = selector.space
  }
  if (space === undefined || !spaceAuthorized(config, cwd, space)) {
    throw new ConfigError('spaces.authorization', true)
  }
  const canonical = canonicalCwd(cwd)
  const grant = projectGrant(config, cwd)
  const physical = grant === undefined ? undefined : workspaceIdentity(config, grant, canonical)
  const binding = JSON.stringify([
    'omp-legendlore-v1',
    config.clientId,
    config.nodeId,
    space,
    space.startsWith('project:') ? canonical : '',
    physical ?? '',
  ])
  return space === 'global' ? { space, binding } : { space, binding, nodeId: config.nodeId }
}

/** The public legendlore factory configuration for the trusted Hindsight domain. */
export function memoryOptions(config: OmpLegendConfig): MemoryOptions {
  const { hindsight } = config
  const options: Record<string, unknown> = {
    url: hindsight.url,
    bank: hindsight.bank,
    bankMode: hindsight.bankMode,
    namespace: hindsight.namespace,
    writer: config.writer,
    sourceKey: hindsight.sourceKey,
    provisionBanks: hindsight.provisionBanks,
    timeoutMs: hindsight.timeoutMs,
  }
  if (hindsight.singleTagGuard !== undefined) options.singleTagGuard = hindsight.singleTagGuard
  if (hindsight.rawlessBankGuard !== undefined)
    options.rawlessBankGuard = hindsight.rawlessBankGuard
  if (hindsight.apiKey !== undefined) options.apiKey = hindsight.apiKey
  if (hindsight.migrationCatalog !== undefined) {
    options.migrationCatalog = hindsight.migrationCatalog
  }
  return { provider: 'hindsight', options }
}
