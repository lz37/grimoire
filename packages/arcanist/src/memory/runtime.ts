import {
  MemoryError,
  createMemoryService,
  memoryCapabilities,
  memorySpace,
  pendingMemoryReceipts,
} from 'legendlore'

import { CoreError } from '#arcanist/domain/errors'
import { isRecord } from '#arcanist/domain/json'
import { formatTarget } from '#arcanist/domain/target'
import { ProjectBindings, unavailable } from '#arcanist/memory/binding'
import { MemoryContext } from '#arcanist/memory/context'
import { isMemorySnapshot } from '#arcanist/memory/snapshot'
import { memoryRequestAccess } from '#arcanist/memory/visibility'

import type {
  LegendContext,
  MemoryCapabilities,
  MemoryDelivery,
  MemoryOptions,
  MemoryRequest,
  MemoryResult,
  MemoryService,
} from 'legendlore'

import type { AgentAccessStore } from '#arcanist/domain/access'
import type { BindingPorts, ProjectBinding, ResolvedMemoryIdentity } from '#arcanist/memory/binding'
import type { MemoryMessage, Selection } from '#arcanist/memory/context'
import type { MemorySnapshot, MemoryStep } from '#arcanist/memory/snapshot'
import type { MemoryRole } from '#arcanist/memory/visibility'
import type { MemoryBinding, MemoryCall, MemoryPort } from '#arcanist/ports/memory'
import type { Arcanist } from '#arcanist/runtime/types'

export interface MemoryConfig extends MemoryOptions {
  readonly enabled?: boolean
  readonly projects?: readonly ProjectBinding[]
  readonly machines?: Readonly<Record<string, string>>
  readonly delivery?: 'direct' | 'durable'
  readonly prepareSwitchOnClose?: boolean
  readonly autoRecall?: boolean
  readonly rootRecall?: 'recall' | 'reflect'
  readonly childRecall?: 'recall' | 'reflect'
  readonly mentalModels?: boolean
}

interface MemoryHost extends BindingPorts {
  readonly delivery?: MemoryDelivery
  readonly access: Pick<AgentAccessStore, 'get'>
  readonly arcanist: () => Pick<Arcanist, 'checkMemory' | 'memoryTargets'>
  isRoot(agentId: string): boolean
}

interface ResolvedBinding {
  readonly route: MemoryBinding
  readonly identity: ResolvedMemoryIdentity
}

interface PreparedCall {
  readonly route: MemoryBinding
  readonly space: string
  readonly partial?: { readonly unavailable: number; readonly total: number }
  readonly check: () => void
  readonly verify: (scope?: AbortSignal) => Promise<void>
  readonly canWrite: boolean
  readonly store: MemoryService
  readonly ctx: LegendContext
  readonly close?: () => void
}

/** Keep preflight failures distinct from provider failures without losing the core failure. */
class MemoryCheckError extends MemoryError {
  readonly core: CoreError

  constructor(core: CoreError, code: MemoryError['code']) {
    const { data } = core
    super(
      code,
      core.message,
      isRecord(data) && typeof data.reason === 'string' ? { reason: data.reason } : undefined,
    )
    this.core = core
  }
}

const FAILED = 'memory service request failed'

function enhancementDeadlineMs(timeoutMs: number): number {
  const reserved = Math.min(
    1_500,
    Math.max(100, Math.floor(timeoutMs / 4)),
    Math.floor(timeoutMs / 2),
  )
  return Math.max(1, timeoutMs - reserved)
}

function callbackError(error: unknown): MemoryError {
  if (error instanceof CoreError) {
    switch (error.code) {
      case 'target_denied':
      case 'cancelled':
      case 'scope_invalid':
      case 'gone':
      case 'precondition_failed':
      case 'upstream_error':
        return new MemoryCheckError(error, error.code)
      default:
        return new MemoryCheckError(error, 'precondition_failed')
    }
  }
  if (error instanceof MemoryError) return error
  return new MemoryError('upstream_error', FAILED, { reason: 'unknown' })
}

function coreError(error: unknown): CoreError {
  if (error instanceof CoreError) return error
  if (error instanceof MemoryCheckError) return error.core
  if (error instanceof MemoryError) return new CoreError(error.code, error.message, error.data)
  // Filesystem and SQLite errors can contain private host paths.
  return new CoreError('upstream_error', FAILED, { reason: 'unknown' })
}

