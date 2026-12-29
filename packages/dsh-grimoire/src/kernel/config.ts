import path from 'node:path'

export type KernelBackendKind = 'local' | 'docker' | 'kubernetes'
export type KernelIsolationKind = 'namespace' | 'stdio'

export interface DockerKernelConfig {
  readonly host?: string
  readonly image?: string
  readonly cpus?: number
  readonly pidsLimit?: number
}

export interface KubernetesKernelConfig {
  readonly kubeconfig?: string
  readonly context?: string
  readonly namespace?: string
  readonly image?: string
  readonly cpus?: number
}

/** Operator-selected Kernel scheduling and isolation, never model arguments. */
export interface CodeModeBackendConfig {
  readonly backend?: KernelBackendKind
  readonly isolation?: KernelIsolationKind
  readonly deployment?: string
  readonly startupTimeoutMs?: number
  readonly docker?: DockerKernelConfig
  readonly kubernetes?: KubernetesKernelConfig
}

export interface ResolvedDockerBackend {
  readonly kind: 'docker'
  readonly isolation: 'stdio'
  readonly host: string
  readonly image: string
  readonly deployment: string
  readonly cpus: number
  readonly pidsLimit: number
}

export interface ResolvedKubernetesBackend {
  readonly kind: 'kubernetes'
  readonly isolation: 'stdio'
  readonly kubeconfig: string
  readonly context: string
  readonly namespace: string
  readonly image: string
  readonly deployment: string
  readonly cpus: number
}

export type ResolvedKernelBackend =
  | { readonly kind: 'local'; readonly isolation: KernelIsolationKind }
  | ResolvedDockerBackend
  | ResolvedKubernetesBackend

export interface KernelSettings {
  readonly backend: ResolvedKernelBackend
  readonly isolation: KernelIsolationKind
  readonly startupTimeoutMs: number
  /** Persistent directory for kernel instance leases and CLI state. */
  readonly stateDir?: string
}

export type KernelSettingsResolution =
  | { readonly ok: true; readonly settings: KernelSettings }
  | { readonly ok: false; readonly reason: string }

export const DEFAULT_KERNEL_CPUS = 1
export const DEFAULT_KERNEL_PIDS_LIMIT = 64
export const DEFAULT_LOCAL_STARTUP_TIMEOUT_MS = 5_000
export const DEFAULT_EXTERNAL_STARTUP_TIMEOUT_MS = 30_000
export const KERNEL_CLEANUP_TIMEOUT_MS = 15_000

export const DEFAULT_KERNEL_SETTINGS: KernelSettings = {
  backend: { kind: 'local', isolation: 'namespace' },
  isolation: 'namespace',
  startupTimeoutMs: DEFAULT_LOCAL_STARTUP_TIMEOUT_MS,
}

const DEPLOYMENT_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9_.-]{0,61}[A-Za-z0-9])?$/u
const IMAGE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/:@-]*$/u
const KUBERNETES_NAMESPACE_PATTERN = /^[a-z0-9](?:[-a-z0-9]{0,61}[a-z0-9])?$/u

function controlFree(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length === 0) return undefined
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index)
    if (code < 0x20 || code === 0x7f) return undefined
  }
  return value
}

function whitespaceFree(value: unknown): string | undefined {
  const text = controlFree(value)
  return text !== undefined && !/\s/u.test(text) ? text : undefined
}

function positiveFinite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 && value <= 1024
}

function positiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

function failure(reason: string): KernelSettingsResolution {
  return { ok: false, reason }
}

/**
 * Resolve the operator's trusted Code Mode scheduling choice. Invalid
 * combinations fail instead of selecting a looser backend or isolation mode.
 */
