import { spawn, spawnSync } from 'node:child_process'

import type { ChildProcess } from 'node:child_process'

import type { ResolvedDockerBackend, ResolvedKubernetesBackend } from '#dsh-grimoire/kernel/config'
import type { KernelIdentity } from '#dsh-grimoire/kernel/instance'

export const KERNEL_MANAGED_LABEL = 'grimoire.managed'
export const KERNEL_DEPLOYMENT_LABEL = 'grimoire.deployment'
export const KERNEL_INSTANCE_LABEL = 'grimoire.instance'
export const KERNEL_ID_LABEL = 'grimoire.kernel'
export const KERNEL_GENERATION_LABEL = 'grimoire.generation'
export const KERNEL_OWNER_LABEL = 'grimoire.owner'

export function kernelResourceName(kernelId: string): string {
  return `grimoire-kernel-${kernelId}`
}

export function deploymentLabels(deployment: string): Record<string, string> {
  return { [KERNEL_MANAGED_LABEL]: 'true', [KERNEL_DEPLOYMENT_LABEL]: deployment }
}

export function kernelLabels(identity: KernelIdentity): Record<string, string> {
  return {
    ...deploymentLabels(identity.deployment),
    [KERNEL_INSTANCE_LABEL]: identity.instanceId,
    [KERNEL_ID_LABEL]: identity.kernelId,
    [KERNEL_GENERATION_LABEL]: String(identity.generation),
    [KERNEL_OWNER_LABEL]: identity.ownerTag,
  }
}

/**
 * Docker scheduling plan for one persistent Kernel. The image supplies its
 * entrypoint and unprivileged UID; this plan only adds the stdio executor
 * arguments, isolation flags and resource limits. No host path, engine socket
 * or inherited environment is mounted into the guest.
 */
export function dockerCreateArgs(
  backend: ResolvedDockerBackend,
  identity: KernelIdentity,
  memoryBytes: number,
): string[] {
  const name = kernelResourceName(identity.kernelId)
  const labels = kernelLabels(identity)
  const labelArgs = Object.entries(labels).flatMap(([key, value]) => ['--label', `${key}=${value}`])
  return [
    '--host',
    backend.host,
    'create',
    '--interactive',
    '--rm',
    '--name',
    name,
    ...labelArgs,
    '--network',
    'none',
    '--read-only',
    '--cap-drop',
    'ALL',
    '--security-opt',
    'no-new-privileges:true',
    '--pull',
    'never',
    '--memory',
    String(memoryBytes),
    '--memory-swap',
    String(memoryBytes),
    '--pids-limit',
    String(backend.pidsLimit),
    '--cpus',
    String(backend.cpus),
    '--tmpfs',
    '/tmp:rw,noexec,nosuid,nodev,size=16m',
    backend.image,
    '--stdio-isolated',
    '--memory-bytes',
    String(memoryBytes),
  ]
}

export function dockerStartArgs(backend: ResolvedDockerBackend, id: string): string[] {
  return ['--host', backend.host, 'start', '--attach', '--interactive', id]
}

const LABEL_KEYS = [
  KERNEL_MANAGED_LABEL,
  KERNEL_DEPLOYMENT_LABEL,
  KERNEL_INSTANCE_LABEL,
  KERNEL_ID_LABEL,
  KERNEL_GENERATION_LABEL,
  KERNEL_OWNER_LABEL,
] as const

const DOCKER_RESOURCE_FORMAT = [
  '{{.ID}}',
  '{{.Names}}',
  ...LABEL_KEYS.map((key) => `{{.Label "${key}"}}`),
].join('|')

export function dockerListArgs(
  backend: ResolvedDockerBackend,
  labels: Readonly<Record<string, string>>,
): string[] {
  return [
    '--host',
    backend.host,
    'ps',
    '--all',
    '--no-trunc',
    ...Object.entries(labels).flatMap(([key, value]) => ['--filter', `label=${key}=${value}`]),
    '--format',
    DOCKER_RESOURCE_FORMAT,
  ]
}

export function dockerListIdArgs(backend: ResolvedDockerBackend, id: string): string[] {
  return [
    '--host',
    backend.host,
    'ps',
    '--all',
    '--no-trunc',
    '--filter',
    `id=${id}`,
    '--format',
    '{{.ID}}',
  ]
}

export function dockerRemoveArgs(backend: ResolvedDockerBackend, id: string): string[] {
  return ['--host', backend.host, 'rm', '--force', id]
}

export interface DockerResource {
  readonly kind: 'docker'
  readonly id: string
  readonly name: string
  readonly labels: Readonly<Record<string, unknown>>
}

export function isDockerId(id: string): boolean {
  return /^[0-9a-f]{64}$/u.test(id)
}

