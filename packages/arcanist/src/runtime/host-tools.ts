import { MAX_PROGRAM_BYTES } from 'sigil'

import { CoreError } from '#arcanist/domain/errors'
import { isRecord } from '#arcanist/domain/json'
import { BudgetError } from '#arcanist/runtime/budget'
import { interactionUnavailable } from '#arcanist/runtime/foreground'
import {
  hostFailure,
  hostRule,
  hostToolEntries,
  projectHostValue,
} from '#arcanist/runtime/host-tool-policy'
import { programBytes } from '#arcanist/tools/produced'

import type { Json } from '#arcanist/domain/errors'
import type { HostRule } from '#arcanist/runtime/host-tool-policy'
import type { Produced } from '#arcanist/tools/produced'
import type { CallContext } from '#arcanist/tools/spec'

/** A name currently callable by the authenticated Agent, with its native input schema. */
export interface HostMethod {
  readonly name: string
  readonly description: string
  readonly parameters: unknown
  /** Controller-only registration identity; never serialize it to a guest or a node. */
  readonly token: string
}

export interface HostTools {
  list(call: CallContext, destination?: string): readonly HostMethod[]
  invoke(
    call: CallContext,
    name: string,
    args: unknown,
    destination?: string,
    token?: string,
  ): Promise<Produced>
}

export interface HostToolRegistration extends HostMethod {
  readonly managed: boolean
}

export type HostToolResult =
  | { readonly value: Json; readonly error?: never }
  | { readonly error: { readonly code?: string; readonly message: string }; readonly value?: never }

export interface HostDispatch {
  readonly call: CallContext
  readonly method: HostToolRegistration
  readonly args: Readonly<Record<string, unknown>>
  readonly destination?: string
  readonly signal: AbortSignal
  /** Recheck authority at the native pipeline's last lookup before the body. */
  readonly check: () => void
  readonly checkDelivery: () => void
  readonly question: boolean
  /** Native approvals and questions share the foreground hold, not the hard deadline. */
  readonly interact: (signal: AbortSignal, requestedMs?: number) => HostInteraction
}

export interface HostInteraction {
  readonly signal: AbortSignal
  check(): void
  wait<T>(answer: () => Promise<T>): Promise<T>
  close(): void
}

/** Deployment supplies live identity, definitions and execution, not the exposure matrix. */
export interface HostToolPort {
  active(call: CallContext): boolean
  inRequest(call: CallContext): boolean
  isRoot(call: CallContext): boolean
  lookup(call: CallContext, name: string): HostToolRegistration | undefined
  dispatch(request: HostDispatch): Promise<HostToolResult>
}

const QUESTION_DEFAULT_MS = 60_000
const QUESTION_MAX_MS = 90_000
const QUESTION_RETURN_MS = 250

function questionTimeout(): CoreError {
  return new CoreError('interaction_timeout', 'The question expired before the user answered')
}

function questionWindow(
  call: CallContext,
  signal: AbortSignal,
  requestedMs = QUESTION_DEFAULT_MS,
): HostInteraction {
  const execution = call.execution
  if (execution === undefined) throw interactionUnavailable()
  signal.throwIfAborted()
  const ms = Math.floor(
    Math.min(requestedMs, QUESTION_MAX_MS, execution.remainingMs - QUESTION_RETURN_MS),
  )
  if (ms < 1) throw interactionUnavailable()
  const release = execution.interact()
  const deadline = performance.now() + ms
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(questionTimeout()), ms)
  timer.unref()
  const lifetime = AbortSignal.any([signal, controller.signal])
  const check = () => {
    lifetime.throwIfAborted()
    if (performance.now() >= deadline) throw questionTimeout()
  }
  return {
    signal: lifetime,
    check,
    async wait(answer) {
      check()
      const cancelled = Promise.withResolvers<never>()
      const abort = () => cancelled.reject(lifetime.reason)
      lifetime.addEventListener('abort', abort, { once: true })
      try {
        // The native blocking answerer need not honor its signal. Observe, but never
        // deliver, a late settlement; the owning call releases the foreground hold.
        const answered = Promise.resolve().then(() => {
          check()
          return answer()
        })
        return await Promise.race([cancelled.promise, answered])
      } finally {
        lifetime.removeEventListener('abort', abort)
        check()
      }
    },
    close() {
      clearTimeout(timer)
      release()
    },
  }
}

function unavailable(): CoreError {
  return new CoreError('target_denied', 'Host tool is not available to this caller')
}

function stale(beforeDispatch = true): CoreError {
  return new CoreError('precondition_failed', 'Host tool registration changed; discover it again', {
    reason: 'stale_registration',
    ...(beforeDispatch ? { dispatched: false } : {}),
  })
}

