import { MemoryError, createMemoryService, pendingMemoryReceipts } from 'legendlore'

import { CoreError } from '#arcanist/domain/errors'
import { isRecord } from '#arcanist/domain/json'
import { formatTarget } from '#arcanist/domain/target'
import { ProjectBindings, unavailable } from '#arcanist/memory/binding'
import { MemoryContext } from '#arcanist/memory/context'
import { memoryRequestAccess } from '#arcanist/memory/visibility'

import type {
  LegendContext,
  MemoryDelivery,
  MemoryOptions,
  MemoryRequest,
  MemoryResult,
  MemoryService,
} from 'legendlore'

import type { AgentAccessStore } from '#arcanist/domain/access'
import type { BindingPorts, ProjectBinding } from '#arcanist/memory/binding'
import type { MemoryMessage, Selection } from '#arcanist/memory/context'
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

interface PreparedCall {
  readonly call: MemoryCall
  readonly space: string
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

export function createMemoryRuntime(
  host: MemoryHost,
  directory: string,
  config: MemoryConfig,
): MemoryRuntime | undefined {
  return config.enabled === false ? undefined : new MemoryRuntime(host, directory, config)
}

/** One lifetime per plugin. Only host-confirmed live claims can start or finish work. */
export class MemoryRuntime implements MemoryPort {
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
    this.#autoRecall = config.autoRecall !== false
    this.#rootReflect = config.rootRecall === 'reflect'
    this.#childReflect = config.childRecall === 'reflect'
    this.#mentalModels = config.mentalModels === true
    this.#bindings = new ProjectBindings(host, directory, config.projects ?? [], config.machines)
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

  #check(agentId: string, route: MemoryBinding, signal: AbortSignal): () => void {
    const active = this.capture(agentId)
    return () => {
      active()
      if (signal.aborted) throw new CoreError('cancelled', 'Memory call cancelled.')
      this.#host.arcanist().checkMemory(agentId, route)
      if (!this.#bindings.candidate(route)) unavailable()
    }
  }

  async prepare(route: MemoryBinding, agentId: string, signal: AbortSignal): Promise<boolean> {
    const session = this.#sessions.get(agentId)
    if (!session) return false
    const key = formatTarget(route.target)
    try {
      const check = this.#check(agentId, route, signal)
      const identity = await this.#bindings.resolve(route, agentId, signal, check)
      check()
      identity.check?.()
      if (route.registration) session.verified.set(key, route.registration)
      return true
    } catch {
      if (session.verified.get(key) === route.registration) session.verified.delete(key)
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
    const validate = this.#check(agentId, call, signal)
    const canWrite = this.canWrite(agentId)
    const authorize = () => {
      validate()
      call.check()
      if (
        (canWrite || memoryRequestAccess(request.action) === 'write') &&
        !this.canWrite(agentId)
      ) {
        throw new CoreError('target_denied', 'Only the root can change memory.')
      }
    }
    const identity = await this.#bindings.resolve(call, agentId, signal, authorize)
    const check = () => {
      authorize()
      identity.check?.()
    }
    check()
    const verify = async (scope?: AbortSignal) => {
      check()
      if (scope?.aborted) {
        check()
        throw new CoreError('cancelled', 'Memory verification cancelled.')
      }
      if (call.target.kind === 'workspace') {
        const probeSignal = scope === undefined ? signal : AbortSignal.any([signal, scope])
        try {
          const now = await this.#bindings.resolve(call, agentId, probeSignal, check)
          if (scope?.aborted && !signal.aborted) {
            throw new CoreError('cancelled', 'Memory verification cancelled.')
          }
          if (now.binding !== identity.binding) unavailable()
        } catch (error) {
          if (scope?.aborted && !signal.aborted) {
            throw new CoreError('cancelled', 'Memory verification cancelled.')
          }
          throw error
        }
      }
      check()
    }
    const store = (this.#store ??= createMemoryService(
      this.#directory,
      this.#options,
      this.#host.delivery,
    ))
    const ctx: LegendContext = {
      ...identity,
      signal,
      canWrite,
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
    return { call, space: identity.space, check, verify, canWrite, store, ctx }
  }

  async #executeResolved(prepared: PreparedCall, request: MemoryRequest): Promise<Selection> {
    const { call, space, check, verify, canWrite, store, ctx } = prepared
    const result =
      request.action === 'recall' && request.receipt !== undefined
        ? await store.status(ctx, request.receipt)
        : await store.execute(ctx, request)
    if (request.action === 'recall' && !request.automatic) await verify()
    else check()
    // A read-only recipient does not receive write affordances from a root's record.
    if (!canWrite && result.items) {
      for (const item of result.items) item.actions = []
    }
    return {
      route: call,
      space,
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
  ): Promise<string | undefined> {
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
    if (!plan.routes.length) {
      plan.admit()
      return undefined
    }
    const active = this.capture(agentId)
    let timeoutMs = 900
    try {
      const store = (this.#store ??= createMemoryService(
        this.#directory,
        this.#options,
        this.#host.delivery,
      ))
      const configured = store.requestTimeoutMs
      if (typeof configured === 'number' && Number.isSafeInteger(configured) && configured > 0) {
        timeoutMs = Math.min(configured, 2_147_483_647)
      }
    } catch {
      // Automatic recall remains best effort; the worker reports provider failures.
    }
    const signal = AbortSignal.any([parent, this.#shutdown.signal])
    const cleanups: (() => void)[] = []
    const request: MemoryRequest = {
      action: 'recall',
      automatic: true,
      query: plan.query,
      limit: plan.limit,
      ...(plan.enhance === undefined ? {} : { enhance: plan.enhance }),
    }
    const resolved: (PreparedCall | undefined)[] = []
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
        } catch {
          close()
          // One unavailable scope must neither fail the step nor widen the search.
        }
      }
    }
    const selections: Selection[] = []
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
          } catch {
            // One unavailable scope must neither fail the step nor widen the search.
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
      for (const selection of selections) this.#filterCurrent(selection)
      return context.render(selections, plan.limit, plan.bytes)
    } finally {
      for (const close of cleanups) close()
      if (parent.aborted) plan.retry()
      else if (this.#sessions.get(agentId) === context) plan.admit()
    }
  }

  deliveryDrained(): boolean {
    return pendingMemoryReceipts(this.#directory).length === 0
  }

  async close(): Promise<void> {
    this.#sessions.clear()
    this.#shutdown.abort()
    await Promise.allSettled(this.#inFlight)
    this.#bindings.close()
    this.#store?.close()
  }
}
