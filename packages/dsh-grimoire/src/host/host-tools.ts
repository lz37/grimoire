import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'

import { ToolCallId } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import {
  projectToolSchema,
  ToolCompositionError,
  ToolRegistryUnavailableError,
} from '@deepseek-ai/dsh-tools'
import { ToolStep } from '@deepseek-ai/dsh-tools/pipeline'
import { CoreError, createHostTools } from 'arcanist'

import { installHostQuestions, prepareHostQuestion } from '#dsh-grimoire/host/host-tools-question'

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {
  ToolDefinition,
  ToolDispatchExecution,
  ToolExecutionResult,
  ToolRunContext,
} from '@deepseek-ai/dsh-tools'
import type { CallContext, HostDispatch, HostToolRegistration, HostTools } from 'arcanist'

interface ForegroundRequest {
  readonly signal: AbortSignal
  readonly run: <T>(action: () => T) => T
  readonly deferContext: ToolRunContext['deferContext']
  readonly concludeTurn: ToolRunContext['concludeTurn']
}

class HostToolContext {
  readonly agent: Agent | undefined
  readonly step: ToolStep | undefined
  #foreground?: ForegroundRequest

  constructor(exec: ToolRunContext) {
    this.agent = exec.agent
    this.step = exec.toolStep
    this.#foreground = {
      signal: exec.signal,
      run: AsyncLocalStorage.snapshot(),
      deferContext: (message) => exec.deferContext(message),
      concludeTurn: () => exec.concludeTurn(),
    }
  }

  foreground(call: CallContext): ForegroundRequest | undefined {
    const request = this.#foreground
    return request !== undefined && !request.signal.aborted && call.execution?.background !== true
      ? request
      : undefined
  }

  close(): void {
    // Detached Jobs keep their Agent and declarations, not the initiating request's ALS or callbacks.
    this.#foreground = undefined
  }
}

/** Capture only in the original dsh tool body, never at a socket or guest callback. */
export function captureHostToolContext(exec: ToolRunContext): { context: object; close(): void } {
  const context = new HostToolContext(exec)
  return { context, close: () => context.close() }
}

interface DshHostToolsOptions {
  readonly isRoot: (agentId: string) => boolean
  /** Match an exact Grimoire-owned definition, not a tool's spelling or schema. */
  readonly isManaged: (definition: ToolDefinition) => boolean
}

interface Seat {
  readonly agent: Agent
  readonly context: HostToolContext
}

interface Registration extends HostToolRegistration {
  readonly definition: ToolDefinition
}

interface DispatchFence {
  readonly check: () => void
  readonly foreground: boolean
  holdApproval(): void
  around(
    exec: ToolDispatchExecution,
    next: () => Promise<ToolExecutionResult>,
  ): Promise<ToolExecutionResult>
}

function changed(): CoreError {
  return new CoreError('precondition_failed', 'Host tool registration changed; discover it again', {
    reason: 'stale_registration',
    dispatched: false,
  })
}

