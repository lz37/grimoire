import { spawn, spawnSync } from 'node:child_process'
import { accessSync, constants, readFileSync, realpathSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  KernelCleanup,
  KernelSweepError,
  sweepOrphans,
  sweepOrphansSync,
} from '#dsh-grimoire/kernel/cleanup'
import { KERNEL_CLEANUP_TIMEOUT_MS } from '#dsh-grimoire/kernel/config'
import { ensureKernelStateDirs, kernelCliHome } from '#dsh-grimoire/kernel/instance'

import type { ChildProcess } from 'node:child_process'

import type { KernelCleanupOutcome, KernelScheduler } from '#dsh-grimoire/kernel/cleanup'
import type { KernelIsolationKind, KernelSettings } from '#dsh-grimoire/kernel/config'
import type { KernelIdentity } from '#dsh-grimoire/kernel/instance'

export { KernelSweepError }
export type { KernelCleanup, KernelCleanupOutcome }

/** Confirms that one launched executor no longer owns host resources. */
export interface KernelCleanupHandle {
  confirm(): Promise<KernelCleanupOutcome>
  confirmSync(): KernelCleanupOutcome
}

/** Largest NDJSON frame in either direction, excluding its newline. */
export const MAX_MESSAGE_BYTES = 16 * 1024 * 1024

/** The launch profile whose executor must confirm its own syscall confinement. */
export const REQUIRE_GUEST_SECCOMP = process.platform === 'linux' && process.arch === 'x64'

/** Exact proof line for the bubblewrap namespace profile on Linux x86_64. */
export const NAMESPACE_CONFINEMENT_PROOF = Buffer.from(
  '{"kind":"confined","policy":"linux-x86_64-v1"}',
)

/** Exact proof line for the dedicated stdio-isolated profile on Linux x86_64. */
export const STDIO_CONFINEMENT_PROOF = Buffer.from(
  '{"kind":"confined","policy":"linux-x86_64-stdio-v1","protocol":1,"executor":"0.0.0"}',
)

/** Exact proof line for the local Windows x86_64 AppContainer profile. */
export const APPCONTAINER_CONFINEMENT_PROOF = Buffer.from(
  '{"kind":"confined","policy":"windows-x86_64-appcontainer-v1"}',
)

export type LibraryResolution =
  | { readonly ok: true; readonly libraries: readonly string[] }
  | { readonly ok: false; readonly reason: string }

interface ResolvedRuntime {
  readonly command: string
  readonly libraries: readonly string[]
}

/**
 * Successful library resolutions keyed by the trusted binary's identity and
 * the search path. ldd runs once per binary build, never once per Agent Kernel.
 */
const resolutions = new Map<string, ResolvedRuntime>()

/** An executable plan: local process or attachment to an acquired resource. */
export interface KernelLaunch {
  readonly command: string
  readonly args: readonly string[]
  readonly cwd?: string
  readonly env: Readonly<Record<string, string>>
  readonly isolation: KernelIsolationKind | 'appcontainer'
  readonly cleanup?: KernelCleanupHandle
}

export type IsolationResolution =
  | { readonly ok: true; readonly launch: KernelLaunch }
  | { readonly ok: false; readonly reason: string }

interface ExternalKernelLaunch {
  readonly command: string
  readonly env: Readonly<Record<string, string>>
  readonly isolation: 'stdio'
  readonly cleanup: KernelCleanup
}

export type KernelLaunchPlan = KernelLaunch | ExternalKernelLaunch

interface LaunchFailure {
  readonly ok: false
  readonly reason: string
  readonly diagnostic?: string
}

export type LaunchResolution = { readonly ok: true; readonly launch: KernelLaunch } | LaunchFailure

type LaunchPlanResolution = { readonly ok: true; readonly launch: KernelLaunchPlan } | LaunchFailure

function errorCode(error: unknown): unknown {
  return typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined
}

function isExecutable(file: string): boolean {
  try {
    if (!statSync(file).isFile()) return false
    accessSync(file, constants.X_OK)
    return true
  } catch {
    return false
  }
}

/** Find one executable on an explicit search path, never the host default implicitly. */
export function findExecutable(name: string, searchPath: string): string | undefined {
  if (name.includes('/')) return isExecutable(name) ? name : undefined
  for (const directory of searchPath.split(path.delimiter)) {
    if (!directory) continue
    const candidate = path.join(directory, name)
    if (isExecutable(candidate)) return candidate
  }
  return undefined
}

