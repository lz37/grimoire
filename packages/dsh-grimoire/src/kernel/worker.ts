import { spawn, spawnSync } from 'node:child_process'

import { CoreError, PROGRAM_METHODS } from 'arcanist'

import { DEFAULT_KERNEL_SETTINGS } from '#dsh-grimoire/kernel/config'
import { LineReader, parseFrame, StderrTail } from '#dsh-grimoire/kernel/frames'
import {
  createInstanceLease,
  createKernelIdentity,
  reapInstances,
  schedulingScope,
  supportsKernelInstanceLeases,
} from '#dsh-grimoire/kernel/instance'
import {
  APPCONTAINER_CONFINEMENT_PROOF,
  MAX_MESSAGE_BYTES,
  NAMESPACE_CONFINEMENT_PROOF,
  REQUIRE_GUEST_SECCOMP,
  STDIO_CONFINEMENT_PROOF,
  acquireKernelLaunch,
  acquireKernelLaunchSync,
  confirmKernelCleanup,
  confirmKernelCleanupSync,
  resolveKernelLaunch,
  sweepKernelResourcesSync,
} from '#dsh-grimoire/kernel/platform'

import type { ChildProcess, SpawnSyncReturns } from 'node:child_process'

import type { Json, ProgramRequest } from 'arcanist'

import type { KernelSettings } from '#dsh-grimoire/kernel/config'
import type {
  WireCall,
  WireChunk,
  WireDone,
  WireError,
  WireMethods,
  WireReady,
  WireRelease,
} from '#dsh-grimoire/kernel/frames'
import type { KernelIdentity, KernelInstanceLease } from '#dsh-grimoire/kernel/instance'
import type {
  KernelCleanupHandle,
  KernelLaunch,
  KernelLaunchPlan,
} from '#dsh-grimoire/kernel/platform'

/** Outcome of one guest run, as the trusted host consumes it. */
export interface KernelReply {
  value?: Json
  error?: { code: string; message: string; data?: Json }
  settled?: { value?: Json; error?: WireError; streamed?: boolean }
  streamed?: boolean
  fatal?: boolean
  pending?: number
  failed?: number
  withdrawn?: number
}

interface ActiveRun {
  readonly run: number
  readonly invoke: (request: ProgramRequest) => Promise<Json>
  readonly onChunk?: (text: string) => void
  readonly onSent?: () => void
  readonly drain?: () => number
  readonly signal: AbortSignal
  readonly timer: NodeJS.Timeout
  readonly abort: () => void
  readonly inFlight: Set<number>
  // Replies are consumed FIFO and at most concurrency calls stay issued, so the
  // last concurrency failed ids cover every failed call still in done.pending.
  readonly failures: Set<number>
  withdrawnByHost?: number
  highestId: number
  outer?: WireDone
  pendingIds?: Set<number>
  pendingAtDone?: number
  clean?: boolean
  failedAfterDone: number
  finished: boolean
  readonly resolve: (reply: KernelReply) => void
}

const FRAME_FAILURE = 'Incoming worker message exceeds the 16 MiB frame limit'
const CONFINEMENT_BUDGET_EXPIRED =
  'Run budget expired before required guest confinement was confirmed'
const APPCONTAINER_SHUTDOWN_GRACE_MS = 5_000
const PROBE_OUTPUT_LIMIT = 64 * 1024
const DIAGNOSTIC_LINE_LIMIT = 240

/** The native supervisor exits 0/1 only after confirming its own cleanup. */
function supervisorCleanupConfirmed(code: number | null, signal: NodeJS.Signals | null): boolean {
  return signal === null && (code === 0 || code === 1)
}

function proofFor(isolation: KernelLaunch['isolation']): Buffer | undefined {
  if (isolation === 'stdio') return STDIO_CONFINEMENT_PROOF
  if (isolation === 'appcontainer') return APPCONTAINER_CONFINEMENT_PROOF
  return REQUIRE_GUEST_SECCOMP ? NAMESPACE_CONFINEMENT_PROOF : undefined
}

export interface KernelWorkerOptions {
  readonly settings?: KernelSettings
  readonly identity?: KernelIdentity
}

function describeError(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error)
}

function wireError(error: unknown): WireError {
  if (error instanceof CoreError) {
    return {
      code: error.code,
      message: error.message,
      ...(error.data === undefined ? {} : { data: error.data }),
    }
  }
  if (error instanceof Error) return { code: 'upstream_error', message: error.message }
  return { code: 'upstream_error', message: String(error) }
}

