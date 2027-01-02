import { randomUUID } from 'node:crypto'

import { CompactionId, ManualCompactionError } from '@deepseek-ai/dsh-compaction'
import { isAgentLoopRequest, LlmError } from '@deepseek-ai/dsh-llm'
import { SessionLogOffset } from '@deepseek-ai/dsh-session'
import { estimateToolsTokens } from '@deepseek-ai/dsh-token-meter/estimate'

import { beforeCompact } from '#modify-memory/lifecycle'
import { ResponsesAdapter } from '#modify-memory/native/adapter'
import { checkpointTokens, inspectBudget } from '#modify-memory/native/budget'
import { compactWindow } from '#modify-memory/native/compact'
import { Config, resolveConfig } from '#modify-memory/native/config'
import {
  appendWindow,
  commitWindow,
  coverageSpan,
  covers,
  History,
  messageIds,
} from '#modify-memory/native/history'
import { buildInput } from '#modify-memory/native/input'
import { authorize, invalidResponse } from '#modify-memory/native/transport'

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { CommandId } from '@deepseek-ai/dsh-commands/types'
import type { CompactionResult, ManualCompactAgentContext } from '@deepseek-ai/dsh-compaction'
import type { StreamChunk } from '@deepseek-ai/dsh-llm'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import type { ToolExecution } from '@deepseek-ai/dsh-tools'

import type { Binding, Output } from '#modify-memory/native/adapter'
import type { NativeModel } from '#modify-memory/native/config'
import type { WindowInspection, WindowReceipt } from '#modify-memory/native/history'

export { Config }
export const name = 'modify-memory-native'
export const inject = ['llm', 'agents', 'sessions']

export interface NativeCapabilities {
  readonly automatic: boolean
  readonly explicit: boolean
  readonly replay: boolean
  readonly threshold?: number
}

interface NativeResult extends CompactionResult {
  readonly before?: number
  readonly after?: number
}

export interface NativeCompaction {
  owns(provider: string | undefined): boolean
  supports(provider: string | undefined, model: string | undefined): NativeCapabilities
  inspectWindow(session: Session, signal?: AbortSignal): Promise<WindowInspection>
  /** Called from the current turn's pre-step boundary, before its input is admitted. */
  compactPressure(agent: Agent, turn: number, signal: AbortSignal): Promise<CompactionResult | null>
  /** The scheduler owns the idle maintenance reservation for this whole dispatch. */
  compactManual(
    agent: Agent,
    signal: AbortSignal,
    sourceCommandId?: CommandId,
  ): Promise<NativeResult | null>
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    modifyMemoryNative: NativeCompaction
  }
}

type AssistantEvent = SessionEvent<'assistant/message'>
type Pending = { readonly output: Output; assistant?: AssistantEvent }
type Staged = {
  readonly output: Output
  readonly assistant: AssistantEvent
  readonly compactionId: CompactionId
  work?: Promise<WindowReceipt>
}

const NO_NATIVE: NativeCapabilities = { automatic: false, explicit: false, replay: false }

function unsupported(message: string): LlmError {
  return LlmError.fromFailure({ code: 'NATIVE_UNSUPPORTED', message })
}

async function assertPressureBoundary(session: Session, turn: number): Promise<void> {
  let end = session.seq
  while (end > 0) {
    const start = SessionLogOffset(Math.max(0, end - 32))
    // oxlint-disable-next-line no-await-in-loop -- Read an earlier page only if the newer one contains no boundary.
    const events = await session.readEvents(start, end)
    const boundary = events.findLast(
      (event) =>
        event.type === 'turn/start' ||
        event.type === 'turn/end' ||
        event.type === 'step/start' ||
        event.type === 'step/end',
    )
    if (boundary !== undefined) {
      if (
        (boundary.type === 'turn/start' || boundary.type === 'step/end') &&
        boundary.data.turn === turn
      )
        return
      break
    }
    end = start
  }
  throw new ManualCompactionError(
    'busy',
    'Native pressure compaction requires an open turn between steps.',
  )
}