/**
 * Where the trusted executor may live: the packaged copy next to the built
 * module, or the workspace's cargo output when running from source or vitest.
 */
export function kernelBinaryCandidates(moduleUrl: string): string[] {
  const file = fileURLToPath(moduleUrl)
  const directory = path.dirname(file)
  const windows = process.platform === 'win32'
  const name = windows ? 'familiar-kernel.exe' : 'familiar-kernel'
  const adjacent = path.join(directory, name)
  // An installed plugin must never pick up a kernel from the enclosing directory.
  if (!file.endsWith('.ts')) return [adjacent]
  const targetDir = (windows ? process.env.CARGO_TARGET_DIR : undefined) ?? 'target'
  const debug = path.resolve(directory, '../../../..', targetDir, 'debug', name)
  return windows ? [debug] : [adjacent, debug]
}

export function resolveKernelBinary(moduleUrl: string): string | undefined {
  return kernelBinaryCandidates(moduleUrl).find(isExecutable)
}

function existingLibraries(values: readonly unknown[]): readonly string[] | undefined {
  const libraries = new Set<string>()
  for (const value of values) {
    if (typeof value !== 'string' || !value.startsWith('/') || value === '/') return undefined
    try {
      if (!statSync(value).isFile()) return undefined
      realpathSync(value)
    } catch {
      return undefined
    }
    libraries.add(value)
  }
  return [...libraries].toSorted()
}

/** Ask ldd for the exact shared files this trusted binary's loader opens. */
export function inspectLibraries(binary: string, searchPath: string): LibraryResolution {
  const ldd = findExecutable('ldd', searchPath)
  if (ldd === undefined)
    return { ok: false, reason: 'ldd is not available on PATH to resolve kernel libraries' }
  const result = spawnSync(ldd, [binary], {
    encoding: 'utf8',
    env: { PATH: searchPath, LC_ALL: 'C' },
    timeout: 10_000,
    maxBuffer: 4 * 1024 * 1024,
  })
  if (result.error)
    return { ok: false, reason: `unable to inspect ${binary}: ${result.error.message}` }
  const output = `${result.stdout}\n${result.stderr}`
  if (/not found/iu.test(output))
    return {
      ok: false,
      reason: `familiar-kernel has an unresolved shared library: ${output.trim()}`,
    }
  if (/statically linked|not a dynamic executable/iu.test(output))
    return { ok: true, libraries: [] }
  if (result.status !== 0)
    return {
      ok: false,
      reason: `ldd failed for ${binary}: ${output.trim() || `exit ${result.status}`}`,
    }
  const candidates: string[] = []
  for (const line of output.split('\n')) {
    for (const match of line.matchAll(/(?:^|\s)(\/[^\s]+)/gu)) {
      const candidate = match[1]
      if (candidate !== undefined && candidate !== '/') candidates.push(candidate)
    }
  }
  const libraries = existingLibraries(candidates)
  if (libraries === undefined)
    return { ok: false, reason: `familiar-kernel depends on a missing library: ${output.trim()}` }
  return { ok: true, libraries }
}

/** The package build writes this beside the copied binary. */
function sidecarLibraries(binary: string): LibraryResolution | undefined {
  const file = `${binary}.libs`
  let text: string
  try {
    text = readFileSync(file, 'utf8')
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return undefined
    return { ok: false, reason: `unable to read ${file}: ${describe(error)}` }
  }
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    return { ok: false, reason: `invalid library list: ${file}` }
  }
  if (!Array.isArray(raw)) return { ok: false, reason: `invalid library list: ${file}` }
  const libraries = existingLibraries(raw)
  if (libraries === undefined)
    return { ok: false, reason: `library list names a missing library: ${file}` }
  return { ok: true, libraries }
}

/**
 * The bubblewrap invocation for one worker: an empty root carrying only the
 * trusted executor and the shared libraries its loader needs, plus virtual
 * /dev and /tmp (and a private /proc only on the legacy profile). No host
 * directory, network namespace, capability, or inherited environment is available.
 */
