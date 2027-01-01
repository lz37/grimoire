import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import type { LegendContext } from 'legendlore'

import type { OmpLegendConfig } from '#omp-legendlore/config'

export interface FixtureClientConfig {
  readonly clientId: string
  readonly nodeId: string
  readonly writer: string
  readonly stateDirectory: string
  readonly hindsightUrl: string
  readonly bank: string
  readonly bankMode: 'shared' | 'per-space'
  readonly namespace: string
  readonly sourceKey: string
  readonly provisionBanks?: boolean
  readonly apiKey?: string
  readonly delivery?: 'direct' | 'durable'
  readonly workspace?: string
  readonly project?: string
  readonly confirmation?: string
  readonly migrationCatalog?: string
  readonly global?: boolean
  readonly node?: boolean
  readonly extraSpaces?: readonly string[]
  readonly recall?: {
    readonly auto?: boolean
    readonly limit?: number
    readonly timeoutMs?: number
  }
  readonly timeoutMs?: number
}

export const SYNTHETIC_NAMESPACE = 'atlas-synthetic-team'
export const SYNTHETIC_SOURCE_KEY = 'synthetic-source-domain-key-0001'

export function repoRoot(): string {
  return fileURLToPath(new URL('../../../', import.meta.url))
}

function ompExecutable(): string {
  const value = process.env.OMP_BIN?.trim()
  if (value === undefined || value === '') {
    throw new Error('Set OMP_BIN to the pinned OMP 19.9.1 executable')
  }
  return value
}

export function extensionEntry(): string {
  const entry =
    process.env.OMP_LEGENDLORE_TEST_ENTRY ??
    join(repoRoot(), 'packages', 'omp-legendlore', 'lib', 'index.js')
  if (!existsSync(entry)) {
    throw new Error(
      'Built extension entry is missing. Build legendlore, sending and omp-legendlore first.',
    )
  }
  return entry
}

export function writeClientConfig(path: string, options: FixtureClientConfig): void {
  const raw = {
    version: 1,
    clientId: options.clientId,
    nodeId: options.nodeId,
    writer: options.writer,
    stateDirectory: options.stateDirectory,
    delivery: options.delivery ?? 'direct',
    hindsight: {
      url: options.hindsightUrl,
      bank: options.bank,
      bankMode: options.bankMode,
      namespace: options.namespace,
      sourceKey: options.sourceKey,
      provisionBanks: options.provisionBanks ?? false,
      singleTagGuard: true,
      rawlessBankGuard: options.bankMode === 'per-space',
      ...(options.apiKey === undefined ? {} : { apiKey: options.apiKey }),
      ...(options.migrationCatalog === undefined
        ? {}
        : { migrationCatalog: options.migrationCatalog }),
      timeoutMs: options.timeoutMs ?? 3000,
    },
    spaces: {
      global: options.global ?? false,
      node: options.node ?? false,
      projects:
        options.workspace === undefined || options.project === undefined
          ? []
          : [
              {
                path: options.workspace,
                project: options.project,
                ...(options.confirmation === undefined
                  ? {}
                  : { confirmation: options.confirmation }),
              },
            ],
      ...(options.extraSpaces === undefined ? {} : { extra: [...options.extraSpaces] }),
    },
    recall: {
      auto: options.recall?.auto ?? true,
      limit: options.recall?.limit ?? 5,
      timeoutMs: options.recall?.timeoutMs ?? 900,
    },
  }
  mkdirSync(join(path, '..'), { recursive: true, mode: 0o700 })
  writeFileSync(path, `${JSON.stringify(raw, null, 2)}\n`, { mode: 0o600 })
}

export function legendContext(
  config: OmpLegendConfig,
  space: string,
  overrides: Partial<LegendContext> = {},
): LegendContext {
  const binding = JSON.stringify(['grimoire-synthetic', config.clientId, space])
  const base: LegendContext = {
    space,
    binding,
    canWrite: true,
    ...(space.startsWith('node:') || space.startsWith('project:') ? { nodeId: config.nodeId } : {}),
    signal: new AbortController().signal,
    check: () => {},
    verify: async () => {},
    ...overrides,
  }
  return base
}

export interface OmpHome {
  readonly root: string
  readonly home: string
  readonly agentDir: string
  readonly workspace: string
  readonly sessionDir: string
  readonly tmpDir: string
}

export function prepareOmpHome(root: string, modelUrl: string): OmpHome {
  const home = join(root, 'home')
  const agentDir = join(home, '.omp', 'agent')
  const workspace = join(root, 'workspace')
  const sessionDir = join(root, 'sessions')
  const tmpDir = join(root, 'tmp')
  for (const directory of [agentDir, workspace, sessionDir, tmpDir]) {
    mkdirSync(directory, { recursive: true, mode: 0o700 })
  }
  writeFileSync(
    join(agentDir, 'models.yml'),
    `providers:
  legendlore-loopback:
    baseUrl: ${modelUrl}/v1
    apiKey: SYNTHETIC_API_KEY
    api: openai-completions
    models:
      - id: synthetic-model
        name: Synthetic Model
        api: openai-completions
        reasoning: false
        input: [text]
        contextWindow: 128000
        maxTokens: 4096
        cost:
          input: 0
          output: 0
          cacheRead: 0
          cacheWrite: 0
`,
    { mode: 0o600 },
  )
  writeFileSync(
    join(agentDir, 'config.yml'),
    `modelRoles:
  default: legendlore-loopback/synthetic-model
  smol: legendlore-loopback/synthetic-model
memory:
  backend: off
autolearn:
  enabled: true
`,
    { mode: 0o600 },
  )
  return { root, home, agentDir, workspace, sessionDir, tmpDir }
}