export function parseDockerList(output: string): DockerResource[] {
  const rows: DockerResource[] = []
  for (const line of output.split(/\r?\n/u)) {
    if (line === '') continue
    const [id, name, ...values] = line.split('|')
    if (
      id === undefined ||
      !isDockerId(id) ||
      name === undefined ||
      values.length !== LABEL_KEYS.length
    )
      throw new Error('docker ps returned an invalid container record')
    const labels = Object.fromEntries(LABEL_KEYS.map((key, index) => [key, values[index]]))
    rows.push({ kind: 'docker', id, name, labels })
  }
  return rows
}

function kubernetesBaseArgs(backend: ResolvedKubernetesBackend): string[] {
  return [
    '--kubeconfig',
    backend.kubeconfig,
    '--context',
    backend.context,
    '--namespace',
    backend.namespace,
  ]
}

/** Create the restricted Pod separately so its UID is known before attachment. */
export function kubernetesCreateRequest(
  backend: ResolvedKubernetesBackend,
  identity: KernelIdentity,
  memoryBytes: number,
): CliRequest {
  const name = kernelResourceName(identity.kernelId)
  const memory = String(memoryBytes)
  const cpu = String(backend.cpus)
  const pod = {
    apiVersion: 'v1',
    kind: 'Pod',
    metadata: { name, namespace: backend.namespace, labels: kernelLabels(identity) },
    spec: {
      restartPolicy: 'Never',
      automountServiceAccountToken: false,
      enableServiceLinks: false,
      hostNetwork: false,
      containers: [
        {
          name,
          image: backend.image,
          imagePullPolicy: 'Never',
          stdin: true,
          stdinOnce: true,
          args: ['--stdio-isolated', '--memory-bytes', memory],
          resources: {
            limits: { memory, cpu },
            requests: { memory, cpu },
          },
          securityContext: {
            allowPrivilegeEscalation: false,
            readOnlyRootFilesystem: true,
            runAsNonRoot: true,
            capabilities: { drop: ['ALL'] },
            seccompProfile: { type: 'RuntimeDefault' },
          },
          volumeMounts: [{ name: 'tmp', mountPath: '/tmp' }],
        },
      ],
      volumes: [{ name: 'tmp', emptyDir: { medium: 'Memory', sizeLimit: '16Mi' } }],
    },
  }
  return {
    args: [...kubernetesBaseArgs(backend), 'create', '-f', '-', '-o', 'json'],
    input: JSON.stringify(pod),
  }
}

export function kubernetesAttachArgs(backend: ResolvedKubernetesBackend, name: string): string[] {
  return [...kubernetesBaseArgs(backend), 'attach', `pod/${name}`, '--stdin', '--quiet']
}

export function kubernetesWaitArgs(
  backend: ResolvedKubernetesBackend,
  name: string,
  condition: 'Ready' | 'delete',
  timeoutMs: number,
): string[] {
  return [
    ...kubernetesBaseArgs(backend),
    'wait',
    `pod/${name}`,
    `--for=${condition === 'Ready' ? 'condition=Ready' : 'delete'}`,
    `--timeout=${timeoutMs}ms`,
    ...(condition === 'Ready' ? ['-o', 'json'] : []),
  ]
}

export function kubernetesDeleteRequest(
  backend: ResolvedKubernetesBackend,
  pod: KubernetesResource,
): CliRequest {
  return {
    args: [
      ...kubernetesBaseArgs(backend),
      'delete',
      '--raw',
      `/api/v1/namespaces/${backend.namespace}/pods/${encodeURIComponent(pod.name)}`,
      '-f',
      '-',
    ],
    input: JSON.stringify({
      apiVersion: 'v1',
      kind: 'DeleteOptions',
      // A busy guest may ignore EOF. Leave time inside the cleanup budget
      // for kubelet termination and an observed deletion; never force-delete.
      gracePeriodSeconds: 2,
      preconditions: { uid: pod.uid },
    }),
  }
}

export function kubernetesGetArgs(backend: ResolvedKubernetesBackend, name: string): string[] {
  return [
    ...kubernetesBaseArgs(backend),
    'get',
    `pod/${name}`,
    '--ignore-not-found=true',
    '-o',
    'json',
  ]
}

export function kubernetesListArgs(
  backend: ResolvedKubernetesBackend,
  labels: Readonly<Record<string, string>>,
): string[] {
  return [
    ...kubernetesBaseArgs(backend),
    'get',
    'pods',
    '-l',
    Object.entries(labels)
      .map(([key, value]) => `${key}=${value}`)
      .join(','),
    '-o',
    'json',
  ]
}

export interface KubernetesResource {
  readonly kind: 'kubernetes'
  readonly name: string
  readonly uid: string
  readonly namespace: string
  readonly labels: Readonly<Record<string, unknown>>
}