export function bwrapArguments(
  binary: string,
  libraries: readonly string[],
  memoryBytes: number,
): string[] {
  const args = [
    '--unshare-all',
    '--unshare-user',
    '--new-session',
    '--die-with-parent',
    '--cap-drop',
    'ALL',
    '--clearenv',
    '--dev',
    '/dev',
    '--tmpfs',
    '/tmp',
    '--setenv',
    'FAMILIAR_MEMORY_BYTES',
    String(memoryBytes),
  ]
  // x86_64 requires executor seccomp instead of a writable namespace sysctl.
  // Do not mount a guest /proc on that profile.
  if (!REQUIRE_GUEST_SECCOMP) args.push('--disable-userns', '--proc', '/proc')
  for (const library of libraries) {
    const source = realpathSync(library)
    args.push('--ro-bind', source, library)
  }
  args.push('--ro-bind', realpathSync(binary), '/kernel', '--chdir', '/tmp', '--', '/kernel')
  return args
}

/** Whether this host can run or schedule the stdio-isolated x86_64 executor. */
export function supportsStdioIsolation(): boolean {
  return process.platform === 'linux' && process.arch === 'x64'
}

/** Arguments for the local stdio executor; external workers have no local parent PID. */
export function stdioArguments(memoryBytes: number): string[] {
  return [
    '--stdio-isolated',
    '--memory-bytes',
    String(memoryBytes),
    '--parent-pid',
    String(process.pid),
  ]
}

function externalEnvironment(stateDir: string): Readonly<Record<string, string>> {
  // Keep CLI state away from the host home while still giving kubectl/docker a
  // writable config/cache directory; never inherit the process environment.
  return { HOME: kernelCliHome(stateDir) }
}

/**
 * Resolve every host precondition synchronously. Anything missing refuses the
 * launch; there is no fallback that runs the executor outside bubblewrap.
 */
export function resolveIsolation(
  memoryBytes: number,
  moduleUrl: string = import.meta.url,
  searchPath: string = process.env.PATH ?? '',
): IsolationResolution {
  if (process.platform !== 'linux')
    return { ok: false, reason: `Code Mode execution requires Linux (host is ${process.platform})` }
  const bwrap = findExecutable('bwrap', searchPath)
  if (bwrap === undefined)
    return { ok: false, reason: 'bubblewrap (bwrap) is not available on PATH' }
  const binary = resolveKernelBinary(moduleUrl)
  if (binary === undefined)
    return {
      ok: false,
      reason: `familiar-kernel is missing; expected one of: ${kernelBinaryCandidates(moduleUrl).join(', ')}`,
    }
  let identity: string
  try {
    const stat = statSync(binary)
    identity = `${binary}\0${searchPath}\0${stat.mtimeMs}\0${stat.size}`
  } catch (error) {
    return { ok: false, reason: `unable to inspect ${binary}: ${describe(error)}` }
  }
  const cached = resolutions.get(identity)
  if (cached !== undefined)
    return {
      ok: true,
      launch: {
        command: cached.command,
        args: bwrapArguments(binary, cached.libraries, memoryBytes),
        env: {},
        isolation: 'namespace',
      },
    }
  const libraries = sidecarLibraries(binary) ?? inspectLibraries(binary, searchPath)
  if (!libraries.ok) return libraries
  const runtime: ResolvedRuntime = { command: bwrap, libraries: libraries.libraries }
  if (resolutions.size >= 16) resolutions.clear()
  resolutions.set(identity, runtime)
  return {
    ok: true,
    launch: {
      command: runtime.command,
      args: bwrapArguments(binary, runtime.libraries, memoryBytes),
      env: {},
      isolation: 'namespace',
    },
  }
}

function resolveStdioLaunch(memoryBytes: number, moduleUrl: string): IsolationResolution {
  if (!supportsStdioIsolation())
    return {
      ok: false,
      reason: `Code Mode stdio isolation requires Linux x86_64 (host is ${process.platform}-${process.arch})`,
    }
  const binary = resolveKernelBinary(moduleUrl)
  if (binary === undefined)
    return {
      ok: false,
      reason: `familiar-kernel is missing; expected one of: ${kernelBinaryCandidates(moduleUrl).join(', ')}`,
    }
  return {
    ok: true,
    launch: {
      command: binary,
      args: stdioArguments(memoryBytes),
      env: {},
      isolation: 'stdio',
    },
  }
}