export function apply(ctx: Context, config: Config): void {
  const { models, credential } = resolveConfig(config)
  const history = new History()
  const lifetime = new AbortController()
  const bindings = new WeakMap<AbortSignal, Binding>()
  const pending = new WeakMap<Session, Pending>()
  const staged = new WeakMap<Session, Staged>()
  const pressure = new WeakSet<Session>()
  const log = ctx.logger(name)
  const adapter = new ResponsesAdapter(
    ctx,
    models,
    history,
    bindings,
    (output) => {
      pending.set(output.binding.session, { output })
    },
    lifetime.signal,
    config.compactThreshold,
    credential,
  )
  ctx.effect(() => () => {
    lifetime.abort(new Error('Native Responses plugin was unloaded.'))
  })
  ctx.llm.registerAdapter([config.provider], adapter)

  function publishStaged(session: Session): Promise<WindowReceipt> | undefined {
    const candidate = staged.get(session)
    if (candidate === undefined) return undefined
    candidate.work ??= history
      .publish(ctx.sessions, session, () => {
        const { assistant, output, compactionId } = candidate
        const target = output.binding
        target.request.signal?.throwIfAborted()
        lifetime.signal.throwIfAborted()
        const span = coverageSpan(session, assistant.seq)
        if (
          ctx.sessions.get(session.id) !== session ||
          span === undefined ||
          session.surface.contentGeneration !== target.contentGeneration
        ) {
          throw invalidResponse('The session changed before the staged native window committed.')
        }
        const owner = { compactionId, turn: assistant.data.turn }
        session.append('compaction/start', owner)
        try {
          return commitWindow(session, owner, span, output.route, 0)
        } catch (error: unknown) {
          session.append('compaction/end', {
            ...owner,
            error: 'Native Responses receipt was rejected.',
          })
          throw error
        }
      })
      .then((receipt) => {
        if (staged.get(session) === candidate) staged.delete(session)
        return receipt
      })
    return candidate.work
  }

  async function* boundStream(
    binding: Binding,
    signal: AbortSignal,
    next: () => AsyncIterable<StreamChunk>,
  ): AsyncGenerator<StreamChunk> {
    const { session, contentGeneration } = binding
    signal.throwIfAborted()
    lifetime.signal.throwIfAborted()
    if (
      ctx.sessions.get(session.id) !== session ||
      session.surface.contentGeneration !== contentGeneration
    ) {
      throw invalidResponse('The session changed before Native Responses dispatched.')
    }
    if (bindings.has(signal))
      throw invalidResponse('Native Responses cannot bind overlapping requests in the same step.')
    bindings.set(signal, binding)
    try {
      yield* next()
    } finally {
      bindings.delete(signal)
    }
  }

  ctx.on('llm/stream', (request, next) => {
    if (
      request.provider !== config.provider ||
      request.sessionId === undefined ||
      request.signal === undefined ||
      !isAgentLoopRequest(request)
    )
      return next()
    const session = ctx.sessions.get(request.sessionId)
    if (session === undefined)
      throw invalidResponse('Native Responses requires the active dsh Session.')
    return boundStream(
      { session, request, contentGeneration: session.surface.contentGeneration },
      request.signal,
      next,
    )
  })

  // After real assistant settlement, the first awaited host boundary seals the
  // window before any following provider request or tool body can observe it.
  ctx.on('agent/turn-stopping', async ({ agent }) => {
    await publishStaged(agent.session)
  })
  ctx.on(
    'agent/pre-step',
    async ({ agent }, next) => {
      await publishStaged(agent.session)
      return next()
    },
    { prepend: true },
  )
  ctx.on('tools/execute', async (exec: ToolExecution, next) => {
    if (exec.agent !== undefined && exec.parent === undefined)
      await publishStaged(exec.agent.session)
    return next()
  })

  ctx.on('session/event', (session, event) => {
    if (event.type === 'turn/end') staged.delete(session)
    if (event.type !== 'assistant/message' || event.data.interrupted === true) return
    const candidate = pending.get(session)
    const source = event.data.message.source
    if (
      candidate?.output.route.provider === source.provider &&
      candidate.output.route.model === source.model
    ) {
      candidate.assistant = event
    }
  })

  ctx.on('agent/assistant-stream', ({ agent, frame }) => {
    const { session } = agent
    if (frame.type === 'start') {
      pending.delete(session)
      return
    }
    if (frame.type !== 'end') return
    const candidate = pending.get(session)
    pending.delete(session)
    if (
      candidate?.assistant === undefined ||
      frame.outcome.kind !== 'committed' ||
      frame.outcome.eventType !== 'assistant/message' ||
      frame.outcome.seq !== candidate.assistant.seq
    )
      return
    const { output, assistant } = candidate
    const messageId = assistant.data.message.id
    const context = session.deriveMessages()
    if (
      output.binding.request.signal?.aborted ||
      lifetime.signal.aborted ||
      session.surface.contentGeneration !== output.binding.contentGeneration ||
      !output.binding.request.messages.every(
        (message, index) => context[index]?.id === message.id,
      ) ||
      context[output.binding.request.messages.length]?.id !== messageId
    )
      return
    try {
      if (output.compactAt === -1) {
        const usage = output.replayed ? assistant.data.usage : undefined
        const replayTokens =
          usage === undefined
            ? undefined
            : (usage.totalTokens ??
              usage.inputTokens +
                usage.outputTokens +
                (usage.cacheReadTokens ?? 0) +
                (usage.cacheWriteTokens ?? 0))
        appendWindow(session, {
          version: 1,
          route: output.route,
          items: output.items,
          messageId,
          ...(replayTokens === undefined ? {} : { replayTokens }),
        })
      } else {
        const covered = messageIds(output.binding.request.messages)
        covered.push(messageId)
        const compactionId = CompactionId(randomUUID())
        appendWindow(session, {
          version: 1,
          route: output.route,
          items: output.items.slice(output.compactAt),
          messageId,
          coverage: { compactionId, covered },
        })
        staged.set(session, { output, assistant, compactionId })
      }
    } catch {
      history.block(session)
      log.error('Native Responses could not record its completed provider output.')
    }
  })

  async function explicit(
    agent: ManualCompactAgentContext,
    signal: AbortSignal,
    turn: number | null,
    sourceCommandId?: CommandId,
  ): Promise<NativeResult | null> {
    const { session } = agent
    signal.throwIfAborted()
    history.assertWritable(session)
    const currentRoute = (): NativeModel | undefined => {
      const live = ctx.agents.get(session.id)
      if (agent !== live || ctx.sessions.get(session.id) !== session) return undefined
      const selected = live.model.current()
      return selected?.provider === config.provider ? models.get(selected.model) : undefined
    }
    const model = currentRoute()
    if (model === undefined || config.allowExplicitCompaction !== true) {
      throw unsupported(
        'Native Responses standalone compaction is not enabled for the current route.',
      )
    }
    const messages = session.deriveMessages()
    const generation = session.surface.contentGeneration
    const span = coverageSpan(session)
    if (span === undefined) return null
    const auth = await authorize(ctx, model.route.protocol, credential, signal)
    const route =
      auth.accountId === undefined ? model.route : { ...model.route, accountId: auth.accountId }
    const selected = ctx.agents.get(session.id)?.model.current()
    const header = session.requestHeader()
    const tools = header?.tools
    const plan = await history.plan(session, messages, route)
    const { input, newItems, instructions } = await buildInput(
      ctx,
      messages,
      {
        route,
        signal,
        images: model.info.inputModalities?.includes('image') === true,
      },
      plan,
      messages,
    )
    if (newItems === 0) return null
    const covered = messageIds(messages)
    const assertCurrent = (): void => {
      signal.throwIfAborted()
      if (
        currentRoute() !== model ||
        ctx.agents.get(session.id)?.model.current()?.reasoningEffort !==
          selected?.reasoningEffort ||
        session.surface.contentGeneration !== generation ||
        !covers(session.deriveMessages(), covered)
      ) {
        throw new ManualCompactionError(
          'changed',
          'The native compaction window changed before commit.',
        )
      }
    }
    // Explicit requests bypass llm/stream. Review the original IDs, including any
    // covered by a prior opaque window, after resolving credentials and attachments.
    await beforeCompact(ctx, {
      session,
      messages,
      signal,
      method: 'native',
      trigger: turn === null ? 'manual' : 'pressure',
    })
    if (turn !== null) await assertPressureBoundary(session, turn)
    assertCurrent()
    const compactionId = CompactionId(randomUUID())
    const owner = {
      compactionId,
      turn,
      ...(sourceCommandId === undefined ? {} : { sourceCommandId }),
    }
    const startSeq = session.append('compaction/start', owner).seq
    let installed = false
    let receipt: WindowReceipt
    let shadowedTokenCount: number
    let before: number | undefined
    let after: number | undefined
    try {
      const { items, usage: tokens } = await compactWindow(ctx, {
        route,
        input,
        signal,
        auth,
        ...(instructions === undefined ? {} : { instructions }),
        ...(tools === undefined ? {} : { tools }),
        ...(selected?.reasoningEffort === undefined
          ? {}
          : { reasoningEffort: selected.reasoningEffort }),
      })
      shadowedTokenCount =
        (tokens?.inputTokens ?? 0) +
        (tokens?.cacheReadTokens ?? 0) +
        (tokens?.cacheWriteTokens ?? 0)
      if (turn === null && tokens) {
        // Compare full windows. Standalone Responses omits tools; Codex already bills them.
        const toolTokens = estimateToolsTokens(header)
        if (shadowedTokenCount)
          before = shadowedTokenCount + (route.protocol === 'codex' ? 0 : toolTokens)
        after = checkpointTokens(items, tokens.outputTokens, messages[0], toolTokens)
      }
      assertCurrent()
      appendWindow(session, {
        version: 1,
        route,
        items,
        coverage: {
          compactionId,
          covered,
          ...(tokens?.outputTokens ? { outputTokens: tokens.outputTokens } : {}),
        },
      })
      receipt = await history.publish(ctx.sessions, session, async () => {
        if (route.protocol === 'codex') {
          const current = await authorize(ctx, route.protocol, credential, signal)
          if (current.accountId !== route.accountId) {
            throw new ManualCompactionError(
              'changed',
              'The Codex account changed before compaction committed.',
            )
          }
        }
        assertCurrent()
        const committed = commitWindow(session, owner, span, route, shadowedTokenCount)
        installed = true
        return committed
      })
    } catch (error: unknown) {
      if (!installed && ctx.sessions.get(session.id) === session) {
        session.append('compaction/end', {
          ...owner,
          error: 'Native Responses compaction did not install a new window.',
        })
      }
      throw error
    }
    return {
      compactionId,
      startSeq,
      ...receipt,
      ...(sourceCommandId === undefined ? {} : { sourceCommandId }),
      summary: [],
      ...span,
      shadowedTokenCount,
      ...(turn === null ? { before, after } : {}),
    }
  }

  const service: NativeCompaction = {
    owns: (provider) => provider === config.provider,
    supports(provider, model) {
      if (provider !== config.provider || model === undefined || !models.has(model))
        return NO_NATIVE
      return {
        automatic: config.compactThreshold !== undefined,
        explicit: config.allowExplicitCompaction === true,
        replay: true,
        ...(config.compactThreshold === undefined ? {} : { threshold: config.compactThreshold }),
      }
    },
    async inspectWindow(session, signal) {
      const live = ctx.agents.get(session.id)
      const selected = live?.model.current()
      const model = selected?.provider === config.provider ? models.get(selected.model) : undefined
      if (live?.session !== session || model === undefined) return { pinned: false }
      const scope =
        signal === undefined ? lifetime.signal : AbortSignal.any([signal, lifetime.signal])
      scope.throwIfAborted()
      const messages = session.deriveMessages()
      const inspected = await history.inspectPlan(session, messages, model.route, async () => {
        const auth = await authorize(ctx, model.route.protocol, credential, scope)
        return auth.accountId
      })
      scope.throwIfAborted()
      const current = live.model.current()
      if (
        ctx.agents.get(session.id) !== live ||
        current?.provider !== selected?.provider ||
        current?.model !== selected?.model
      ) {
        throw invalidResponse('The session route changed during native window inspection.')
      }
      if (inspected === undefined) return { pinned: false }
      return inspectBudget(inspected.plan, messages, inspected.route, session.requestHeader())
    },
    async compactPressure(agent, turn, signal) {
      signal.throwIfAborted()
      if (config.compactThreshold !== undefined) {
        throw unsupported('This route already uses server-side automatic compaction.')
      }
      const { session } = agent
      if (pressure.has(session))
        throw new ManualCompactionError('busy', 'Native pressure compaction is already active.')
      pressure.add(session)
      try {
        return await explicit(agent, AbortSignal.any([signal, lifetime.signal]), turn)
      } finally {
        pressure.delete(session)
      }
    },
    compactManual(agent, signal, sourceCommandId) {
      return explicit(agent, AbortSignal.any([signal, lifetime.signal]), null, sourceCommandId)
    },
  }
  ctx.provide('modifyMemoryNative', service)
}
