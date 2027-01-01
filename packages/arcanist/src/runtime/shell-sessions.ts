import {
  CAPABILITY_SHELL_SESSION_BASH,
  CAPABILITY_SHELL_SESSION_PWSH,
  describeError,
  isSigilError,
  METHOD_SHELL_HANDOFF,
  METHOD_SHELL_RELEASE,
  REASON_SHELL_QUEUE_STALE,
  REASON_SHELL_STATE_LOST,
  SigilError,
} from 'sigil'

import { CoreError } from '#arcanist/domain/errors'
import { isRecord } from '#arcanist/domain/json'
import { optionalBoolean, optionalString, requiredNumber } from '#arcanist/operations/args'
import { Foreground } from '#arcanist/runtime/foreground'

import type { ShellReleaseParams, ShellRunParams } from 'sigil'

import type { Origin } from '#arcanist/runtime/result-index'
import type { ShellLink } from '#arcanist/runtime/types'
import type { ValidatedArgs } from '#arcanist/tools/pipeline'
import type { CallContext } from '#arcanist/tools/spec'

interface Reset {
  readonly reason: string
  readonly workdir?: string
}

interface Route {
  readonly nodeId: string
  readonly generation: number
  readonly registration?: string
  session?: string
  lost?: Reset
  rebuilding?: Reset
  known: boolean
}

type Completion = (nodeId: string, jobId: string) => void

interface Owner {
  readonly completions: Set<Completion>
  readonly id: string
  readonly instance: object
  readonly stop: AbortController
  readonly routes: Map<string, Route>
  readonly lanes: Map<string, Set<() => void>>
  resets?: Map<string, Reset>
  log?: CallContext['log']
}

type LinkFor = (nodeId: string) => ShellLink | undefined
type ShellOrigin = Origin & { readonly nodeId: string }
export type AdmitShell = (origin: ShellOrigin, args: ValidatedArgs) => ShellInvocation

const MAX_WAITING_PER_SHELL = 64

/** A committed reload's reset is an intentional receipt, not an unknown loss. */
const RELOAD_RESET = 'the shell was reloaded'

function releaseSession(owner: Owner, route: Route, linkFor: LinkFor | undefined): void {
  const session = route.session
  if (session === undefined) return
  route.session = undefined
  const link = linkFor?.(route.nodeId)
  if (link === undefined || link.generation !== route.generation) return
  const params: ShellReleaseParams = { session }
  void link
    .request(METHOD_SHELL_RELEASE, params, { agent: owner.id, deadlineMs: 5_000 })
    .catch((error: unknown) => {
      owner.log?.(`shell: could not release the retired session: ${describeError(error)}`)
    })
}

function revoked(): CoreError {
  return new CoreError('target_denied', 'this Agent no longer has shell authority', {
    reason: 'shell_authority_ended',
    dispatched: false,
  })
}

function timeout(): CoreError {
  return new CoreError('timeout', 'the shell budget expired before dispatch', {
    reason: 'deadline',
    dispatched: false,
  })
}

function lossOf(
  route: Route | undefined,
  origin: ShellOrigin,
  generation?: number,
): Reset | undefined {
  if (route === undefined) return undefined
  if (route.lost !== undefined) return route.lost
  if (!route.known && route.rebuilding === undefined) return undefined
  if (route.nodeId !== origin.nodeId) return { reason: 'the target now addresses a different node' }
  if (route.registration !== origin.registration)
    return { reason: 'the workspace registration changed' }
  if (route.generation !== generation) return { reason: 'the node connection changed' }
  return route.rebuilding
}

function stateLost(origin: ShellOrigin, reset: Reset): CoreError {
  const workdir = reset.workdir ?? origin.root
  return new CoreError(
    'precondition_failed',
    `Shell state lost (${reset.reason}); the previous directory, variables, functions and aliases are gone. The command did not run. Supply an explicit workdir to start over.`,
    {
      reason: REASON_SHELL_STATE_LOST,
      dispatched: false,
      ...(workdir === undefined ? {} : { session: { workdir, reset: reset.reason } }),
    },
  )
}