export function resolveKernelSettings(
  input: CodeModeBackendConfig | undefined,
  options: { readonly stateDir?: string } = {},
): KernelSettingsResolution {
  const backend = input?.backend ?? 'local'
  if (backend !== 'local' && backend !== 'docker' && backend !== 'kubernetes')
    return failure('codeMode.backend must be local, docker or kubernetes')

  const stateDir = options.stateDir
  if (stateDir !== undefined && !path.isAbsolute(stateDir))
    return failure('codeMode state directory must be an absolute path')

  const external = backend !== 'local'
  const requestedIsolation = input?.isolation
  if (external && requestedIsolation === 'namespace')
    return failure(
      `codeMode.backend ${backend} requires codeMode.isolation: stdio (bubblewrap is not used for external executors)`,
    )
  const isolation: KernelIsolationKind = external ? 'stdio' : (requestedIsolation ?? 'namespace')

  if (
    input?.startupTimeoutMs !== undefined &&
    (!positiveInteger(input.startupTimeoutMs) || input.startupTimeoutMs > 2_147_483_647)
  )
    return failure(
      'codeMode.startupTimeoutMs must be a positive integer no greater than 2147483647',
    )
  const startupTimeoutMs =
    input?.startupTimeoutMs ??
    (external ? DEFAULT_EXTERNAL_STARTUP_TIMEOUT_MS : DEFAULT_LOCAL_STARTUP_TIMEOUT_MS)

  if (!external) {
    return {
      ok: true,
      settings: {
        backend: { kind: 'local', isolation },
        isolation,
        startupTimeoutMs,
        ...(stateDir === undefined ? {} : { stateDir }),
      },
    }
  }

  if (stateDir === undefined)
    return failure(`codeMode.backend ${backend} requires a state directory for instance leases`)

  const deployment = input?.deployment
  if (typeof deployment !== 'string' || !DEPLOYMENT_PATTERN.test(deployment))
    return failure(
      'codeMode.deployment is required for external scheduling and must be a label-safe identifier',
    )

  if (backend === 'docker') {
    const docker = input?.docker
    const host = controlFree(docker?.host)
    if (host === undefined || !host.startsWith('unix://'))
      return failure(
        'codeMode.docker.host must be an explicit unix:// socket path; default Docker contexts are not used',
      )
    const socket = host.slice('unix://'.length)
    if (!path.isAbsolute(socket) || socket === '/' || /\s/u.test(socket))
      return failure('codeMode.docker.host must name an absolute unix:// socket path')
    const image = docker?.image
    if (typeof image !== 'string' || !IMAGE_PATTERN.test(image))
      return failure('codeMode.docker.image must be a non-empty image reference')
    const cpus = docker?.cpus ?? DEFAULT_KERNEL_CPUS
    if (!positiveFinite(cpus))
      return failure('codeMode.docker.cpus must be a positive number no greater than 1024')
    const pidsLimit = docker?.pidsLimit ?? DEFAULT_KERNEL_PIDS_LIMIT
    if (!positiveInteger(pidsLimit))
      return failure('codeMode.docker.pidsLimit must be a positive integer')
    return {
      ok: true,
      settings: {
        backend: {
          kind: 'docker',
          isolation: 'stdio',
          host,
          image,
          deployment,
          cpus,
          pidsLimit,
        },
        isolation,
        startupTimeoutMs,
        stateDir,
      },
    }
  }

  const kubernetes = input?.kubernetes
  const kubeconfig = controlFree(kubernetes?.kubeconfig)
  if (kubeconfig === undefined || !path.isAbsolute(kubeconfig))
    return failure('codeMode.kubernetes.kubeconfig must be an explicit absolute file path')
  const context = whitespaceFree(kubernetes?.context)
  if (context === undefined)
    return failure('codeMode.kubernetes.context must be an explicit context name')
  const namespace = kubernetes?.namespace
  if (typeof namespace !== 'string' || !KUBERNETES_NAMESPACE_PATTERN.test(namespace))
    return failure('codeMode.kubernetes.namespace must be an explicit DNS-1123 namespace')
  const image = kubernetes?.image
  if (typeof image !== 'string' || !IMAGE_PATTERN.test(image))
    return failure('codeMode.kubernetes.image must be a non-empty image reference')
  const cpus = kubernetes?.cpus ?? DEFAULT_KERNEL_CPUS
  if (!positiveFinite(cpus))
    return failure('codeMode.kubernetes.cpus must be a positive number no greater than 1024')
  return {
    ok: true,
    settings: {
      backend: {
        kind: 'kubernetes',
        isolation: 'stdio',
        kubeconfig,
        context,
        namespace,
        image,
        deployment,
        cpus,
      },
      isolation,
      startupTimeoutMs,
      stateDir,
    },
  }
}