function identityToken(space: string, binding: string): string {
  return JSON.stringify([space, binding])
}

function targetUnavailable(error: unknown): boolean {
  return (
    error instanceof CoreError &&
    error.code === 'target_denied' &&
    isRecord(error.data) &&
    error.data.reason === 'memory_unavailable'
  )
}

export function createMemoryRuntime(
  host: MemoryHost,
  directory: string,
  config: MemoryConfig,
): MemoryRuntime | undefined {
  return config.enabled === false ? undefined : new MemoryRuntime(host, directory, config)
}

/** One lifetime per plugin. Only host-confirmed live claims can start or finish work. */
export class MemoryRuntime implements MemoryPort {
  readonly capabilities: MemoryCapabilities
  readonly #host: MemoryHost
  readonly #options: MemoryOptions
  readonly #autoRecall: boolean
  readonly #rootReflect: boolean
  readonly #childReflect: boolean
  readonly #mentalModels: boolean
  readonly #directory: string
  readonly #bindings: ProjectBindings
  readonly #sessions = new Map<string, MemoryContext>()
  readonly #shutdown = new AbortController()
  readonly #inFlight = new Set<Promise<unknown>>()
  #store?: MemoryService

  constructor(host: MemoryHost, directory: string, config: MemoryConfig) {
    this.#host = host
    this.#directory = directory
    if ('fallback' in config) {
      throw new CoreError(
        'scope_invalid',
        'Remove memory.fallback and preview migration of the old ledger before upgrading.',
      )
    }
    if ((config.delivery === 'durable') !== !!host.delivery) {
      throw new CoreError(
        'scope_invalid',
        'Durable memory delivery requires a matching host queue.',
      )
    }
    const { provider, options } = config
    this.#options = { provider, options }
    this.capabilities = memoryCapabilities(this.#options)
    this.#autoRecall = config.autoRecall !== false
    this.#rootReflect = config.rootRecall === 'reflect'
    this.#childReflect = config.childRecall === 'reflect'
    this.#mentalModels = config.mentalModels === true
    this.#bindings = new ProjectBindings(host, config.projects ?? [], config.machines)
  }

  claim(agentId: string): void {
    this.#sessions.set(agentId, new MemoryContext())
  }

  release(agentId: string): void {
    this.#sessions.delete(agentId)
  }

  compacted(agentId: string): void {
    this.#sessions.get(agentId)?.compacted()
  }

  /** Recover only task excerpts admitted on this branch, never a new query on restore. */
  rememberTask(agentId: string, messages: Iterable<MemoryMessage>, coveredCompact = false): void {
    if (this.#autoRecall) {
      this.#sessions.get(agentId)?.remember(messages, !this.canWrite(agentId), coveredCompact)
    }
  }

  taskRewritten(agentId: string): void {
    this.#sessions.get(agentId)?.taskRewritten()
  }

  recallDropped(agentId: string, refresh: boolean): void {
    this.#sessions.get(agentId)?.recallDropped(refresh)
  }

  #service(): MemoryService {
    return (this.#store ??= createMemoryService(
      this.#directory,
      this.#options,
      this.#host.delivery,
    ))
  }

  /** Reauthorize the native history fragment without retrieving its body again. */
  async verifySnapshot(
    agentId: string,
    snapshot: unknown,
    signal: AbortSignal,
    recovered = true,
  ): Promise<boolean> {
    const valid = await this.verifySnapshots(agentId, [{ snapshot, recovered }], signal)
    return valid.size !== 0
  }

  /** Resolve each participant once at this replay boundary, not once per saved message. */
  async verifySnapshots(
    agentId: string,
    proposed: readonly { readonly snapshot: unknown; readonly recovered: boolean }[],
    signal: AbortSignal,
  ): Promise<ReadonlySet<MemorySnapshot>> {
    const valid = new Set<MemorySnapshot>()
    const context = this.#sessions.get(agentId)
    if (context === undefined || !this.#autoRecall || signal.aborted) return valid
    const role = this.role(agentId)
    const candidates = proposed.flatMap(({ snapshot, recovered }) =>
      isMemorySnapshot(snapshot) && snapshot.agent === agentId && snapshot.role === role
        ? [{ snapshot, recovered }]
        : [],
    )
    if (!candidates.length) return valid
    try {
      const store = this.#service()
      const hasRecovery = candidates.some(({ recovered }) => recovered)
      const key = hasRecovery ? store.snapshotKey : undefined
      const authorized = this.#host.arcanist()
      const requested = new Set<string>()
      for (const { snapshot, recovered } of candidates) {
        if (!recovered || snapshot.key === key) {
          for (const [target] of snapshot.bindings) requested.add(target)
        }
      }
      if (!requested.size) return valid
      const scope = AbortSignal.any([
        signal,
        this.#shutdown.signal,
        AbortSignal.timeout(store.requestTimeoutMs ?? 900),
      ])
      const probes = authorized
        .memoryTargets(agentId)
        .filter(({ target }) => requested.has(formatTarget(target)))
      const resolved = await this.#track(
        Promise.all(
          probes.map(async (route) => {
            try {
              const check = this.#check(agentId, route, scope)
              const identity = await this.#bindings.resolve(route, agentId, scope, check)
              return { route, token: identityToken(identity.space, identity.binding) }
            } catch {
              return undefined
            }
          }),
        ),
      )
      if (signal.aborted || this.#sessions.get(agentId) !== context || role !== this.role(agentId))
        return valid
      const finalKey = hasRecovery ? store.snapshotKey : undefined
      const bindings = new Map<string, string>()
      for (const proof of resolved) {
        if (proof === undefined) continue
        const { route, token } = proof
        try {
          authorized.checkMemory(agentId, route)
          if (this.#bindings.candidate(route)) bindings.set(formatTarget(route.target), token)
        } catch {
          // A departed or revoked participant doesn't invalidate unrelated boxes.
        }
      }
      for (const { snapshot, recovered } of candidates) {
        if (
          (!recovered || (snapshot.key === key && snapshot.key === finalKey)) &&
          snapshot.bindings.every(([target, identity]) => bindings.get(target) === identity)
        ) {
          valid.add(snapshot)
        }
      }
    } catch {
      // Unavailable local storage cannot authorize replay.
    }
    return valid
  }

  restoreDedup(
    agentId: string,
    fragments: readonly { readonly snapshot: MemorySnapshot; readonly text: string }[],
  ): void {
    this.#sessions.get(agentId)?.restoreDedup(fragments)
  }

  capture(agentId: string): () => void {
    const session = this.#sessions.get(agentId)
    return () => {
      if (!session || this.#sessions.get(agentId) !== session || !this.#host.access.get(agentId)) {
        throw new CoreError('target_denied', 'No active memory grant.')
      }
    }
  }

  role(agentId: string): Exclude<MemoryRole, 'off'> {
    return this.#host.isRoot(agentId) ? 'writer' : 'reader'
  }

  canWrite(agentId: string): boolean {
    return this.#sessions.has(agentId) && this.#host.isRoot(agentId)
  }

  opened(agentId: string, route: MemoryBinding): void {
    if (this.#bindings.candidate(route)) this.#sessions.get(agentId)?.opened(route)
  }

  available(route: MemoryBinding, agentId: string): boolean {
    return (
      this.#sessions.has(agentId) &&
      this.#bindings.candidate(route) &&
      (route.target.kind !== 'workspace' ||
        this.#sessions.get(agentId)?.verified.get(formatTarget(route.target)) ===
          route.registration)
    )
  }

  identity(route: MemoryBinding, agentId: string): string | undefined {
    const session = this.#sessions.get(agentId)
    if (session === undefined) return undefined
    const key = formatTarget(route.target)
    const cached = session.identities.get(key)
    // Direct calls also pin Results. Only SDK discovery requires a prepared receiver.
    if (
      cached === undefined ||
      cached.registration !== route.registration ||
      cached.nodeId !== route.nodeId ||
      cached.root !== route.root
    )
      return undefined
    return cached.token
  }

  #invalidatePhysical(route: MemoryBinding): void {
    if (route.target.kind !== 'workspace') return
    for (const active of this.#sessions.values()) {
      for (const [key, cached] of active.identities) {
        if (
          cached.nodeId !== route.nodeId ||
          cached.root !== route.root ||
          cached.registration !== route.registration
        ) {
          continue
        }
        active.identities.delete(key)
        if (active.verified.get(key) === route.registration) active.verified.delete(key)
      }
    }
  }

  #rememberIdentity(
    session: MemoryContext,
    route: MemoryBinding,
    identity: ResolvedMemoryIdentity,
  ): void {
    const token = identityToken(identity.space, identity.binding)
    if (route.target.kind === 'workspace') {
      for (const active of this.#sessions.values()) {
        if (active === session) continue
        for (const [key, cached] of active.identities) {
          if (
            cached.nodeId !== route.nodeId ||
            cached.root !== route.root ||
            cached.registration !== route.registration ||
            cached.token === token
          ) {
            continue
          }
          active.identities.delete(key)
          if (active.verified.get(key) === route.registration) {
            active.verified.delete(key)
          }
        }
      }
    }
    session.identities.set(formatTarget(route.target), {
      ...(route.nodeId === undefined ? {} : { nodeId: route.nodeId }),
      ...(route.root === undefined ? {} : { root: route.root }),
      ...(route.registration === undefined ? {} : { registration: route.registration }),
      token,
    })
  }

  #forgetIdentity(agentId: string, route: MemoryBinding, expectedToken?: string): void {
    const session = this.#sessions.get(agentId)
    if (session === undefined) return
    const key = formatTarget(route.target)
    const cached = session.identities.get(key)
    if (expectedToken !== undefined) {
      if (
        cached === undefined ||
        cached.registration !== route.registration ||
        cached.token !== expectedToken
      ) {
        return
      }
      session.identities.delete(key)
      if (session.verified.get(key) === route.registration) session.verified.delete(key)
      return
    }
    if (cached?.registration === route.registration) session.identities.delete(key)
    if (session.verified.get(key) === route.registration) session.verified.delete(key)
  }

  #check(agentId: string, route: MemoryBinding, signal: AbortSignal): () => void {
    const active = this.capture(agentId)
    return () => {
      active()
      if (signal.aborted) throw new CoreError('cancelled', 'Memory call cancelled.')
      this.#host.arcanist().checkMemory(agentId, route)
    }
  }

  async prepare(route: MemoryBinding, agentId: string, signal: AbortSignal): Promise<boolean> {
    const session = this.#sessions.get(agentId)
    if (!session) return false
    const key = formatTarget(route.target)
    const check = this.#check(agentId, route, signal)
    const authorize = () => {
      check()
      if (!this.#bindings.candidate(route)) unavailable()
    }
    try {
      const identity = await this.#bindings.resolve(route, agentId, signal, authorize)
      authorize()
      if (route.registration) session.verified.set(key, route.registration)
      this.#rememberIdentity(session, route, identity)
      return true
    } catch {
      this.#forgetIdentity(agentId, route)
      return false
    }
  }

  async #resolveCall(
    call: MemoryCall,
    request: MemoryRequest,
    enhancementSignal?: AbortSignal,
  ): Promise<PreparedCall> {
    const { agentId } = call
    const signal = AbortSignal.any([call.signal, this.#shutdown.signal])
    const routes = call.bindings?.length ? [...call.bindings] : [call]
    const checks = routes.map((route) => this.#check(agentId, route, signal))
    const canWrite = this.canWrite(agentId)
    let fatal: CoreError | undefined
    const denyWrite = () => {
      if (
        (canWrite || memoryRequestAccess(request.action) === 'write') &&
        !this.canWrite(agentId)
      ) {
        throw new CoreError('target_denied', 'Only the root can change memory.')
      }
    }
    const validate = (candidateRoutes: readonly MemoryBinding[] = []) => {
      for (const check of checks) check()
      call.check()
      for (const route of candidateRoutes) {
        if (!this.#bindings.candidate(route)) unavailable()
      }
      denyWrite()
    }
    // Every selected target is authorized before any probe or work.
    try {
      validate()
    } catch (error) {
      fatal ??= coreError(error)
      throw error
    }
    const resolved: ResolvedBinding[] = []
    let failed: unknown
    for (const [index, route] of routes.entries()) {
      const check = checks[index]
      const authorizeRoute = () => {
        try {
          check()
          call.check()
          if (!this.#bindings.candidate(route)) unavailable()
          denyWrite()
        } catch (error) {
          if (!targetUnavailable(error)) fatal ??= coreError(error)
          throw error
        }
      }
      try {
        // oxlint-disable-next-line no-await-in-loop -- each selected target has an independent bounded probe.
        const identity = await this.#bindings.resolve(route, agentId, signal, authorizeRoute)
        resolved.push({ route, identity })
      } catch (error) {
        if (fatal !== undefined) throw fatal
        if (signal.aborted) throw new CoreError('cancelled', 'Memory call cancelled.')
        if (!targetUnavailable(error)) throw coreError(error)
        this.#forgetIdentity(agentId, route)
        this.#invalidatePhysical(route)
        if (call.identities?.has(formatTarget(route.target))) throw error
        failed ??= error
      }
    }
    if (!resolved.length) {
      if (failed !== undefined) throw failed
      return unavailable()
    }
    const session = this.#sessions.get(agentId)
    if (call.identities !== undefined) {
      for (const { route, identity } of resolved) {
        const expected = call.identities.get(formatTarget(route.target))
        if (
          expected !== undefined &&
          expected !== identityToken(identity.space, identity.binding)
        ) {
          if (session !== undefined) this.#rememberIdentity(session, route, identity)
          throw new CoreError(
            'precondition_failed',
            'memory target identity changed; resolve it again',
            { reason: 'memory_binding_changed' },
          )
        }
      }
    }
    const partialAllowed =
      request.action === 'recall' && request.receipt === undefined && request.match !== 'all'
    if (failed !== undefined && !partialAllowed) throw failed
    const partial =
      failed === undefined
        ? undefined
        : { unavailable: routes.length - resolved.length, total: routes.length }
    const spaces = resolved.map(({ identity }) => identity.space)
    const space = memorySpace(spaces)
    const bindings = resolved.map(({ identity }) => identity.binding).toSorted()
    const binding = bindings.length === 1 ? bindings[0] : JSON.stringify(bindings)
    const machineNames = new Set(
      resolved
        .map(({ identity }) => identity.nodeId)
        .filter((nodeId): nodeId is string => nodeId !== undefined),
    )
    const nodeId = machineNames.size === 1 ? machineNames.values().next().value : undefined
    const check = () => {
      try {
        validate(resolved.map(({ route }) => route))
        if (session !== undefined) {
          for (const { route, identity } of resolved) {
            const cached = session.identities.get(formatTarget(route.target))
            if (
              cached === undefined ||
              cached.registration !== route.registration ||
              cached.token !== identityToken(identity.space, identity.binding)
            ) {
              unavailable()
            }
          }
        }
      } catch (error) {
        fatal ??= coreError(error)
        throw error
      }
    }
    if (session !== undefined) {
      for (const { route, identity } of resolved) this.#rememberIdentity(session, route, identity)
    }
    check()
    const verify = async (scope?: AbortSignal) => {
      check()
      if (scope?.aborted) {
        check()
        throw new CoreError('cancelled', 'Memory verification cancelled.')
      }
      const probeSignal = scope === undefined ? signal : AbortSignal.any([signal, scope])
      for (const { route, identity } of resolved) {
        check()
        if (scope?.aborted) throw new CoreError('cancelled', 'Memory verification cancelled.')
        if (route.target.kind !== 'workspace') continue
        const expectedToken = identityToken(identity.space, identity.binding)
        const probeCheck = () => {
          try {
            validate([route])
            const current = this.#sessions.get(agentId)?.identities.get(formatTarget(route.target))
            if (
              current === undefined ||
              current.registration !== route.registration ||
              current.token !== expectedToken
            ) {
              unavailable()
            }
          } catch (error) {
            fatal ??= coreError(error)
            throw error
          }
        }
        try {
          // oxlint-disable-next-line no-await-in-loop -- each target probe re-observes its own binding.
          const now = await this.#bindings.resolve(route, agentId, probeSignal, probeCheck)
          if (scope?.aborted && !signal.aborted) {
            throw new CoreError('cancelled', 'Memory verification cancelled.')
          }
          if (now.binding !== identity.binding || now.space !== identity.space) {
            const active = this.#sessions.get(agentId)
            if (active !== undefined) this.#rememberIdentity(active, route, now)
            unavailable()
          }
        } catch (error) {
          if (scope?.aborted && !signal.aborted) {
            throw new CoreError('cancelled', 'Memory verification cancelled.')
          }
          if (targetUnavailable(error)) {
            this.#forgetIdentity(agentId, route, expectedToken)
          }
          throw error
        }
      }
      check()
    }
    const store = this.#service()
    const ctx: LegendContext = {
      space,
      binding,
      ...(nodeId === undefined ? {} : { nodeId }),
      canWrite,
      harness: 'grimoire',
      ...(request.action === 'recall' && request.match !== undefined
        ? { match: request.match }
        : {}),
      signal,
      ...(enhancementSignal === undefined ? {} : { enhancementSignal }),
      check: () => {
        try {
          check()
        } catch (error) {
          throw callbackError(error)
        }
      },
      verify: async (scope?: AbortSignal) => {
        try {
          await verify(scope)
        } catch (error) {
          throw callbackError(error)
        }
      },
    }
    return {
      route: routes[0],
      space,
      ...(partial === undefined ? {} : { partial }),
      check,
      verify,
      canWrite,
      store,
      ctx,
    }
  }

  async #executeResolved(prepared: PreparedCall, request: MemoryRequest): Promise<Selection> {
    const { route, space, check, verify, canWrite, store, ctx } = prepared
    const result =
      request.action === 'recall' && request.receipt !== undefined
        ? await store.status(ctx, request.receipt)
        : await store.execute(ctx, request)
    if (prepared.partial !== undefined && request.action === 'recall') {
      const note = `${prepared.partial.unavailable} of ${prepared.partial.total} selected memory targets were unavailable.`
      result.status = 'partial'
      result.note = result.note === undefined ? note : `${result.note} ${note}`
    }
    if (request.action === 'recall' && !request.automatic) await verify()
    else check()
    // A read-only recipient does not receive write affordances from a root's record.
    if (!canWrite && result.items) {
      for (const item of result.items) item.actions = []
    }
    return {
      route,
      space,
      binding: ctx.binding,
      result,
      check,
      verify,
      currentContext: (item) => store.currentContext(space, item),
    }
  }

  async #readOrWrite(call: MemoryCall, request: MemoryRequest): Promise<Selection> {
    return this.#executeResolved(await this.#resolveCall(call, request), request)
  }

  async #track<T>(pending: Promise<T>): Promise<T> {
    this.#inFlight.add(pending)
    try {
      return await pending
    } finally {
      this.#inFlight.delete(pending)
    }
  }

  async #run(call: MemoryCall, request: MemoryRequest): Promise<Selection> {
    return this.#track(this.#readOrWrite(call, request))
  }

  async execute(call: MemoryCall, request: MemoryRequest): Promise<MemoryResult> {
    try {
      const selection = await this.#run(call, request)
      selection.check()
      this.#filterCurrent(selection)
      return selection.result
    } catch (error) {
      throw coreError(error)
    }
  }

  #filterCurrent({ result, space }: Selection): void {
    if (!result.items?.length) return
    try {
      result.items = result.items.filter((item) => this.#store?.current(space, item))
    } catch (error) {
      throw coreError(error)
    }
  }

  /** Assemble context from this step's admitted messages, ordered newest first. */
  async beforeStep(
    agentId: string,
    messages: Iterable<MemoryMessage>,
    parent: AbortSignal,
  ): Promise<MemoryStep | undefined> {
    const context = this.#sessions.get(agentId)
    if (!context || !this.#autoRecall || parent.aborted) return undefined
    const child = !this.canWrite(agentId)
    const plan = context.select(
      messages,
      child,
      () => this.#host.arcanist().memoryTargets(agentId),
      {
        reflect: child ? this.#childReflect : this.#rootReflect,
        mentalModels: this.#mentalModels,
      },
    )
    if (!plan) return undefined
    const staged = {
      taskId: plan.taskId,
      settle: (kept: boolean) => {
        if (!kept) plan.retry()
      },
    }
    if (!plan.routes.length) return staged
    const active = this.capture(agentId)
    let store: MemoryService
    try {
      store = this.#service()
    } catch (error) {
      plan.retry()
      throw coreError(error)
    }
    const timeoutMs = store.requestTimeoutMs ?? 900
    const signal = AbortSignal.any([parent, this.#shutdown.signal])
    const cleanups: (() => void)[] = []
    const request: MemoryRequest = {
      action: 'recall',
      automatic: true,
      query: plan.query,
      limit: plan.limit,
      ...(plan.refresh === undefined ? {} : { refresh: plan.refresh }),
      ...(plan.enhance === undefined ? {} : { enhance: plan.enhance }),
    }
    const resolved: (PreparedCall | undefined)[] = []
    let incomplete: true | undefined
    let routeIndex = 0
    const resolveWorker = async () => {
      while (
        !signal.aborted &&
        routeIndex < plan.routes.length &&
        this.#sessions.get(agentId) === context
      ) {
        const position = routeIndex++
        const route = plan.routes[position]
        if (!this.#bindings.candidate(route)) continue
        const routeBudget = new AbortController()
        const routeSignal = AbortSignal.any([signal, routeBudget.signal])
        const timer = setTimeout(() => routeBudget.abort(), timeoutMs)
        let enhancementSignal: AbortSignal | undefined
        let enhancementTimer: NodeJS.Timeout | undefined
        if (plan.enhance !== undefined) {
          const enhancementBudget = new AbortController()
          enhancementSignal = AbortSignal.any([routeSignal, enhancementBudget.signal])
          enhancementTimer = setTimeout(
            () => enhancementBudget.abort(),
            enhancementDeadlineMs(timeoutMs),
          )
        }
        let closed = false
        const close = () => {
          if (closed) return
          closed = true
          clearTimeout(timer)
          clearTimeout(enhancementTimer)
        }
        cleanups.push(close)
        try {
          // oxlint-disable-next-line no-await-in-loop -- Each of the four workers owns one in-flight binding resolution.
          const value = await this.#track(
            this.#resolveCall(
              { ...route, agentId, signal: routeSignal, check: active },
              request,
              enhancementSignal,
            ),
          )
          resolved[position] = { ...value, close }
        } catch (error) {
          close()
          if (!targetUnavailable(error)) incomplete = true
        }
      }
    }
    const selections: Selection[] = []
    let stagedForHost = false
    try {
      await Promise.all(Array.from({ length: Math.min(4, plan.routes.length) }, resolveWorker))
      if (signal.aborted || this.#sessions.get(agentId) !== context) return undefined
      const bySpace = new Map<string, PreparedCall>()
      for (const value of resolved) {
        if (value !== undefined && !bySpace.has(value.space)) bySpace.set(value.space, value)
      }
      const pending = [...bySpace.values()]
      let pendingIndex = 0
      const recallWorker = async () => {
        while (
          !signal.aborted &&
          pendingIndex < pending.length &&
          this.#sessions.get(agentId) === context
        ) {
          const prepared = pending[pendingIndex++]
          try {
            // oxlint-disable-next-line no-await-in-loop -- Each of the four workers owns one in-flight recall.
            const value = await this.#track(this.#executeResolved(prepared, request))
            if (value.result.items?.length || value.result.context?.length) selections.push(value)
          } catch (error) {
            if (!targetUnavailable(error)) incomplete = true
          } finally {
            prepared.close?.()
          }
        }
      }
      await Promise.all(Array.from({ length: Math.min(4, pending.length) }, recallWorker))
      if (signal.aborted || this.#sessions.get(agentId) !== context) return undefined
      // Re-observe workspace evidence *after* the slowest search. A registration
      // alone cannot tell whether a root or its upstream was replaced in place.
      await Promise.all(
        selections.map(async (selection) => {
          if (selection.route.target.kind !== 'workspace') return
          try {
            await selection.verify()
          } catch {
            selection.result.items = []
            selection.result.context = []
          }
        }),
      )
      if (signal.aborted || this.#sessions.get(agentId) !== context) return undefined
      const key = store.snapshotKey
      for (const selection of selections) this.#filterCurrent(selection)
      const rendered = context.render(selections, plan.limit, plan.bytes)
      stagedForHost = true
      if (rendered === undefined) return incomplete ? { ...staged, incomplete } : staged
      const bindings = [...rendered.selections].map(
        ({ route, space, binding }) =>
          [formatTarget(route.target), identityToken(space, binding)] as const,
      )
      return {
        taskId: plan.taskId,
        refresh: plan.refresh,
        ...(incomplete ? { incomplete } : {}),
        fragment: {
          text: rendered.text,
          snapshot: {
            agent: agentId,
            role: child ? 'reader' : 'writer',
            key,
            bindings,
            dedup: rendered.dedup,
          },
        },
        settle(kept) {
          if (kept) return
          rendered.discard()
          plan.retry()
        },
      }
    } finally {
      for (const close of cleanups) close()
      if (!stagedForHost) plan.retry()
    }
  }

  deliveryDrained(): boolean {
    return pendingMemoryReceipts(this.#directory).length === 0
  }

  async close(): Promise<void> {
    this.#sessions.clear()
    this.#shutdown.abort()
    await Promise.allSettled(this.#inFlight)
    this.#store?.close()
  }
}