/** One shell operation, pinned before any scheduler or bridge-catalog wait. */
export class ShellInvocation {
  readonly link: ShellLink | undefined
  readonly signal: AbortSignal
  readonly #owner: Owner | undefined
  readonly #linkFor: LinkFor | undefined
  readonly #origin: ShellOrigin
  readonly #workdir: string | undefined
  readonly #timeoutMs: number | undefined
  readonly #started = performance.now()
  readonly #resident: boolean
  readonly #persistentFamily: boolean
  readonly #fresh: boolean
  readonly #retained: boolean
  readonly execution: Foreground
  readonly auto: boolean
  #request?: string
  #promoted?: string
  #early?: Set<string>
  #resume?: () => void
  readonly #complete = (node: string, id: string) => {
    if (node !== this.#origin.nodeId) return
    if (this.#promoted === undefined) this.#early?.add(id)
    else if (this.#promoted === id) this.#resume?.()
  }
  readonly #admittedReset: Reset | undefined
  #reset?: string

  constructor(
    call: CallContext,
    origin: ShellOrigin,
    args: ValidatedArgs,
    owner?: Owner,
    linkFor?: LinkFor,
  ) {
    this.#owner = owner
    this.#linkFor = linkFor
    this.#origin = origin
    this.link = linkFor?.(origin.nodeId)
    this.signal =
      owner === undefined ? call.signal : AbortSignal.any([call.signal, owner.stop.signal])
    const shell = optionalString(args, 'shell')
    const bash = this.link?.supports(CAPABILITY_SHELL_SESSION_BASH) === true
    const pwsh = this.link?.supports(CAPABILITY_SHELL_SESSION_PWSH) === true
    this.#persistentFamily =
      shell === undefined || (shell === 'bash' && bash) || (shell === 'pwsh' && pwsh)
    this.#workdir = optionalString(args, 'workdir')
    const foreground = optionalBoolean(args, 'run_in_background') !== true
    this.#timeoutMs = foreground ? requiredNumber(args, 'timeout_ms') : undefined
    const wait = call.program || !foreground ? Infinity : requiredNumber(args, 'wait_ms')
    this.auto = this.link !== undefined && wait < (this.#timeoutMs ?? 0)
    this.execution = new Foreground({
      waitMs: foreground ? wait : 0,
      timeoutMs: this.#timeoutMs ?? Infinity,
      parent: foreground ? call.execution : undefined,
      handoff: () => {
        if (!this.auto || !this.#request || this.signal.aborted) return
        if (this.#retained && this.#resident && this.#owner) {
          // A very short promoted command can finish before its handoff reply arrives.
          this.#early = new Set()
          this.#owner.completions.add(this.#complete)
        }
        void this.link!.request(
          METHOD_SHELL_HANDOFF,
          { request: this.#request },
          { agent: call.agentId, deadlineMs: 5000, signal: this.signal },
        ).catch((error: unknown) => {
          if (!this.signal.aborted)
            call.log(`Shell handoff unconfirmed: ${String(error)}. Awaiting original command.`)
        })
      },
    })
    if (!foreground) this.execution.start()
    this.#fresh = foreground && optionalBoolean(args, 'fresh') === true
    this.#resident = bash || pwsh
    this.#retained = foreground && !this.#fresh && this.#persistentFamily
    this.#admittedReset = this.#retained ? owner?.resets?.get(origin.target) : undefined
    this.check()
  }

  started(id: string): void {
    this.#request = id
    this.execution.start()
  }

  get reset(): string | undefined {
    return this.#reset
  }

  get ownerSignal(): AbortSignal | undefined {
    return this.#owner?.stop.signal
  }

  #remaining(budget: number): number {
    const left = Math.ceil(this.#started + budget - performance.now())
    if (left < 1) throw timeout()
    return left
  }

  #previous(): Route | undefined {
    return this.#retained ? this.#owner?.routes.get(this.#origin.target) : undefined
  }

  check(): void {
    if (this.#owner?.stop.signal.aborted) throw revoked()
    if (this.signal.aborted) {
      throw new CoreError('cancelled', 'cancelled before dispatch', { dispatched: false })
    }
    if (this.#timeoutMs !== undefined) this.#remaining(this.#timeoutMs)
    const reset = this.#retained ? this.#owner?.resets?.get(this.#origin.target) : undefined
    if (reset !== undefined && reset !== this.#admittedReset) {
      throw new CoreError(
        'precondition_failed',
        `Shell state changed (${reset.reason}) after the command was queued. It did not run.`,
        { reason: REASON_SHELL_QUEUE_STALE, reset: reset.reason, dispatched: false },
      )
    }
    const current = this.#linkFor?.(this.#origin.nodeId)
    const loss = lossOf(this.#previous(), this.#origin, current?.generation)
    if (loss !== undefined && this.#workdir === undefined) throw stateLost(this.#origin, loss)
    if (this.#linkFor !== undefined && (this.link === undefined || current !== this.link)) {
      throw new SigilError('node_offline', 'the bound shell connection is no longer online', {
        delivery: 'unsent',
      })
    }
  }

  /** Keep waiting effects on the host, where the current Agent grant can be rechecked. */
  enter(): (() => void) | Promise<() => void> | undefined {
    const owner = this.#owner
    if (owner === undefined || !this.#retained || !this.#resident) return undefined
    const { target, nodeId, registration } = this.#origin
    const key = JSON.stringify([target, nodeId, registration, this.link?.generation])
    const pending = owner.lanes.get(key)
    if (pending !== undefined && pending.size >= MAX_WAITING_PER_SHELL) {
      throw new CoreError('overloaded', 'too many commands waiting for this shell', {
        dispatched: false,
      })
    }
    const queue = pending ?? new Set<() => void>()
    const release = () => {
      const next = queue.values().next()
      if (next.done) owner.lanes.delete(key)
      else {
        queue.delete(next.value)
        next.value()
      }
    }
    const leave = () => {
      const lifetime = this.link!.lifetime
      const { signal } = owner.stop
      if (
        !this.#promoted ||
        this.#early?.has(this.#promoted) ||
        lifetime.aborted ||
        signal.aborted
      ) {
        owner.completions.delete(this.#complete)
        release()
        return
      }
      this.#early = undefined
      const resume = () => {
        lifetime.removeEventListener('abort', resume)
        signal.removeEventListener('abort', resume)
        owner.completions.delete(this.#complete)
        release()
      }
      this.#resume = resume
      lifetime.addEventListener('abort', resume, { once: true })
      signal.addEventListener('abort', resume, { once: true })
    }
    if (pending === undefined) {
      owner.lanes.set(key, queue)
      return leave
    }
    return this.prepare((signal) => {
      this.check()
      const { promise, resolve, reject } = Promise.withResolvers<void>()
      const turn = () => {
        signal.removeEventListener('abort', cancel)
        resolve()
      }
      const cancel = () => {
        queue.delete(turn)
        reject(
          owner.stop.signal.aborted
            ? revoked()
            : new CoreError('cancelled', 'cancelled before dispatch', { dispatched: false }),
        )
      }
      queue.add(turn)
      signal.addEventListener('abort', cancel, { once: true })
      return promise
    }).then(() => leave)
  }

  /** Spend the same command budget waiting for a slot and preparing the bridge. */
  async prepare<T>(work: (signal: AbortSignal) => Promise<T>): Promise<T> {
    if (this.#timeoutMs === undefined) return work(this.signal)
    const expiry = new AbortController()
    const timer = setTimeout(() => expiry.abort(), this.#remaining(this.#timeoutMs))
    timer.unref()
    try {
      return await work(AbortSignal.any([this.signal, expiry.signal]))
    } catch (error) {
      if (expiry.signal.aborted) throw timeout()
      throw error
    } finally {
      clearTimeout(timer)
    }
  }

  async transmit<T>(
    rpcBudget: number,
    send: (
      deadlineMs: number,
      foreground?: Pick<ShellRunParams, 'timeout_ms' | 'fresh' | 'session'>,
    ) => Promise<T>,
  ): Promise<T> {
    this.check()
    const deadlineMs = this.#remaining(rpcBudget)
    const timeoutMs = this.#timeoutMs
    if (timeoutMs === undefined) return send(deadlineMs)

    const owner = this.#owner
    const generation = this.link?.generation
    const previous = this.#previous()
    const loss = lossOf(previous, this.#origin, generation)
    this.#reset = loss?.reason
    const remaining = this.#remaining(timeoutMs)
    if (this.#resident && this.#fresh) {
      return send(deadlineMs, { timeout_ms: remaining, fresh: true })
    }
    if (
      owner === undefined ||
      !this.#resident ||
      !this.#persistentFamily ||
      generation === undefined
    ) {
      const result = await send(
        deadlineMs,
        remaining === timeoutMs ? undefined : { timeout_ms: remaining },
      )
      // An explicit one-shot invocation can acknowledge a loss on a downgraded
      // connection without inventing a new persistent session there.
      if (previous !== undefined && owner?.routes.get(this.#origin.target) === previous) {
        releaseSession(owner, previous, this.#linkFor)
        owner.routes.delete(this.#origin.target)
      }
      return result
    }
    const { nodeId, registration, target } = this.#origin
    const route =
      previous?.lost === undefined &&
      previous?.nodeId === nodeId &&
      previous.generation === generation &&
      previous.registration === registration
        ? previous
        : { nodeId, generation, registration, rebuilding: loss, known: false }
    if (route !== previous) {
      if (previous !== undefined) releaseSession(owner, previous, this.#linkFor)
      owner.routes.set(target, route)
    }
    const session = (route.session ??= crypto.randomUUID())
    const rememberReset = (reset: Reset) => {
      // An answer from an old link cannot retire a newer binding's work.
      if (owner.routes.get(target) === route) (owner.resets ??= new Map()).set(target, reset)
    }
    try {
      const result = await send(deadlineMs, { timeout_ms: remaining, session })
      if (isRecord(result) && typeof result.id === 'string' && !('facts' in result)) {
        if (this.#early) this.#promoted = result.id
        route.known = true
        if (route.rebuilding) rememberReset(route.rebuilding)
        route.rebuilding = undefined
      }
      if (isRecord(result) && isRecord(result.session)) {
        route.known = true
        const reason =
          typeof result.session.reset === 'string' ? result.session.reset : route.rebuilding?.reason
        if (reason !== undefined) rememberReset({ reason })
        route.rebuilding = undefined
      }
      return result
    } catch (error) {
      if (isSigilError(error)) {
        if (error.delivery === 'sent') {
          const reset = { reason: 'the previous command did not return a completion' }
          route.known = true
          route.lost = reset
          rememberReset(reset)
          releaseSession(owner, route, this.#linkFor)
        }
        const data = error.delivery === 'answered' && isRecord(error.data) ? error.data : undefined
        const state = isRecord(data?.session) ? data.session : undefined
        const reason =
          typeof state?.reset === 'string'
            ? state.reset
            : data?.reason === REASON_SHELL_STATE_LOST
              ? typeof data.reset === 'string'
                ? data.reset
                : 'the node discarded the retained shell'
              : undefined
        if (reason !== undefined && route.rebuilding === undefined) {
          route.known = true
          const workdir = typeof state?.workdir === 'string' ? state.workdir : undefined
          const reset = { reason, workdir }
          route.rebuilding = reset
          rememberReset(reset)
        }
      }
      throw error
    }
  }
}

/** Agent incarnation ownership is separate from the user-visible, reusable Agent id. */
export class ShellSessions {
  readonly #owners = new Map<string, Owner>()
  readonly #lost = new WeakMap<object, Map<string, Route>>()
  readonly #linkFor?: LinkFor
  #closed = false

  constructor(linkFor?: LinkFor) {
    this.#linkFor = linkFor
  }

  /**
   * Stop commands queued before a private Shell reset from reaching the new
   * baseline. The session itself is only retired once the reset is confirmed.
   */
  fenceReload(target: string, owner?: string, reason = RELOAD_RESET): void {
    for (const [id, current] of this.#owners) {
      if (owner !== undefined && id !== owner) continue
      if (current.stop.signal.aborted) continue
      ;(current.resets ??= new Map()).set(target, { reason })
    }
  }

  /**
   * A reload confirmed a reset: retire the old session and require a fresh
   * workdir decision. The reset is acknowledged state loss, never an uncertain
   * command completion.
   */
  resetReload(target: string, owner?: string, reason = RELOAD_RESET): void {
    for (const [id, current] of this.#owners) {
      if (owner !== undefined && id !== owner) continue
      if (current.stop.signal.aborted) continue
      const reset: Reset = { reason }
      ;(current.resets ??= new Map()).set(target, reset)
      const previous = current.routes.get(target)
      if (previous === undefined) continue
      releaseSession(current, previous, this.#linkFor)
      current.routes.set(target, {
        nodeId: previous.nodeId,
        generation: previous.generation,
        ...(previous.registration === undefined ? {} : { registration: previous.registration }),
        rebuilding: reset,
        known: previous.known,
      })
    }
  }

  claim(id: string, instance: object): void {
    if (this.#closed || this.#linkFor === undefined || this.#owners.get(id)?.instance === instance)
      return
    this.release(id)
    const routes = this.#lost.get(instance) ?? new Map<string, Route>()
    this.#lost.delete(instance)
    this.#owners.set(id, {
      id,
      instance,
      routes,
      lanes: new Map(),
      completions: new Set(),
      stop: new AbortController(),
    })
  }

  finishJob(agent: string, nodeId: string, id: string): void {
    for (const notify of this.#owners.get(agent)?.completions ?? []) notify(nodeId, id)
  }

  release(id: string, instance?: object): void {
    const owner = this.#owners.get(id)
    if (owner === undefined || (instance !== undefined && owner.instance !== instance)) return
    this.#owners.delete(id)
    owner.stop.abort()
    const lost = new Map<string, Route>()
    const retired = { reason: 'the Agent shell authority ended' }
    for (const [target, route] of owner.routes) {
      releaseSession(owner, route, this.#linkFor)
      if (route.known || route.rebuilding !== undefined)
        lost.set(target, { ...route, lost: retired })
    }
    if (lost.size > 0) this.#lost.set(owner.instance, lost)
  }

  close(): void {
    this.#closed = true
    for (const id of this.#owners.keys()) this.release(id)
  }

  capture(call: CallContext): AdmitShell {
    const owner = this.#owners.get(call.agentId)
    return (origin, args) => {
      if (this.#linkFor !== undefined) {
        if (
          owner === undefined ||
          owner.instance !== call.agentInstance ||
          owner.stop.signal.aborted
        )
          throw revoked()
        owner.log ??= call.log
      }
      return new ShellInvocation(call, origin, args, owner, this.#linkFor)
    }
  }
}