function failure(code: string, message: string, fatal: boolean): KernelReply {
  return { error: { code, message }, fatal, pending: 0, failed: 0 }
}

function exitDescription(code: number | null, signal: string | null, stderr: string): string {
  const status = signal !== null ? `signal ${signal}` : `code ${code ?? 'unknown'}`
  const detail = stderr.trim()
  return detail.length > 0
    ? `Code Mode worker exited unexpectedly (${status}): ${detail}`
    : `Code Mode worker exited unexpectedly (${status})`
}

function validateKernelLimits(memoryBytes: number, concurrency: number): void {
  if (!Number.isSafeInteger(memoryBytes) || memoryBytes < 1)
    throw new RangeError('memoryBytes must be a positive integer')
  if (!Number.isSafeInteger(concurrency) || concurrency < 1)
    throw new RangeError('concurrency must be a positive integer')
}

function initLine(
  methods: WireMethods,
  concurrency: number,
  isolation: KernelLaunch['isolation'],
): string {
  return JSON.stringify({
    kind:
      isolation === 'stdio'
        ? 'stdio_isolated_init'
        : isolation === 'appcontainer' || REQUIRE_GUEST_SECCOMP
          ? 'confined_init'
          : 'init',
    methods,
    concurrency,
  })
}

function probeFailure(
  result: SpawnSyncReturns<string>,
  proof: Buffer | undefined,
): string | undefined {
  const { error, status, signal, stdout, stderr } = result
  const code = error && 'code' in error ? error.code : undefined
  const diagnostic = (reason: string) => {
    const line = stderr?.trim().split(/\r?\n/u, 1)[0]
    return line ? `${reason}: ${line.slice(0, DIAGNOSTIC_LINE_LIMIT)}` : reason
  }
  if (code === 'ETIMEDOUT') return diagnostic('kernel probe timed out')
  if (code === 'ENOBUFS')
    return diagnostic(`kernel probe exceeded the ${PROBE_OUTPUT_LIMIT} byte output limit`)
  if (error && code !== 'EPIPE') return diagnostic(`kernel probe failed to run: ${error.message}`)
  if (signal !== null) return diagnostic(`kernel probe terminated by signal ${signal}`)
  // An early exit can break the init pipe. Prefer its more specific launch diagnostic.
  if (status !== 0) return diagnostic(`kernel probe exited with code ${status ?? 'unknown'}`)
  if (error) return diagnostic(error.message)
  const expected = proof === undefined ? '' : `${proof.toString('utf8')}\n`
  if (stdout !== expected)
    return proof !== undefined
      ? 'kernel probe did not confirm required guest confinement'
      : 'kernel probe returned unexpected output'
  return undefined
}

/**
 * Verify synchronously that this host can launch the configured executor,
 * accept the shared init frame, and exit cleanly on EOF without receiving guest code.
 * Returns undefined when confinement is proven, or a concise reason otherwise.
 */
