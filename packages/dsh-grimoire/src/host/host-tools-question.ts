import { AsyncLocalStorage } from 'node:async_hooks'

import { CoreError } from 'arcanist'

import type { Context } from '@deepseek-ai/cordis'
import type { ToolDispatchExecution, ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import type { AskUserQuestionRequestEvent } from '@deepseek-ai/dsh-user-questions/types'
import type { HostDispatch } from 'arcanist'

function record(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function prepareHostQuestion(
  parameters: unknown,
  request: HostDispatch,
): {
  readonly args: HostDispatch['args']
  readonly requestedMs?: number
} {
  const { args } = request
  const timed =
    record(parameters) &&
    record(parameters.properties) &&
    Object.hasOwn(parameters.properties, 'timeout')
  const timeout = args.timeout
  const valid =
    timeout === undefined ||
    timeout === -1 ||
    (typeof timeout === 'number' &&
      Number.isInteger(timeout) &&
      timeout > 0 &&
      timeout <= 2_147_483)
  // Use the timed tool's blocking form, also bounded by Grimoire's independent clock.
  // Its native finite form returns pending and can steer a later answer into a new turn.
  const input = timed && valid ? { ...args, timeout: -1 } : args
  const requestedMs =
    timed && valid && typeof timeout === 'number'
      ? timeout === -1
        ? 90_000
        : timeout * 1_000
      : undefined
  return { args: input, requestedMs }
}

interface QuestionCall {
  readonly exec: ToolDispatchExecution
  readonly destination?: string
  readonly requestedMs?: number
  readonly interact: HostDispatch['interact']
  readonly check: () => void
  readonly bodyStarted: () => boolean
  opened: boolean
  refusal?: { readonly error: unknown }
}

export function installHostQuestions(ctx: Context) {
  const ownership = new AsyncLocalStorage<QuestionCall>()
  ctx.on(
    'user-questions/request',
    async (event: AskUserQuestionRequestEvent, next) => {
      const call = ownership.getStore()
      if (
        call === undefined ||
        call.exec.agent !== event.agent ||
        call.opened ||
        !call.bodyStarted() ||
        (event.wait !== undefined && event.wait.callId !== call.exec.callId)
      )
        return next()

      call.opened = true
      const fail = (error: unknown): never => {
        call.refusal = { error }
        throw error
      }
      if (event.signal === undefined || event.wait?.timed === true || event.timeout !== undefined) {
        return fail(
          new CoreError(
            'interaction_unavailable',
            'Host question is not a cancellable blocking request',
          ),
        )
      }

      const revoked = new AbortController()
      let interaction
      try {
        call.check()
        interaction = call.interact(
          AbortSignal.any([event.signal, revoked.signal]),
          call.requestedMs,
        )
      } catch (error) {
        return fail(error)
      }
      const stopChanges = ctx.on('tools/change', () => {
        try {
          call.check()
        } catch (error) {
          revoked.abort(error)
        }
      })
      const stopOwner = ctx.on('agent/disposed', ({ agent }) => {
        if (agent === event.agent)
          revoked.abort(new CoreError('cancelled', 'The asking Agent was disposed'))
        return undefined
      })
      const stop = ctx.effect(
        () => () => revoked.abort(new CoreError('cancelled', 'Host tools were disposed')),
      )
      // There is no matching direct transcript row. An unkeyed native card closes
      // its live request when dismissed, rather than hiding a still-answerable card.
      delete event.wait
      event.signal = interaction.signal
      if (call.destination !== undefined) {
        const prefix = `Your answer will be sent to the script on ${JSON.stringify(call.destination)}.\n\n`
        event.questions = event.questions.map((question) => ({
          ...question,
          question: prefix + question.question,
        }))
      }
      try {
        return await interaction.wait(next)
      } catch (error) {
        // Native answerer failures keep their own dsh error identity. Only override
        // those results for a controller-owned cancellation or card deadline.
        try {
          interaction.check()
        } catch (cancelled) {
          return fail(cancelled)
        }
        throw error
      } finally {
        stopChanges()
        stopOwner()
        // Do not restore the old, live signal on the forwarded event. An answerer
        // that ignores cancellation may still retain that object after settlement.
        interaction.close()
        await stop()
      }
    },
    { global: true, prepend: true },
  )

  return async (
    input: Omit<QuestionCall, 'opened' | 'refusal'>,
    next: () => Promise<ToolExecutionResult>,
  ) => {
    const call: QuestionCall = { ...input, opened: false }
    const result = await ownership.run(call, next).catch((error: unknown) => {
      if (call.refusal !== undefined) throw call.refusal.error
      throw error
    })
    if (call.refusal !== undefined) throw call.refusal.error
    if (!call.opened && !result.isError) {
      throw new CoreError('upstream_error', 'Host tool did not open a native question')
    }
    return result
  }
}