function parsePod(value: unknown): KubernetesResource {
  if (typeof value !== 'object' || value === null || !('metadata' in value))
    throw new Error('kubectl returned a Pod without metadata')
  const { metadata } = value
  if (
    typeof metadata !== 'object' ||
    metadata === null ||
    !('name' in metadata) ||
    !('namespace' in metadata) ||
    !('uid' in metadata)
  )
    throw new Error('kubectl returned a Pod without resource identity')
  const { name, namespace, uid } = metadata
  if (
    typeof name !== 'string' ||
    name.length === 0 ||
    typeof namespace !== 'string' ||
    namespace.length === 0 ||
    typeof uid !== 'string' ||
    uid.length === 0
  )
    throw new Error('kubectl returned a Pod without resource identity')
  const raw = 'labels' in metadata ? metadata.labels : undefined
  const labels: Record<string, unknown> = {}
  if (typeof raw === 'object' && raw !== null) {
    for (const key of LABEL_KEYS) labels[key] = Reflect.get(raw, key)
  }
  return { kind: 'kubernetes', name, namespace, uid, labels }
}

export function parseKubernetesPod(output: string): KubernetesResource {
  return parsePod(JSON.parse(output))
}

export function parseKubernetesPodList(output: string): KubernetesResource[] {
  const raw: unknown = JSON.parse(output)
  if (typeof raw !== 'object' || raw === null || !('items' in raw) || !Array.isArray(raw.items))
    throw new Error('kubectl Pod list has no items array')
  return raw.items.map(parsePod)
}

export interface CliRequest {
  readonly args: readonly string[]
  readonly input?: string
}

export interface CliResult {
  readonly started: boolean
  readonly status: number | null
  readonly stdout: string
  readonly stderr: string
  readonly error?: string
}

interface CliOptions {
  readonly env: Readonly<Record<string, string>>
  readonly timeoutMs: number
}

const MAX_CLI_OUTPUT_BYTES = 1024 * 1024

export function runCliSync(command: string, request: CliRequest, options: CliOptions): CliResult {
  const result = spawnSync(command, request.args, {
    cwd: '/',
    env: options.env,
    stdio: [request.input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
    ...(request.input === undefined ? {} : { input: request.input }),
    encoding: 'utf8',
    timeout: options.timeoutMs,
    killSignal: 'SIGKILL',
    maxBuffer: MAX_CLI_OUTPUT_BYTES,
  })
  return {
    started: result.pid > 0,
    status: result.status,
    stdout: typeof result.stdout === 'string' ? result.stdout : '',
    stderr: typeof result.stderr === 'string' ? result.stderr : '',
    ...(result.error === undefined ? {} : { error: result.error.message }),
  }
}

export function runCliAsync(
  command: string,
  request: CliRequest,
  options: CliOptions,
): Promise<CliResult> {
  let child: ChildProcess
  try {
    child = spawn(command, request.args, {
      cwd: '/',
      env: options.env,
      stdio: [request.input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
      detached: true,
    })
  } catch (error) {
    return Promise.resolve({
      started: false,
      status: null,
      stdout: '',
      stderr: '',
      error: String(error),
    })
  }
  const { promise, resolve } = Promise.withResolvers<CliResult>()
  let stdout = ''
  let stdoutBytes = 0
  let stderr = ''
  let stderrBytes = 0
  let settled = false
  const finish = (status: number | null, error?: string): void => {
    if (settled) return
    settled = true
    clearTimeout(timer)
    resolve({
      started: child.pid !== undefined,
      status,
      stdout,
      stderr,
      ...(error === undefined ? {} : { error }),
    })
  }
  const abort = (reason: string): void => {
    if (settled) return
    try {
      if (child.pid !== undefined) process.kill(-child.pid, 'SIGKILL')
    } catch {
      // The CLI process group may already have exited.
    }
    finish(null, reason)
  }
  const timer = setTimeout(() => abort('scheduler command timed out'), options.timeoutMs)
  child.stdout?.setEncoding('utf8').on('data', (chunk: string) => {
    if (settled) return
    stdoutBytes += Buffer.byteLength(chunk)
    if (stdoutBytes > MAX_CLI_OUTPUT_BYTES) abort('scheduler stdout exceeded the output limit')
    else stdout += chunk
  })
  child.stderr?.setEncoding('utf8').on('data', (chunk: string) => {
    if (settled) return
    stderrBytes += Buffer.byteLength(chunk)
    if (stderrBytes > MAX_CLI_OUTPUT_BYTES) abort('scheduler stderr exceeded the output limit')
    else stderr += chunk
  })
  child.on('error', (error: Error) => finish(null, error.message))
  child.on('close', (code: number | null) => finish(code))
  if (request.input !== undefined) {
    // A CLI can reject before reading its input; its exit is the receipt.
    child.stdin?.on('error', () => undefined)
    child.stdin?.end(request.input)
  }
  return promise
}