export function probeKernel(
  memoryBytes: number,
  concurrency: number,
  settings: KernelSettings = DEFAULT_KERNEL_SETTINGS,
): string | undefined {
  validateKernelLimits(memoryBytes, concurrency)
  const backend = settings.backend
  let lease: KernelInstanceLease | undefined
  if (backend.kind !== 'local' && !settings.stateDir)
    return `Code Mode ${backend.kind} scheduling requires a state directory for instance leases`
  if (settings.stateDir && (supportsKernelInstanceLeases() || backend.kind !== 'local')) {
    const deployment = backend.kind === 'local' ? 'local' : backend.deployment
    const scope = schedulingScope(backend)
    try {
      // Reap before probing: a previous instance may hold the last available slot.
      reapInstances(deployment, settings.stateDir, scope, (ids) => {
        if (backend.kind !== 'local') sweepKernelResourcesSync(settings, ids)
      })
      lease = createInstanceLease(deployment, settings.stateDir, scope)
    } catch (error) {
      return `unable to reconcile kernel scheduling: ${describeError(error)}`
    }
  }
  const identity = createKernelIdentity({
    owner: 'probe',
    generation: 0,
    deployment: backend.kind === 'local' ? 'local' : backend.deployment,
    ...(lease === undefined ? {} : { instanceId: lease.instanceId }),
  })
  const isolation = resolveKernelLaunch(settings, identity, memoryBytes)
  if (!isolation.ok) {
    lease?.release()
    return isolation.reason
  }
  const init = initLine(PROGRAM_METHODS, concurrency, isolation.launch.isolation)
  if (Buffer.byteLength(init) > MAX_MESSAGE_BYTES) {
    lease?.release()
    return 'init message exceeds the 16 MiB frame limit'
  }
  const deadline = performance.now() + settings.startupTimeoutMs
  const cleanup = isolation.launch.cleanup
  const appContainer = isolation.launch.isolation === 'appcontainer'
  let reason: string | undefined
  let probe: SpawnSyncReturns<string> | undefined
  try {
    const acquisition = acquireKernelLaunchSync(isolation.launch, settings.startupTimeoutMs)
    const remaining = Math.ceil(deadline - performance.now())
    if (!acquisition.ok) reason = acquisition.diagnostic ?? acquisition.reason
    else if (remaining <= 0) reason = 'kernel probe timed out during scheduling'
    else {
      const { launch } = acquisition
      probe = spawnSync(launch.command, [...launch.args], {
        cwd: launch.cwd ?? '/',
        env: launch.env,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        input: `${init}\n`,
        encoding: 'utf8',
        timeout: remaining,
        killSignal: 'SIGKILL',
        maxBuffer: PROBE_OUTPUT_LIMIT,
      })
      reason = probeFailure(probe, proofFor(launch.isolation))
    }
    if (cleanup) {
      const confirmed =
        probe !== undefined &&
        probe.pid !== 0 &&
        supervisorCleanupConfirmed(probe.status, probe.signal) &&
        (probe.error === undefined || ('code' in probe.error && probe.error.code === 'EPIPE'))
      const needsCleanup = !appContainer || (probe !== undefined && probe.pid !== 0 && !confirmed)
      if (needsCleanup) {
        const retired = confirmKernelCleanupSync(cleanup)
        if (!retired.confirmed) {
          lease?.abandon()
          return `unable to clean up kernel probe: ${retired.reason}`
        }
      }
    }
    lease?.release()
  } catch (error) {
    lease?.abandon()
    return `unable to prepare kernel probe: ${describeError(error)}`
  }
  return reason
}

/**
 * One trusted host-side handle for one isolated familiar-kernel process.
 *
 * Local namespace launches run inside bubblewrap; stdio-isolated, Docker and
 * Kubernetes launches attach directly to the dedicated restricted executor
 * (`--stdio-isolated`) through the same bounded NDJSON frames. On Linux x86_64
 * the executor must confirm its isolation policy before any guest code is sent.
 * Each `run` exchanges frames and forwards calls through the trusted callback.
 */