export function createDshHostTools(ctx: Context, options: DshHostToolsOptions): HostTools {
  const registrations = new WeakMap<Agent, Map<string, Registration>>()
  const pending = new Map<string, DispatchFence>()
  const ask = installHostQuestions(ctx)
  let open = true
  ctx.effect(() => () => {
    open = false
  })

  ctx.on('tools/change', () => {
    const agents = ctx.get('agents')
    if (agents === undefined) return
    for (const agent of agents.list()) {
      const pinned = registrations.get(agent)
      if (pinned === undefined) continue
      for (const [name, registration] of pinned) {
        try {
          if (visible(agent, name) === registration.definition) continue
        } catch {
          // An ambiguous or unavailable registration has lost its identity.
        }
        pinned.delete(name)
      }
    }
  })
  ctx.on(
    'tools/pre-execute',
    async (exec, next) => {
      const fence = pending.get(exec.callId)
      if (fence === undefined) return next()
      fence.check()
      const decision = await next()
      fence.check()
      if (decision.kind === 'ask') {
        if (!fence.foreground) {
          return {
            kind: 'deny',
            reason: 'Host tool approval requires an active foreground request',
            info: { name: 'ApprovalError', code: 'APPROVAL_UNAVAILABLE' },
          }
        }
        fence.holdApproval()
      }
      return decision
    },
    { global: true, prepend: true },
  )

  ctx.on(
    'tools/execute',
    (exec, next) => {
      const fence = pending.get(exec.callId)
      return fence === undefined ? next() : fence.around(exec, next)
    },
    { global: true, prepend: true },
  )

  function seat(call: CallContext): Seat | undefined {
    if (!open) return undefined
    const bound = call.hostContext
    if (!(bound instanceof HostToolContext)) return undefined
    const agent = bound.agent
    if (
      agent === undefined ||
      agent !== call.agentInstance ||
      agent.id !== call.agentId ||
      ctx.get('agents')?.get(SessionId(call.agentId)) !== agent
    )
      return undefined
    return { agent, context: bound }
  }

  function visible(agent: Agent, name: string): ToolDefinition | undefined {
    const tools = agent.ctx.get('tools')
    if (tools === undefined) return undefined
    try {
      // Root visibility (not getRegistration alone) clips PTC-only, masked, and withdrawn tools.
      const entry = tools.get(name, agent)
      if (entry === undefined) return undefined
      if (options.isManaged(entry)) return entry
      // A native capability must be the live registration itself, not a registry-derived
      // executable on a selected host. The operator's loaded composition owns these registrations.
      return entry.host === 'independent' && tools.getRegistration(name, agent) === entry
        ? entry
        : undefined
    } catch (error) {
      if (error instanceof ToolRegistryUnavailableError) return undefined
      if (error instanceof ToolCompositionError) {
        throw new CoreError('upstream_error', 'Host tool registry is misconfigured')
      }
      throw error
    }
  }

  function resolve({ agent, context }: Seat, name: string): Registration | undefined {
    let pinned = registrations.get(agent)
    let definition
    try {
      definition = visible(agent, name)
    } catch (error) {
      pinned?.delete(name)
      throw error
    }
    // Included native registries can withdraw visibility without a tools/change notification.
    if (pinned?.get(name)?.definition !== definition) pinned?.delete(name)
    if (definition === undefined || context.step?.declares(definition) === false) return undefined
    if (pinned === undefined) {
      pinned = new Map()
      registrations.set(agent, pinned)
    }
    const current = pinned.get(name)
    const managed = options.isManaged(definition)
    if (current?.definition === definition && current.managed === managed) return current
    const { description, parameters } = projectToolSchema(definition, false)
    const registration = {
      definition,
      name,
      description,
      parameters,
      token: randomUUID(),
      managed,
    }
    pinned.set(name, registration)
    return registration
  }

  async function dispatch(request: HostDispatch) {
    const { call, method, signal } = request
    const current = seat(call)
    if (current === undefined) throw changed()
    const { agent, context } = current
    const tools = agent.ctx.get('tools')
    const registration = resolve(current, method.name)
    if (tools === undefined || registration?.token !== method.token) throw changed()
    const { definition } = registration

    const question = request.question
      ? prepareHostQuestion(definition.parameters, request)
      : undefined
    const args = JSON.stringify(question?.args ?? request.args)
    const callId = ToolCallId(`grimoire-host-${randomUUID()}`)
    const foreground = context.foreground(call)
    const approvalDeadline = new AbortController()
    let approval: { close(): void; check(): void } | undefined
    let inDispatch = false
    let bodyAdmitted = false
    let refused: { readonly error: unknown } | undefined
    const reject = (error: unknown): never => {
      refused ??= { error }
      throw refused.error
    }
    const check = (): void => {
      if (refused !== undefined) throw refused.error
      try {
        request.check()
        if (foreground !== undefined && context.foreground(call) !== foreground) {
          throw new CoreError('cancelled', 'Host tool lost its initiating request before dispatch')
        }
      } catch (error) {
        reject(error)
      }
    }
    function finishApproval(): void {
      const held = approval
      if (held === undefined) return
      approval = undefined
      try {
        held.check()
      } catch (error) {
        reject(error)
      } finally {
        held.close()
      }
    }
    // dsh consults declares at classification, preparation and at the actual body lookup,
    // after its asynchronous policy, approval and around-dispatch wrappers.
    const toolStep = ToolStep.capture({ getAll: () => [definition] }, agent)
    toolStep.declares = (entry) => {
      check()
      if (entry !== definition) return false
      if (inDispatch) bodyAdmitted = true
      return true
    }

    pending.set(callId, {
      check,
      foreground: foreground !== undefined && call.execution !== undefined,
      holdApproval() {
        try {
          const hold = request.interact(signal)
          const abort = () => {
            refused ??= { error: hold.signal.reason }
            approvalDeadline.abort(hold.signal.reason)
            approval?.close()
            approval = undefined
          }
          hold.signal.addEventListener('abort', abort, { once: true })
          approval = {
            check: () => hold.check(),
            close() {
              hold.signal.removeEventListener('abort', abort)
              hold.close()
            },
          }
        } catch (error) {
          reject(error)
        }
      },
      async around(exec, next) {
        finishApproval()
        check()
        if (exec.agent !== agent || exec.definition !== definition) reject(changed())
        inDispatch = true
        if (question === undefined) return next()
        try {
          return await ask(
            {
              exec,
              destination: request.destination,
              requestedMs: question.requestedMs,
              interact: request.interact,
              check,
              bodyStarted: () => bodyAdmitted,
            },
            next,
          )
        } catch (error) {
          return reject(error)
        }
      },
    })

    try {
      check()
      const execute = () =>
        tools.execute({
          agent,
          calls: [{ type: 'tool-call', id: callId, name: method.name, arguments: args }],
          signal: AbortSignal.any([signal, approvalDeadline.signal]),
          toolStep,
        })
      // All policy, approvals, native UI events and cancellation stay in the real batch pipeline.
      // No synthetic root tool log: it has no matching model tool-call block.
      const batch = await (foreground === undefined
        ? ctx.agents.withoutInitiator(execute)
        : foreground.run(execute))
      finishApproval()
      if (refused !== undefined) throw refused.error
      signal.throwIfAborted()
      const result = batch.results[0]?.result
      if (result === undefined)
        throw new CoreError('upstream_error', 'Host tool returned no outcome')
      if (!bodyAdmitted && result.error?.info?.code === 'UNKNOWN_TOOL') throw changed()
      request.checkDelivery()
      const receiver = context.foreground(call)
      if (receiver !== undefined) {
        for (const message of batch.additionalContexts) receiver.deferContext(message)
        if (batch.concluded) receiver.concludeTurn()
      }
      if (result.isError)
        return { error: { code: result.error.info?.code, message: result.error.message } }
      return { value: result.value }
    } finally {
      pending.delete(callId)
      approval?.close()
    }
  }

  return createHostTools({
    active: (call) => seat(call) !== undefined,
    inRequest(call) {
      const current = seat(call)
      if (
        current === undefined ||
        current.context.step === undefined ||
        current.agent.status !== 'running'
      )
        return false
      return (
        current.context.foreground(call)?.run(() => ctx.agents.currentInitiator()) === current.agent
      )
    },
    isRoot: (call) => options.isRoot(call.agentId),
    lookup(call, name) {
      const current = seat(call)
      return current === undefined ? undefined : resolve(current, name)
    },
    dispatch,
  })
}