const APP_CONTAINER_REAP_FAILURE = 'unable to reap pending AppContainer resources'
const REAPER_DIAGNOSTIC_LIMIT = 4096

function reaperFailure(detail?: string): KernelCleanupOutcome {
  return detail === undefined
    ? { confirmed: false, reason: APP_CONTAINER_REAP_FAILURE }
    : {
        confirmed: false,
        reason: APP_CONTAINER_REAP_FAILURE,
        diagnostic: detail.slice(-REAPER_DIAGNOSTIC_LIMIT),
      }
}

/**
 * Remove only unlocked pending AppContainer resources. The native supervisor
 * owns the pending-resource markers; this command is its one recovery entry.
 */
function appContainerCleanup(
  command: string,
  cwd: string,
  env: Readonly<Record<string, string>>,
): KernelCleanupHandle {
  const args = ['--reap-appcontainers']
  return {
    confirmSync() {
      const result = spawnSync(command, args, {
        cwd,
        env,
        windowsHide: true,
        stdio: ['ignore', 'ignore', 'pipe'],
        encoding: 'utf8',
        timeout: KERNEL_CLEANUP_TIMEOUT_MS,
        killSignal: 'SIGKILL',
        maxBuffer: 64 * 1024,
      })
      if (result.error !== undefined) return reaperFailure(result.error.message)
      if (result.status !== 0)
        return reaperFailure(
          result.stderr.trim() ||
            `AppContainer reaper exited with code ${result.status ?? 'unknown'}`,
        )
      return { confirmed: true }
    },
    confirm() {
      const { promise, resolve } = Promise.withResolvers<KernelCleanupOutcome>()
      let settled = false
      let timer: NodeJS.Timeout | undefined
      let stderr = ''
      const finish = (outcome: KernelCleanupOutcome) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(outcome)
      }
      let child: ChildProcess
      try {
        child = spawn(command, args, {
          cwd,
          env,
          windowsHide: true,
          stdio: ['ignore', 'ignore', 'pipe'],
        })
      } catch (error) {
        finish(reaperFailure(describe(error)))
        return promise
      }
      timer = setTimeout(() => {
        child.kill('SIGKILL')
        finish(reaperFailure('AppContainer resource reaper timed out'))
      }, KERNEL_CLEANUP_TIMEOUT_MS)
      child.stderr?.on('data', (chunk: Buffer) => {
        stderr = `${stderr}${chunk.toString('utf8')}`.slice(-REAPER_DIAGNOSTIC_LIMIT)
      })
      child.on('error', (error: Error) => {
        finish(reaperFailure(error.message))
      })
      child.on('close', (code: number | null, signal: NodeJS.Signals | null) => {
        if (code === 0) finish({ confirmed: true })
        else
          finish(
            reaperFailure(
              stderr.trim() ||
                `AppContainer reaper exited with ${signal ?? `code ${code ?? 'unknown'}`}`,
            ),
          )
      })
      return promise
    },
  }
}

function resolveAppContainerLaunch(memoryBytes: number, moduleUrl: string): IsolationResolution {
  if (process.arch !== 'x64')
    return {
      ok: false,
      reason: `Code Mode AppContainer isolation requires Windows x86_64 (host is win32-${process.arch})`,
    }
  const binary = resolveKernelBinary(moduleUrl)
  if (binary === undefined)
    return {
      ok: false,
      reason: `familiar-kernel.exe is missing; expected ${kernelBinaryCandidates(moduleUrl).join(', ')}`,
    }
  const cwd = path.dirname(binary)
  const env: Readonly<Record<string, string>> = {}
  return {
    ok: true,
    launch: {
      command: binary,
      args: ['--appcontainer', '--memory-bytes', String(memoryBytes)],
      cwd,
      env,
      isolation: 'appcontainer',
      cleanup: appContainerCleanup(binary, cwd, env),
    },
  }
}