function checkCaller(call: CallContext): void {
  call.signal.throwIfAborted()
  call.checkOrigin?.()
  call.bridge?.checkOrigin()
}

function checkBudget(value: Json, call: CallContext): number {
  const bytes = programBytes(value)
  if (bytes > Math.min(call.program?.maxBytes ?? MAX_PROGRAM_BYTES, MAX_PROGRAM_BYTES)) {
    throw new CoreError('result_too_large', 'Host tool result exceeds the program byte limit', {
      reason: 'program_bytes',
    })
  }
  return bytes
}

export function createHostTools(port: HostToolPort): HostTools {
  function eligible(call: CallContext, rule: HostRule, destination: string | undefined): boolean {
    if (destination !== undefined && rule.remote === undefined) return false
    if (rule.mode === 'question') {
      return (
        port.isRoot(call) &&
        port.inRequest(call) &&
        call.execution !== undefined &&
        !call.execution.background &&
        call.execution.remainingMs > QUESTION_RETURN_MS
      )
    }
    return rule.mode !== 'request' || port.inRequest(call)
  }

  function lookup(
    call: CallContext,
    name: string,
    rule: HostRule,
  ): HostToolRegistration | undefined {
    const method = port.lookup(call, name)
    return rule.managed === true && method?.managed !== true ? undefined : method
  }

  return {
    list(call, destination) {
      checkCaller(call)
      if (!port.active(call)) return []
      const methods: HostMethod[] = []
      for (const [name, rule] of hostToolEntries) {
        if (!eligible(call, rule, destination)) continue
        const method = lookup(call, name, rule)
        if (method !== undefined) {
          const { token, description, parameters } = method
          methods.push({ name, token, description, parameters })
        }
      }
      return methods
    },
    async invoke(call, name, args, destination, token) {
      checkCaller(call)
      const rule = hostRule(name)
      if (rule === undefined || (destination !== undefined && rule.remote === undefined)) {
        throw unavailable()
      }
      const checkAccess = () => {
        checkCaller(call)
        if (!port.active(call)) throw unavailable()
        if (eligible(call, rule, destination)) return
        throw rule.mode === 'question' ? interactionUnavailable() : unavailable()
      }
      checkAccess()
      const method = lookup(call, name, rule)
      if (method === undefined || (token !== undefined && method.token !== token)) {
        throw token === undefined ? unavailable() : stale()
      }
      if (!isRecord(args)) {
        throw new CoreError('bad_frame', 'Host tool arguments must be a JSON object')
      }
      if (destination !== undefined && rule.remote === 'message' && args.agent !== 'lead') {
        throw new CoreError('target_denied', 'Node scripts may only send a message to lead')
      }

      const budget = call.bridge?.budget ?? call.program?.budget
      const check = () => {
        checkAccess()
        if (lookup(call, name, rule)?.token !== method.token) throw stale()
      }
      const checkDelivery = () => {
        checkCaller(call)
        if (!port.active(call)) throw unavailable()
        if (lookup(call, name, rule)?.token !== method.token) throw stale(false)
      }
      try {
        const lease = await budget?.acquire({
          agent: call.agentId,
          service: 'host',
          signal: call.signal,
        })
        let completed = false
        try {
          check()
          const signal = lease?.signal ?? call.signal
          signal.throwIfAborted()
          lease?.markDispatched()
          const result = await port.dispatch({
            call,
            method,
            args,
            destination,
            signal,
            check,
            checkDelivery,
            question: rule.mode === 'question',
            interact: (interactionSignal, requestedMs) =>
              questionWindow(call, interactionSignal, requestedMs),
          })
          signal.throwIfAborted()
          // Do not deliver through a revoked channel, even if the tool had already committed.
          checkDelivery()
          if (result.error !== undefined) {
            throw hostFailure(result.error, destination !== undefined, rule.mode === 'question')
          }
          const disclosure =
            rule.mode === 'question'
              ? 'answers'
              : destination === undefined
                ? undefined
                : rule.remote
          const value = projectHostValue(result.value, disclosure)
          const bytes = checkBudget(value, call)
          completed = true
          lease?.complete(bytes)
          return { value, program: { status: 'complete', value } }
        } finally {
          if (!completed) lease?.release()
        }
      } catch (error) {
        if (!(error instanceof BudgetError) || error.code === 'lease') throw error
        if (error.code === 'bytes') throw new CoreError('result_too_large', error.message)
        if (error.code === 'timeout') throw new CoreError('timeout', error.message)
        if (error.code === 'aborted' || error.code === 'closed') {
          throw new CoreError('cancelled', error.message)
        }
        throw new CoreError('precondition_failed', error.message)
      }
    },
  }
}