export class KernelWorker {
  readonly #onExit: (reason: string) => void
  readonly #onRelease?: (handles: readonly number[]) => void
  readonly #concurrency: number
  readonly #cleanup?: KernelCleanupHandle
  readonly #appContainer: boolean = false
  #child?: ChildProcess
  #forceStop?: NodeJS.Timeout
  #cleanupUnconfirmed = false
  #unavailable?: string
  #spawnFailure?: string
  readonly #stderr = new StderrTail()
  readonly #lines = new LineReader(MAX_MESSAGE_BYTES)
  #startup?: {
    readonly timer: NodeJS.Timeout
    readonly proof: Buffer
    run?: { readonly line: string; readonly deadline: number }
  }
  #runSequence = 0
  #active?: ActiveRun
  #dead = false
  #exited = false
  readonly #termination = Promise.withResolvers<boolean>()
  #closed = false
  #suppressExit = false
  #sawMessage = false
  #exitNotified = false

  constructor(
    memoryBytes: number,
    concurrency: number,
    onExit: (reason: string) => void,
    onRelease?: (handles: readonly number[]) => void,
    methods: WireMethods = PROGRAM_METHODS,
    options?: KernelWorkerOptions,
  ) {
    validateKernelLimits(memoryBytes, concurrency)
    this.#onExit = onExit
    this.#onRelease = onRelease
    this.#concurrency = concurrency
    const settings = options?.settings ?? DEFAULT_KERNEL_SETTINGS
    const identity =
      options?.identity ??
      createKernelIdentity({
        owner: 'local',
        generation: 0,
        deployment: settings.backend.kind === 'local' ? 'local' : settings.backend.deployment,
      })

    const isolation = resolveKernelLaunch(settings, identity, memoryBytes)
    if (!isolation.ok) {
      this.#unavailable = isolation.reason
      this.#termination.resolve(true)
      return
    }
    const { launch } = isolation
    this.#cleanup = launch.cleanup
    this.#appContainer = launch.isolation === 'appcontainer'
    const proof = proofFor(launch.isolation)
    if (proof !== undefined) {
      this.#startup = {
        proof,
        timer: setTimeout(() => {
          this.#crash('Timed out waiting for required guest confinement')
        }, settings.startupTimeoutMs),
      }
    }
    if ('args' in launch) this.#launch(launch, methods)
    else void this.#schedule(launch, methods, settings.startupTimeoutMs)
  }

  async #schedule(launch: KernelLaunchPlan, methods: WireMethods, timeout: number): Promise<void> {
    try {
      const acquisition = await acquireKernelLaunch(launch, timeout)
      // A caller may cancel while the server is still processing creation. Wait for
      // that receipt for cleanup, but never attach a withdrawn submission.
      if (!this.#dead && acquisition.ok) {
        this.#launch(acquisition.launch, methods)
        return
      }
      if (!acquisition.ok) {
        process.stderr.write(
          `grimoire: Kernel scheduling failed: ${acquisition.diagnostic ?? acquisition.reason}\n`,
        )
        this.#crash('External executor could not be scheduled')
      }
    } catch {
      this.#crash('External executor scheduling failed')
    }
    this.#termination.resolve(this.reconcile())
  }

  #launch(launch: KernelLaunch, methods: WireMethods): void {
    let child: ChildProcess
    try {
      child = spawn(launch.command, [...launch.args], {
        cwd: launch.cwd ?? '/',
        env: launch.env,
        stdio: ['pipe', 'pipe', 'pipe'],
        detached: !this.#appContainer,
        windowsHide: true,
      })
    } catch (error) {
      this.#crash(
        this.#cleanup && !this.#appContainer
          ? 'External executor attach failed'
          : describeError(error),
      )
      this.#termination.resolve(this.reconcile())
      return
    }
    this.#child = child
    this.#attach(child)

    const init = initLine(methods, this.#concurrency, launch.isolation)
    const rejected = this.#sendLine(init)
    if (rejected !== undefined) {
      this.#crash(rejected)
    }
  }

  /**
   * Run one TypeScript body in the persistent Kernel. The returned promise
   * settles with the guest's outer reply after the worker acknowledges cleanup
   * and any issued callbacks have settled, or promptly with a fatal reply when
   * the worker dies, times out, or is aborted.
   */
  async run(
    code: string,
    timeout: number,
    signal: AbortSignal,
    invoke: (request: ProgramRequest) => Promise<Json>,
    drain?: () => number,
    onChunk?: (text: string) => void,
    methods?: WireMethods,
    onSent?: () => void,
  ): Promise<KernelReply> {
    if (typeof code !== 'string') throw new TypeError('code must be a string')
    if (typeof timeout !== 'number' || !Number.isFinite(timeout) || timeout < 1)
      throw new RangeError('timeout must be a positive number of milliseconds')
    if (!Number.isSafeInteger(Math.floor(timeout)))
      throw new RangeError('timeout must be a finite millisecond budget')
    const timeoutMs = Math.max(1, Math.floor(timeout))

    if (this.#closed) return failure('cancelled', 'Code Mode worker is closed', true)
    if (this.#unavailable !== undefined)
      return failure('code_mode_unavailable', this.#unavailable, true)
    if (this.#spawnFailure !== undefined)
      return failure(
        'code_mode_unavailable',
        `Code Mode isolation unavailable: ${this.#spawnFailure}`,
        true,
      )
    if (this.#dead || this.#exited)
      return failure(
        'code_mode_crash',
        this.#exitReason() ?? 'Code Mode worker is not running',
        true,
      )
    if (this.#active !== undefined)
      throw new Error('KernelWorker.run does not allow overlapping runs')
    if (signal.aborted) {
      this.#dead = true
      this.#suppressExit = true
      this.#killChild()
      return failure('cancelled', 'Code Mode run aborted', true)
    }

    const run = ++this.#runSequence
    const line = JSON.stringify({
      kind: 'run',
      run,
      code,
      timeout: timeoutMs,
      ...(methods === undefined ? {} : { methods }),
    })
    if (Buffer.byteLength(line) > MAX_MESSAGE_BYTES)
      return failure('bad_frame', 'Run message exceeds the 16 MiB frame limit', false)

    const { promise, resolve } = Promise.withResolvers<KernelReply>()
    const startup = this.#startup
    if (startup !== undefined) startup.run = { line, deadline: performance.now() + timeoutMs }
    let active: ActiveRun
    const timer = setTimeout(
      () => {
        if (this.#startup !== undefined) this.#crash(CONFINEMENT_BUDGET_EXPIRED)
        else this.#fail(active, 'Code Mode script timed out', true, true, 'code_mode_timeout')
      },
      Math.min(timeoutMs, 2_147_483_647),
    )
    active = {
      run,
      invoke,
      onSent,
      onChunk,
      drain,
      signal,
      timer,
      abort: () => {
        this.#fail(active, 'Code Mode run aborted', true, true, 'cancelled')
      },
      inFlight: new Set<number>(),
      failures: new Set<number>(),
      highestId: 0,
      failedAfterDone: 0,
      finished: false,
      resolve,
    }
    this.#active = active
    signal.addEventListener('abort', active.abort, { once: true })

    if (startup === undefined) this.#sendRun(active, line)
    return promise
  }

  /** False means the attached process exited, but the resource remains charged. */
  get terminated(): Promise<boolean> {
    return this.#termination.promise
  }

  /** Close the worker explicitly. This never reports an unexpected exit. */
  close(): void {
    if (this.#closed) return
    this.#closed = true
    this.#suppressExit = true
    this.#dead = true
    const active = this.#active
    if (active !== undefined && !active.finished)
      this.#fail(active, 'Code Mode worker closed', false, false, 'cancelled')
    this.#killChild()
  }

  #attach(child: ChildProcess): void {
    child.stdout?.on('data', (chunk: Buffer) => {
      this.#onStdout(chunk)
    })
    child.stderr?.on('data', (chunk: Buffer) => {
      this.#stderr.append(chunk)
    })
    child.stdin?.on('error', (error: Error) => {
      if (!this.#closed && !this.#suppressExit && !this.#dead)
        this.#crash(`Code Mode transport failure: worker stdin: ${error.message}`)
    })
    child.on('error', (error: Error) => {
      this.#onChildError(error)
    })
    child.on('close', (code: number | null, signal: NodeJS.Signals | null) => {
      this.#onChildClose(code, signal)
    })
  }

  #sendRun(active: ActiveRun, line: string): void {
    const rejected = this.#sendLine(line)
    if (rejected === undefined) active.onSent?.()
    if (rejected !== undefined)
      this.#fail(active, `Code Mode transport failure: ${rejected}`, true, true)
  }

  #sendLine(line: string): string | undefined {
    const child = this.#child
    if (child === undefined || child.stdin === null) return 'worker stdin is not available'
    if (child.stdin.destroyed || this.#dead || this.#closed) return 'worker stdin is not available'
    if (Buffer.byteLength(line) > MAX_MESSAGE_BYTES) return 'message exceeds the 16 MiB frame limit'
    try {
      child.stdin.write(`${line}\n`, 'utf8', (error?: Error | null) => {
        if (error && !this.#closed && !this.#suppressExit && !this.#dead)
          this.#crash(`Code Mode transport failure: worker stdin: ${error.message}`)
      })
      return undefined
    } catch (error) {
      return `worker stdin: ${describeError(error)}`
    }
  }

  #onStdout(chunk: Buffer): void {
    if (this.#dead || this.#exited) return
    if (!this.#lines.push(chunk, (line) => this.#onLine(line))) this.#crash(FRAME_FAILURE)
  }

  #onLine(line: Buffer): boolean {
    const startup = this.#startup
    if (startup !== undefined && !line.equals(startup.proof)) {
      this.#crash('Worker did not confirm required guest confinement')
      return false
    }
    if (startup?.run !== undefined && performance.now() >= startup.run.deadline) {
      this.#crash(CONFINEMENT_BUDGET_EXPIRED)
      return false
    }
    this.#sawMessage = true
    if (startup !== undefined) {
      this.#clearStartup()
      const active = this.#active
      if (active !== undefined && startup.run !== undefined) this.#sendRun(active, startup.run.line)
      return !this.#dead
    }
    const parsed = parseFrame(line, this.#concurrency)
    if (!parsed.ok) {
      this.#crash(parsed.reason)
      return false
    }
    const message = parsed.message
    switch (message.kind) {
      case 'call':
        this.#onCall(message)
        break
      case 'seal': {
        const active = this.#active
        if (!active || active.run !== message.run || active.withdrawnByHost !== undefined) {
          this.#crash('Unexpected worker admission seal')
          return false
        }
        active.withdrawnByHost = active.drain?.() ?? 0
        break
      }
      case 'done':
        this.#onDone(message)
        break
      case 'chunk':
        this.#onChunk(message)
        break
      case 'ready':
        this.#onReady(message)
        break
      case 'release':
        this.#onReleaseMessage(message)
        break
    }
    return !(this.#dead || this.#exited)
  }

  #onReleaseMessage(release: WireRelease): void {
    try {
      this.#onRelease?.(release.handles)
    } catch (error) {
      this.#crash(`Code Mode release failed: ${describeError(error)}`)
    }
  }

  #onReady(ready: WireReady): void {
    const active = this.#active
    if (
      active === undefined ||
      active.finished ||
      active.outer === undefined ||
      active.clean ||
      ready.run !== active.run
    ) {
      this.#crash('Unexpected kernel cleanup acknowledgement')
      return
    }
    active.clean = true
    this.#maybeFinish(active)
  }

  #onChunk(chunk: WireChunk): void {
    const active = this.#active
    if (
      active === undefined ||
      active.finished ||
      active.outer !== undefined ||
      chunk.run !== active.run
    ) {
      this.#crash('Unexpected worker stream chunk')
      return
    }
    if (active.onChunk === undefined) {
      this.#fail(active, 'Code Mode streamed output requires an onChunk callback', true, true)
      return
    }
    try {
      active.onChunk(chunk.text)
    } catch (error) {
      this.#fail(active, `Code Mode chunk callback failed: ${describeError(error)}`, true, true)
    }
  }

  #onCall(call: WireCall): void {
    const active = this.#active
    if (active === undefined || active.finished) {
      this.#crash('Worker requested a call without an active run')
      return
    }
    if (call.run !== active.run) {
      this.#crash('Worker call run id does not match the active run')
      return
    }
    // The outer script has settled; no new callback may start.
    if (active.withdrawnByHost !== undefined) {
      this.#crash('Worker requested a call after settlement')
      return
    }
    if (active.inFlight.size >= this.#concurrency) {
      this.#crash(`Worker issued more than ${this.#concurrency} concurrent calls`)
      return
    }
    if (call.id <= active.highestId) {
      this.#crash(`Worker call id ${call.id} is not increasing`)
      return
    }
    active.highestId = call.id
    active.inFlight.add(call.id)

    const request: ProgramRequest = {
      target: call.target,
      method: call.method,
      handle: call.handle,
      args: call.args,
      ...(call.generation === undefined ? {} : { generation: call.generation }),
    }
    let promise: Promise<Json>
    try {
      promise = Promise.resolve(active.invoke(request))
    } catch (error) {
      promise = Promise.reject(error)
    }
    promise.then(
      (value) => {
        this.#onCallSettled(active, call.id, value, undefined)
      },
      (error: unknown) => {
        this.#onCallSettled(active, call.id, undefined, wireError(error))
      },
    )
  }

  #onCallSettled(
    active: ActiveRun,
    id: number,
    value: Json | undefined,
    error: WireError | undefined,
  ): void {
    if (active.finished || this.#active !== active || !active.inFlight.delete(id)) return
    if (error !== undefined) {
      active.failures.add(id)
      if (active.failures.size > this.#concurrency) {
        const oldest = active.failures.values().next().value
        if (oldest !== undefined) active.failures.delete(oldest)
      }
      if (active.pendingIds?.has(id)) active.failedAfterDone++
    }
    const message =
      error === undefined
        ? { kind: 'reply', run: active.run, id, value: value === undefined ? null : value }
        : { kind: 'reply', run: active.run, id, error }
    const rejected = this.#sendLine(JSON.stringify(message))
    if (rejected !== undefined) {
      this.#fail(active, `Code Mode transport failure: ${rejected}`, true, true)
      return
    }
    this.#maybeFinish(active)
  }

  #onDone(done: WireDone): void {
    const active = this.#active
    if (active === undefined || active.finished) {
      this.#crash('Worker reported done without an active run')
      return
    }
    if (done.run !== active.run) {
      this.#crash('Worker done run id does not match the active run')
      return
    }
    if (active.outer !== undefined) {
      this.#crash('Worker reported done twice for one run')
      return
    }
    // Guest settlement is authoritative for fast failures whose reply the host
    // already sent but the guest had not consumed when it settled.
    const pendingIds = new Set<number>()
    if (done.pending === undefined) {
      for (const id of active.inFlight) pendingIds.add(id)
    } else {
      for (const id of done.pending) {
        if (id > active.highestId) {
          this.#crash('Worker done.pending names an unissued call')
          return
        }
        pendingIds.add(id)
      }
    }
    for (const id of active.inFlight) pendingIds.add(id)
    if (pendingIds.size > this.#concurrency) {
      this.#crash('Worker done.pending exceeds configured concurrency')
      return
    }
    active.outer = done
    active.pendingIds = pendingIds
    active.pendingAtDone = pendingIds.size
    for (const id of pendingIds) {
      if (!active.inFlight.has(id) && active.failures.has(id)) active.failedAfterDone++
    }
    active.withdrawnByHost ??= active.drain?.() ?? 0
    if (done.fatal) {
      this.#settle(active, this.#doneReply(active, done), { kill: true, suppressExit: true })
      return
    }
    this.#maybeFinish(active)
  }

  #maybeFinish(active: ActiveRun): void {
    const done = active.outer
    if (!active.clean || done === undefined || done.fatal || active.inFlight.size > 0) return
    this.#settle(active, this.#doneReply(active, done), { kill: false })
  }

  #doneReply(active: ActiveRun, done: WireDone): KernelReply {
    const pending = active.pendingAtDone ?? active.pendingIds?.size ?? active.inFlight.size
    return {
      ...(done.error === undefined
        ? done.value === undefined
          ? {}
          : { value: done.value }
        : {
            error: {
              code: done.error.code,
              message: done.error.message,
              ...(done.error.data === undefined ? {} : { data: done.error.data }),
            },
          }),
      ...(done.fatal ? { fatal: true } : {}),
      ...(done.streamed === true ? { streamed: true } : {}),
      pending,
      failed: active.failedAfterDone,
      ...(done.withdrawn === undefined ? {} : { withdrawn: done.withdrawn }),
    }
  }

  #pendingCount(active: ActiveRun): number {
    return active.pendingAtDone ?? active.pendingIds?.size ?? active.inFlight.size
  }

  #fail(
    active: ActiveRun,
    message: string,
    kill: boolean,
    suppressExit: boolean,
    code = 'code_mode_crash',
  ): void {
    const withdrawn = active.outer?.withdrawn
    this.#settle(
      active,
      {
        error: { code, message },
        fatal: true,
        pending: this.#pendingCount(active),
        failed: active.failedAfterDone,
        ...(withdrawn === undefined ? {} : { withdrawn }),
      },
      { kill, suppressExit },
    )
  }

  #settle(
    active: ActiveRun,
    reply: KernelReply,
    options: { readonly kill: boolean; readonly suppressExit?: boolean },
  ): void {
    if (active.finished) return
    active.finished = true
    clearTimeout(active.timer)
    active.signal.removeEventListener('abort', active.abort)
    if (this.#active === active) this.#active = undefined
    if (options.suppressExit === true) this.#suppressExit = true
    if (options.kill) {
      this.#dead = true
      this.#killChild()
    }
    if (reply.fatal && active.outer && !active.outer.fatal) {
      const { value, error, streamed } = active.outer
      reply.settled = {
        ...(value === undefined ? {} : { value }),
        ...(error === undefined ? {} : { error }),
        ...(streamed === undefined ? {} : { streamed }),
      }
    }
    if (active.withdrawnByHost) {
      const count = active.withdrawnByHost
      reply.withdrawn = (reply.withdrawn ?? 0) + count
      reply.pending = Math.max(0, (reply.pending ?? 0) - count)
      reply.failed = Math.max(0, (reply.failed ?? 0) - count)
    }
    active.resolve(reply)
  }

  #crash(reason: string): void {
    if (this.#dead || this.#closed || this.#suppressExit) return
    this.#dead = true
    if (this.#startup !== undefined)
      this.#unavailable = `Code Mode isolation unavailable: ${reason}`
    const active = this.#active
    const message = this.#unavailable ?? reason
    if (active !== undefined && !active.finished)
      this.#fail(
        active,
        message,
        false,
        false,
        this.#unavailable === undefined ? 'code_mode_crash' : 'code_mode_unavailable',
      )
    if (!this.#closed && !this.#suppressExit && this.#spawnFailure === undefined)
      this.#notifyExit(message)
    this.#killChild()
  }

  #onChildError(error: Error): void {
    this.#spawnFailure =
      this.#cleanup && !this.#appContainer ? 'External executor attach failed' : error.message
    this.#dead = true
    const active = this.#active
    if (active !== undefined && !active.finished)
      this.#fail(
        active,
        `Code Mode isolation unavailable: ${this.#spawnFailure}`,
        false,
        false,
        'code_mode_unavailable',
      )
  }

  #exitReason(): string | undefined {
    if (this.#spawnFailure !== undefined)
      return `Code Mode isolation unavailable: ${this.#spawnFailure}`
    return this.#unavailable
  }

  #onChildClose(code: number | null, signal: NodeJS.Signals | null): void {
    if (this.#exited) return
    this.#exited = true
    this.#dead = true
    clearTimeout(this.#forceStop)
    this.#lines.clear()
    if (this.#appContainer && !supervisorCleanupConfirmed(code, signal))
      this.#cleanupUnconfirmed = true
    const stderr = this.#cleanup && !this.#appContainer ? '' : this.#stderr.text()
    this.#stderr.clear()
    const description = exitDescription(code, signal, stderr)
    const isolationFailure =
      this.#startup !== undefined || stderr.includes('bwrap:') || this.#spawnFailure !== undefined
    this.#clearStartup()
    if (!this.#sawMessage && isolationFailure)
      this.#unavailable ??= `Code Mode isolation unavailable: ${stderr || description}`
    const active = this.#active
    if (active !== undefined && !active.finished)
      this.#fail(
        active,
        this.#unavailable ?? description,
        false,
        false,
        this.#unavailable === undefined ? 'code_mode_crash' : 'code_mode_unavailable',
      )
    this.#termination.resolve(this.reconcile())
    if (!this.#closed && !this.#suppressExit && this.#spawnFailure === undefined)
      this.#notifyExit(description)
  }

  #notifyExit(reason: string): void {
    if (this.#exitNotified) return
    this.#exitNotified = true
    this.#onExit(reason)
  }

  #clearStartup(): void {
    clearTimeout(this.#startup?.timer)
    this.#startup = undefined
  }

  #killChild(): void {
    this.#clearStartup()
    this.#lines.clear()
    const child = this.#child
    if (child === undefined || this.#exited) return
    if (!this.#appContainer) this.#forceKill(child)
    try {
      child.stdin?.destroy()
    } catch {
      // Closing an already closed pipe has no consequence for the kill.
    }
    // EOF lets the Windows supervisor retire its Job and AppContainer profile.
    if (this.#appContainer && child.pid !== undefined) {
      this.#forceStop ??= setTimeout(() => {
        this.#cleanupUnconfirmed = true
        this.#forceKill(child)
      }, APPCONTAINER_SHUTDOWN_GRACE_MS)
    }
  }

  #forceKill(child: ChildProcess): void {
    const pid = child.pid
    if (pid === undefined) return
    if (!this.#appContainer) {
      try {
        process.kill(-pid, 'SIGKILL')
      } catch {
        // The process group may already be gone.
      }
    }
    try {
      child.kill('SIGKILL')
    } catch {
      // The child may already have exited.
    }
  }

  /** Called only after the scheduler has settled and the attach CLI has exited. */
  async reconcile(): Promise<boolean> {
    if (!this.#cleanup) return !this.#cleanupUnconfirmed
    if (this.#appContainer && !this.#cleanupUnconfirmed) return true
    try {
      const outcome = await confirmKernelCleanup(this.#cleanup)
      if (outcome.confirmed) {
        this.#cleanupUnconfirmed = false
        return true
      }
      process.stderr.write(`grimoire: Kernel retirement unconfirmed: ${outcome.reason}\n`)
    } catch {
      process.stderr.write('grimoire: Kernel scheduler unavailable during retirement\n')
    }
    return false
  }
}
