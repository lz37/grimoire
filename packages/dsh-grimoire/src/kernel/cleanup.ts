import { mkdirSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs'
import path from 'node:path'

import { KERNEL_CLEANUP_TIMEOUT_MS } from '#dsh-grimoire/kernel/config'
import {
  deploymentLabels,
  dockerCreateArgs,
  dockerListArgs,
  dockerListIdArgs,
  dockerRemoveArgs,
  dockerStartArgs,
  isDockerId,
  KERNEL_GENERATION_LABEL,
  KERNEL_ID_LABEL,
  KERNEL_INSTANCE_LABEL,
  KERNEL_OWNER_LABEL,
  kernelLabels,
  kernelResourceName,
  kubernetesAttachArgs,
  kubernetesCreateRequest,
  kubernetesDeleteRequest,
  kubernetesGetArgs,
  kubernetesListArgs,
  kubernetesWaitArgs,
  parseDockerList,
  parseKubernetesPod,
  parseKubernetesPodList,
  runCliAsync,
  runCliSync,
} from '#dsh-grimoire/kernel/scheduler'

import type { ResolvedDockerBackend, ResolvedKubernetesBackend } from '#dsh-grimoire/kernel/config'
import type { KernelIdentity } from '#dsh-grimoire/kernel/instance'
import type {
  CliRequest,
  CliResult,
  DockerResource,
  KubernetesResource,
} from '#dsh-grimoire/kernel/scheduler'

export interface KernelScheduler {
  readonly backend: ResolvedDockerBackend | ResolvedKubernetesBackend
  readonly command: string
  readonly env: Readonly<Record<string, string>>
  readonly stateDir: string
}

interface SchedulerFailure {
  readonly reason: string
  /** Internal diagnostic; never include in a model reply or loss notice. */
  readonly diagnostic?: string
}

export type KernelCleanupOutcome =
  | { readonly confirmed: true }
  | ({ readonly confirmed: false } & SchedulerFailure)

type AcquisitionOutcome =
  | { readonly ok: true; readonly args: readonly string[] }
  | ({ readonly ok: false } & SchedulerFailure)

type Resource = DockerResource | KubernetesResource
type CliFlow<T> = Generator<CliRequest, T, CliResult>
type Remaining = () => number

const confirmed: KernelCleanupOutcome = { confirmed: true }
const expired: CliResult = {
  started: false,
  status: null,
  stdout: '',
  stderr: '',
  error: 'scheduler deadline expired',
}
const idPattern = /^[0-9a-f]{32}$/u
const pendingPattern = /^([0-9a-f]{32})\.([0-9a-f]{32})$/u
const pendingReason = 'kernel creation has not been confirmed by the scheduler'

export class KernelSweepError extends Error {
  constructor(
    reason: string,
    readonly diagnostic?: string,
  ) {
    super(reason)
  }
}

function failure(reason: string, detail?: string): SchedulerFailure {
  return detail === undefined ? { reason } : { reason, diagnostic: detail.slice(-4096) }
}

function succeeded(result: CliResult): boolean {
  return result.status === 0 && result.error === undefined
}

function cliDiagnostic(result: CliResult): string {
  return (
    result.error ??
    (result.stderr.trim() || `scheduler exited with code ${result.status ?? 'unknown'}`)
  )
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function missingFile(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT'
}

function pendingDir(scheduler: KernelScheduler): string {
  return path.join(scheduler.stateDir, 'pending-creates')
}

function clearFence(file: string): void {
  try {
    unlinkSync(file)
  } catch (error) {
    if (!missingFile(error)) throw error
  }
}

function pendingFor(scheduler: KernelScheduler, deadInstances: ReadonlySet<string>): Set<string> {
  const pending = new Set<string>()
  let entries: string[]
  try {
    entries = readdirSync(pendingDir(scheduler))
  } catch (error) {
    if (!missingFile(error)) throw error
    return pending
  }
  for (const entry of entries) {
    const instanceId = pendingPattern.exec(entry)?.[1]
    if (instanceId !== undefined && deadInstances.has(instanceId)) pending.add(entry)
  }
  return pending
}

function runFlowSync<T>(
  scheduler: KernelScheduler,
  timeoutMs: number,
  sequence: (remaining: Remaining) => CliFlow<T>,
): T {
  const deadline = performance.now() + timeoutMs
  const remaining = () => Math.ceil(deadline - performance.now())
  const flow = sequence(remaining)
  let next = flow.next()
  while (!next.done) {
    const budget = remaining()
    const result =
      budget > 0
        ? runCliSync(scheduler.command, next.value, { env: scheduler.env, timeoutMs: budget })
        : expired
    next = flow.next(result)
  }
  return next.value
}

async function runFlowAsync<T>(
  scheduler: KernelScheduler,
  timeoutMs: number,
  sequence: (remaining: Remaining) => CliFlow<T>,
): Promise<T> {
  const deadline = performance.now() + timeoutMs
  const remaining = () => Math.ceil(deadline - performance.now())
  const flow = sequence(remaining)
  const advance = async (next: IteratorResult<CliRequest, T>): Promise<T> => {
    if (next.done) return next.value
    const budget = remaining()
    const result =
      budget > 0
        ? await runCliAsync(scheduler.command, next.value, {
            env: scheduler.env,
            timeoutMs: budget,
          })
        : expired
    return advance(flow.next(result))
  }
  return advance(flow.next())
}

function matches(
  scheduler: KernelScheduler,
  resource: Resource,
  labels: Readonly<Record<string, string>>,
): boolean {
  if (
    resource.kind === 'kubernetes' &&
    (scheduler.backend.kind !== 'kubernetes' || resource.namespace !== scheduler.backend.namespace)
  )
    return false
  return Object.entries(labels).every(([key, value]) => resource.labels[key] === value)
}

function* listResources(
  scheduler: KernelScheduler,
  labels: Readonly<Record<string, string>>,
): CliFlow<{ readonly rows: readonly Resource[] } | SchedulerFailure> {
  const { backend } = scheduler
  const listed = yield {
    args:
      backend.kind === 'docker'
        ? dockerListArgs(backend, labels)
        : kubernetesListArgs(backend, labels),
  }
  if (!succeeded(listed)) return failure('unable to list kernel resources', cliDiagnostic(listed))
  try {
    return {
      rows:
        backend.kind === 'docker'
          ? parseDockerList(listed.stdout)
          : parseKubernetesPodList(listed.stdout),
    }
  } catch (error) {
    return failure('scheduler returned an invalid kernel resource list', describe(error))
  }
}

function* podPresence(
  backend: ResolvedKubernetesBackend,
  resource: KubernetesResource,
): CliFlow<'present' | 'absent' | SchedulerFailure> {
  const current = yield { args: kubernetesGetArgs(backend, resource.name) }
  if (!succeeded(current))
    return failure('unable to confirm kernel Pod removal', cliDiagnostic(current))
  if (current.stdout.trim() === '') return 'absent'
  try {
    const pod = parseKubernetesPod(current.stdout)
    if (pod.name !== resource.name || pod.namespace !== resource.namespace)
      return failure('scheduler reported an unexpected kernel Pod')
    return pod.uid === resource.uid ? 'present' : 'absent'
  } catch (error) {
    return failure('scheduler returned an invalid kernel Pod', describe(error))
  }
}

function* removeResource(
  scheduler: KernelScheduler,
  resource: Resource,
  remaining: Remaining,
): CliFlow<KernelCleanupOutcome> {
  const { backend } = scheduler
  if (backend.kind === 'docker' && resource.kind === 'docker') {
    const removed = yield { args: dockerRemoveArgs(backend, resource.id) }
    if (succeeded(removed)) return confirmed
    // Only a successful lookup for the full ID proves absence after a failed rm.
    const current = yield { args: dockerListIdArgs(backend, resource.id) }
    if (succeeded(current) && current.stdout.trim() === '') return confirmed
    return {
      confirmed: false,
      ...failure('unable to remove kernel container', cliDiagnostic(removed)),
    }
  }
  if (backend.kind !== 'kubernetes' || resource.kind !== 'kubernetes')
    throw new Error('kernel resource and scheduler kind do not match')
  const removed = yield kubernetesDeleteRequest(backend, resource)
  // An exact scoped GET distinguishes an uncertain transport failure from a
  // UID conflict or ordinary disappearance without deleting a successor.
  const presence = yield* podPresence(backend, resource)
  if (presence === 'absent') return confirmed
  if (presence !== 'present') return { confirmed: false, ...presence }
  if (!succeeded(removed))
    return { confirmed: false, ...failure('unable to remove kernel Pod', cliDiagnostic(removed)) }
  // A successful DELETE may only start termination. Leave time to recheck
  // the UID in case the name changed hands before the read-only wait started.
  const waitMs = remaining() - 1_000
  if (waitMs <= 0) return { confirmed: false, reason: 'kernel Pod termination is pending' }
  const waited = yield { args: kubernetesWaitArgs(backend, resource.name, 'delete', waitMs) }
  if (succeeded(waited)) return confirmed
  const afterWait = yield* podPresence(backend, resource)
  if (afterWait === 'absent') return confirmed
  return {
    confirmed: false,
    ...failure('kernel Pod removal was not confirmed', cliDiagnostic(waited)),
  }
}

function refusedCreate(backend: KernelScheduler['backend'], result: CliResult): boolean {
  if (!result.started) return true
  if (result.error !== undefined || result.status === null) return false
  // Only actual request rejections are conclusive. A timeout, broken stream,
  // or generic CLI failure may hide a committed create.
  return backend.kind === 'kubernetes'
    ? /^Error from server \((?:AlreadyExists|BadRequest|Forbidden|Invalid|Unauthorized|TooManyRequests)\):/u.test(
        result.stderr,
      )
    : /^Error response from daemon: (?:No such image:|Conflict\. The container name |authorization denied by plugin )/u.test(
        result.stderr,
      )
}

/** Owns one create attempt, its durable pending fence and its immutable receipt. */
export class KernelCleanup {
  readonly #create: CliRequest
  readonly #file: string
  readonly #labels: Readonly<Record<string, string>>
  readonly #name: string
  readonly #scheduler: KernelScheduler
  #state: 'unused' | 'pending' | 'absent' | Resource = 'unused'
  #fenced = false
  #acquiring?: Promise<AcquisitionOutcome>
  #reaping?: Promise<KernelCleanupOutcome>

  constructor(scheduler: KernelScheduler, identity: KernelIdentity, memoryBytes: number) {
    this.#scheduler = scheduler
    this.#file = path.join(pendingDir(scheduler), `${identity.instanceId}.${identity.kernelId}`)
    this.#labels = kernelLabels(identity)
    this.#name = kernelResourceName(identity.kernelId)
    this.#create =
      scheduler.backend.kind === 'docker'
        ? { args: dockerCreateArgs(scheduler.backend, identity, memoryBytes) }
        : kubernetesCreateRequest(scheduler.backend, identity, memoryBytes)
  }

  acquire(timeoutMs: number): Promise<AcquisitionOutcome> {
    this.#acquiring ??= runFlowAsync(this.#scheduler, timeoutMs, (remaining) =>
      this.#acquire(remaining),
    ).finally(() => {
      this.#acquiring = undefined
    })
    return this.#acquiring
  }

  acquireSync(timeoutMs: number): AcquisitionOutcome {
    return runFlowSync(this.#scheduler, timeoutMs, (remaining) => this.#acquire(remaining))
  }

  confirm(): Promise<KernelCleanupOutcome> {
    this.#reaping ??= this.#confirmAsync().finally(() => {
      this.#reaping = undefined
    })
    return this.#reaping
  }

  async #confirmAsync(): Promise<KernelCleanupOutcome> {
    await this.#acquiring
    return runFlowAsync(this.#scheduler, KERNEL_CLEANUP_TIMEOUT_MS, (remaining) =>
      this.#confirm(remaining),
    )
  }

  confirmSync(): KernelCleanupOutcome {
    if (this.#acquiring !== undefined || this.#reaping !== undefined)
      return { confirmed: false, reason: 'kernel scheduling reconciliation is already in progress' }
    return runFlowSync(this.#scheduler, KERNEL_CLEANUP_TIMEOUT_MS, (remaining) =>
      this.#confirm(remaining),
    )
  }

  #settleFence(): void {
    if (!this.#fenced) return
    clearFence(this.#file)
    this.#fenced = false
  }

  *#acquire(remaining: Remaining): CliFlow<AcquisitionOutcome> {
    if (this.#state !== 'unused') throw new Error('kernel create already attempted')
    try {
      mkdirSync(path.dirname(this.#file), { recursive: true, mode: 0o700 })
      writeFileSync(this.#file, '', { flag: 'wx', mode: 0o600 })
      this.#fenced = true
    } catch (error) {
      return { ok: false, ...failure('unable to record pending kernel creation', describe(error)) }
    }
    this.#state = 'pending'
    const request = this.#create
    const result = yield request
    const { backend } = this.#scheduler
    if (!succeeded(result)) {
      if (refusedCreate(backend, result)) {
        this.#state = 'absent'
        try {
          this.#settleFence()
        } catch (error) {
          return {
            ok: false,
            ...failure('unable to settle pending kernel creation', describe(error)),
          }
        }
      }
      return {
        ok: false,
        ...failure('unable to create the scheduled kernel', cliDiagnostic(result)),
      }
    }
    let resource: Resource
    try {
      if (backend.kind === 'docker') {
        const id = result.stdout.trim()
        if (!isDockerId(id)) throw new Error('docker create did not return a full container ID')
        resource = { kind: 'docker', id, name: this.#name, labels: this.#labels }
      } else {
        resource = parseKubernetesPod(result.stdout)
        if (resource.name !== this.#name || !matches(this.#scheduler, resource, this.#labels))
          throw new Error('kubectl create did not return the expected kernel Pod')
      }
    } catch (error) {
      return {
        ok: false,
        ...failure('scheduler returned an invalid kernel creation receipt', describe(error)),
      }
    }
    this.#state = resource
    try {
      // Once visible, the dead-instance sweep can find this object even if the
      // controller exits before attaching to it.
      this.#settleFence()
    } catch (error) {
      return { ok: false, ...failure('unable to settle pending kernel creation', describe(error)) }
    }
    if (backend.kind === 'docker' && resource.kind === 'docker')
      return { ok: true, args: dockerStartArgs(backend, resource.id) }
    if (backend.kind !== 'kubernetes' || resource.kind !== 'kubernetes')
      throw new Error('kernel resource and scheduler kind do not match')
    const ready = yield { args: kubernetesWaitArgs(backend, resource.name, 'Ready', remaining()) }
    if (!succeeded(ready))
      return {
        ok: false,
        ...failure('scheduled kernel Pod did not become ready', cliDiagnostic(ready)),
      }
    try {
      const pod = parseKubernetesPod(ready.stdout)
      if (
        pod.uid !== resource.uid ||
        pod.name !== resource.name ||
        !matches(this.#scheduler, pod, this.#labels)
      )
        return { ok: false, reason: 'scheduled kernel Pod was replaced before attachment' }
    } catch (error) {
      return {
        ok: false,
        ...failure('scheduler returned an invalid kernel readiness receipt', describe(error)),
      }
    }
    return { ok: true, args: kubernetesAttachArgs(backend, resource.name) }
  }

  *#confirm(remaining: Remaining): CliFlow<KernelCleanupOutcome> {
    if (this.#state === 'unused') return confirmed
    if (this.#state === 'pending') {
      const list = yield* listResources(this.#scheduler, this.#labels)
      if (!('rows' in list)) return { confirmed: false, ...list }
      const found = list.rows.find(
        (row) => row.name === this.#name && matches(this.#scheduler, row, this.#labels),
      )
      if (found === undefined) return { confirmed: false, reason: pendingReason }
      this.#state = found
    }
    try {
      // Resolve the journal before deletion, so an interrupted reaper never
      // loses evidence of an observed creation.
      this.#settleFence()
    } catch (error) {
      return {
        confirmed: false,
        ...failure('unable to settle pending kernel creation', describe(error)),
      }
    }
    if (this.#state === 'absent') return confirmed
    const outcome = yield* removeResource(this.#scheduler, this.#state, remaining)
    if (outcome.confirmed) this.#state = 'absent'
    return outcome
  }
}

function* sweep(
  scheduler: KernelScheduler,
  deadInstances: ReadonlySet<string>,
  remaining: Remaining,
): CliFlow<void> {
  const scope = deploymentLabels(scheduler.backend.deployment)
  const list = yield* listResources(scheduler, scope)
  if (!('rows' in list)) throw new KernelSweepError(list.reason, list.diagnostic)
  let pending: Set<string>
  try {
    pending = pendingFor(scheduler, deadInstances)
  } catch (error) {
    throw new KernelSweepError(
      'unable to read pending kernel creations',
      describe(error).slice(-4096),
    )
  }
  let error: KernelSweepError | undefined
  for (const resource of list.rows) {
    const instanceId = resource.labels[KERNEL_INSTANCE_LABEL]
    if (
      typeof instanceId !== 'string' ||
      !deadInstances.has(instanceId) ||
      !matches(scheduler, resource, scope)
    )
      continue
    const kernelId = resource.labels[KERNEL_ID_LABEL]
    const generation = resource.labels[KERNEL_GENERATION_LABEL]
    const owner = resource.labels[KERNEL_OWNER_LABEL]
    if (
      typeof kernelId !== 'string' ||
      !idPattern.test(kernelId) ||
      resource.name !== kernelResourceName(kernelId) ||
      typeof generation !== 'string' ||
      !/^\d+$/u.test(generation) ||
      typeof owner !== 'string' ||
      !/^[0-9a-f]{16}$/u.test(owner)
    ) {
      error ??= new KernelSweepError('scheduler returned an invalid orphan kernel identity')
      continue
    }
    const fence = `${instanceId}.${kernelId}`
    if (pending.delete(fence)) {
      try {
        clearFence(path.join(pendingDir(scheduler), fence))
      } catch (cause) {
        error ??= new KernelSweepError(
          'unable to settle pending kernel creation',
          describe(cause).slice(-4096),
        )
        continue
      }
    }
    const outcome = yield* removeResource(scheduler, resource, remaining)
    if (!outcome.confirmed) error ??= new KernelSweepError(outcome.reason, outcome.diagnostic)
  }
  if (error !== undefined) throw error
  if (pending.size > 0) throw new KernelSweepError(pendingReason)
}

export function sweepOrphans(
  scheduler: KernelScheduler,
  deadInstances: ReadonlySet<string>,
): Promise<void> {
  return runFlowAsync(scheduler, KERNEL_CLEANUP_TIMEOUT_MS, (remaining) =>
    sweep(scheduler, deadInstances, remaining),
  )
}

export function sweepOrphansSync(
  scheduler: KernelScheduler,
  deadInstances: ReadonlySet<string>,
): void {
  runFlowSync(scheduler, KERNEL_CLEANUP_TIMEOUT_MS, (remaining) =>
    sweep(scheduler, deadInstances, remaining),
  )
}