function resolveExternalScheduler(
  backend: KernelScheduler['backend'],
  stateDir: string | undefined,
  searchPath: string,
): KernelScheduler {
  if (stateDir === undefined)
    throw new KernelSweepError(
      `Code Mode ${backend.kind} scheduling requires a kernel state directory`,
    )
  const cli = backend.kind === 'docker' ? 'docker' : 'kubectl'
  const command = findExecutable(cli, searchPath)
  if (command === undefined)
    throw new KernelSweepError(
      `${cli} CLI is not available on PATH for codeMode.backend: ${backend.kind}`,
    )
  return { backend, command, env: externalEnvironment(stateDir), stateDir }
}

/** Resolve the configured local, Docker or Kubernetes executor plan. */
export function resolveKernelLaunch(
  settings: KernelSettings,
  identity: KernelIdentity,
  memoryBytes: number,
  moduleUrl: string = import.meta.url,
  searchPath: string = process.env.PATH ?? '',
): LaunchPlanResolution {
  const backend = settings.backend
  if (backend.kind === 'local') {
    if (settings.isolation === 'stdio') return resolveStdioLaunch(memoryBytes, moduleUrl)
    if (process.platform === 'win32') return resolveAppContainerLaunch(memoryBytes, moduleUrl)
    return resolveIsolation(memoryBytes, moduleUrl, searchPath)
  }
  if (!supportsStdioIsolation())
    return {
      ok: false,
      reason: `Code Mode stdio isolation requires Linux x86_64 (host is ${process.platform}-${process.arch})`,
    }
  if (identity.deployment !== backend.deployment)
    return {
      ok: false,
      reason: 'Code Mode kernel identity does not match the configured deployment',
    }
  let scheduler: KernelScheduler
  try {
    scheduler = resolveExternalScheduler(backend, settings.stateDir, searchPath)
  } catch (error) {
    if (!(error instanceof KernelSweepError)) throw error
    return { ok: false, reason: error.message }
  }
  return {
    ok: true,
    launch: {
      command: scheduler.command,
      env: scheduler.env,
      isolation: 'stdio',
      cleanup: new KernelCleanup(scheduler, identity, memoryBytes),
    },
  }
}

export async function acquireKernelLaunch(
  launch: KernelLaunchPlan,
  timeoutMs: number,
): Promise<LaunchResolution> {
  if ('args' in launch) return { ok: true, launch }
  const acquired = await launch.cleanup.acquire(timeoutMs)
  return acquired.ok ? { ok: true, launch: { ...launch, args: acquired.args } } : acquired
}

export function acquireKernelLaunchSync(
  launch: KernelLaunchPlan,
  timeoutMs: number,
): LaunchResolution {
  if ('args' in launch) return { ok: true, launch }
  const acquired = launch.cleanup.acquireSync(timeoutMs)
  return acquired.ok ? { ok: true, launch: { ...launch, args: acquired.args } } : acquired
}

export function confirmKernelCleanup(cleanup: KernelCleanupHandle): Promise<KernelCleanupOutcome> {
  return cleanup.confirm()
}

export function confirmKernelCleanupSync(cleanup: KernelCleanupHandle): KernelCleanupOutcome {
  return cleanup.confirmSync()
}

function prepareSweep(settings: KernelSettings, searchPath: string): KernelScheduler | undefined {
  if (settings.backend.kind === 'local') return undefined
  const scheduler = resolveExternalScheduler(settings.backend, settings.stateDir, searchPath)
  try {
    ensureKernelStateDirs(scheduler.stateDir)
  } catch (error) {
    throw new KernelSweepError(
      'unable to prepare kernel reconciliation',
      describe(error).slice(-4096),
    )
  }
  return scheduler
}

/** Remove only resources owned by dead instances on this scheduling endpoint. */
export async function sweepKernelResources(
  settings: KernelSettings,
  deadInstances: ReadonlySet<string>,
  searchPath: string = process.env.PATH ?? '',
): Promise<void> {
  if (deadInstances.size === 0) return
  const scheduler = prepareSweep(settings, searchPath)
  if (scheduler !== undefined) await sweepOrphans(scheduler, deadInstances)
}

/** Synchronous counterpart used before startup can probe and publish Code Mode. */
export function sweepKernelResourcesSync(
  settings: KernelSettings,
  deadInstances: ReadonlySet<string>,
  searchPath: string = process.env.PATH ?? '',
): void {
  if (deadInstances.size === 0) return
  const scheduler = prepareSweep(settings, searchPath)
  if (scheduler !== undefined) sweepOrphansSync(scheduler, deadInstances)
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