export function isolatedEnv(
  ompHome: OmpHome,
  extras: Record<string, string> = {},
): Record<string, string> {
  return {
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    HOME: ompHome.home,
    USER: process.env.USER ?? 'synthetic',
    LANG: process.env.LANG ?? 'C.UTF-8',
    TERM: 'dumb',
    NO_COLOR: '1',
    DO_NOT_TRACK: '1',
    TMPDIR: ompHome.tmpDir,
    XDG_CONFIG_HOME: join(ompHome.home, '.config'),
    XDG_CACHE_HOME: join(ompHome.home, '.cache'),
    XDG_DATA_HOME: join(ompHome.home, '.local', 'share'),
    XDG_STATE_HOME: join(ompHome.home, '.local', 'state'),
    PI_CONFIG_DIR: join(ompHome.home, '.omp'),
    PI_CODING_AGENT_DIR: ompHome.agentDir,
    SYNTHETIC_API_KEY: 'synthetic-loopback-token',
    OMP_LEGENDLORE_NODE: process.execPath,
    ...extras,
  }
}

export function ompVersion(ompHome: OmpHome): string {
  const result = spawnSync(ompExecutable(), ['--version'], {
    env: isolatedEnv(ompHome),
    encoding: 'utf8',
    timeout: 15_000,
  })
  if (result.error !== undefined) {
    throw new Error(`OMP runtime is unavailable: ${result.error.message}`)
  }
  if (result.status !== 0) {
    throw new Error(`OMP --version failed (${result.status ?? 'signal'}): ${result.stderr.trim()}`)
  }
  return result.stdout.trim()
}

export interface OmpRunOptions {
  readonly ompHome: OmpHome
  readonly configPath?: string
  readonly prompt: string
  readonly extraArgs?: readonly string[]
  readonly env?: Readonly<Record<string, string>>
  readonly timeoutMs?: number
  readonly useEnvConfig?: boolean
}

export interface OmpRunResult {
  readonly status: number | null
  readonly signal: NodeJS.Signals | null
  readonly stdout: string
  readonly stderr: string
  readonly events: readonly Record<string, unknown>[]
}

export async function runOmp(options: OmpRunOptions): Promise<OmpRunResult> {
  const args = [
    '--no-extensions',
    '--extension',
    extensionEntry(),
    ...(options.configPath === undefined
      ? []
      : options.useEnvConfig === true
        ? []
        : ['--legendlore-config', options.configPath]),
    '--cwd',
    options.ompHome.workspace,
    '--offline',
    '--no-judge',
    '--no-spotlight',
    '--no-lsp',
    '--no-skills',
    '--no-rules',
    '--no-context-files',
    '--no-title',
    '--session-dir',
    options.ompHome.sessionDir,
    '--mode',
    'json',
    ...(options.extraArgs ?? []),
    '-p',
    options.prompt,
  ]
  const env = isolatedEnv(options.ompHome, {
    ...(options.configPath !== undefined && options.useEnvConfig === true
      ? { OMP_LEGENDLORE_CONFIG: options.configPath }
      : {}),
    ...options.env,
  })
  const child = spawn(ompExecutable(), args, {
    cwd: options.ompHome.workspace,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let stdout = ''
  let stderr = ''
  child.stdout.setEncoding('utf8')
  child.stderr.setEncoding('utf8')
  child.stdout.on('data', (chunk: string) => {
    stdout += chunk
  })
  child.stderr.on('data', (chunk: string) => {
    stderr += chunk
  })
  const closed = Promise.withResolvers<{
    status: number | null
    signal: NodeJS.Signals | null
  }>()
  child.once('error', (error) => {
    closed.reject(error)
  })
  child.once('close', (status, signal) => {
    closed.resolve({ status, signal })
  })
  const timer = setTimeout(() => {
    child.kill('SIGKILL')
  }, options.timeoutMs ?? 45_000)
  try {
    const outcome = await closed.promise
    const events: Record<string, unknown>[] = []
    for (const line of stdout.split('\n')) {
      if (line.trim() === '') continue
      try {
        const parsed: unknown = JSON.parse(line)
        if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
          events.push(parsed as Record<string, unknown>)
        }
      } catch {
        // Non-JSON diagnostic output stays available in stdout.
      }
    }
    return {
      status: outcome.status,
      signal: outcome.signal,
      stdout,
      stderr,
      events,
    }
  } finally {
    clearTimeout(timer)
  }
}

export function eventsOfType(
  events: readonly Record<string, unknown>[],
  type: string,
): Record<string, unknown>[] {
  return events.filter((event) => event.type === type)
}

export function eventText(value: unknown): string {
  return typeof value === 'string' ? value : JSON.stringify(value)
}
