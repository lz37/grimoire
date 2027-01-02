import { AsyncLocalStorage } from 'node:async_hooks'

import { ManualCompactionError } from '@deepseek-ai/dsh-compaction'
import BasicCompactionEngine from '@deepseek-ai/dsh-compaction-basic'
import { CONTEXT_WINDOW_EXCEEDED_CODE, LlmError } from '@deepseek-ai/dsh-llm'
import { estimateContent, ROLE_OVERHEAD } from '@deepseek-ai/dsh-token-meter/estimate'
import z from '@deepseek-ai/schemastery'

import { historyTool } from '#modify-memory/archive'
import { registerCommands } from '#modify-memory/commands'
import { beforeCompact } from '#modify-memory/lifecycle'
import { describeMethods, runManual } from '#modify-memory/manual'
import { methods, parsePolicy, pressure } from '#modify-memory/policy'
import { shake } from '#modify-memory/shake'

import type { Context } from '@deepseek-ai/cordis'
import type { Agent, ModelSelection } from '@deepseek-ai/dsh-agent'
import type { CommandId } from '@deepseek-ai/dsh-commands/types'
import type { CompactionResult, CompactionTrigger } from '@deepseek-ai/dsh-compaction'
import type { BasicCompactionConfig } from '@deepseek-ai/dsh-compaction-basic'
import type { ImageBlock, RequestUserInput, UserMessage } from '@deepseek-ai/dsh-llm'
import type { EpochHeader, Session, SessionSeq } from '@deepseek-ai/dsh-session'

import type { ManualOutcome, ManualSelection } from '#modify-memory/commands'
import type { NativeCompaction as NativeRoute } from '#modify-memory/native/index'
import type { Policy } from '#modify-memory/policy'

export type { BeforeCompact } from '#modify-memory/lifecycle'

// Basic calls the same summarizer for manual transactions and automatic ranges.
const summaryRequest = new AsyncLocalStorage<{
  readonly trigger: CompactionTrigger | 'manual'
  readonly focus?: string
}>()

function routeHeader(session: Session, selection: ModelSelection): EpochHeader | undefined {
  const current = session.requestHeader()
  if (
    !current ||
    (current.config.provider === selection.provider && current.config.model === selection.model)
  )
    return current
  const config = { ...current.config, ...selection }
  if (!selection.reasoningEffort) delete config.reasoningEffort
  if (current.adapterDefaults?.maxTokens) delete config.maxTokens
  return { config, tools: current.tools }
}

function incoming(ctx: Context, route: ModelSelection, messages: readonly UserMessage[]) {
  const images = messages.flatMap((message) =>
    message.content.filter((block) => block.type === 'image'),
  )
  const prices = images.length
    ? ctx.llm.imageRequestPricing(route.provider, route.model)?.priceImages(images)
    : undefined
  if (prices && prices.length !== images.length)
    throw new Error('Route returned inconsistent image pricing')
  let tokens = 0
  let index = 0
  for (const message of messages) {
    if (!prices) {
      tokens += ctx.tokenMeter.estimateMessage(message)
      continue
    }
    const content = message.content.map((block) => {
      if (block.type !== 'image') return block
      const price = prices[index++]
      tokens += price.visualTokens
      return { type: 'text' as const, text: price.text }
    })
    tokens += ctx.tokenMeter.estimateMessage({ ...message, content })
  }
  return { images, tokens }
}

// Basic requests its own idle reservation. Reuse ours without unlocking the inbox.
function reservedAgent(agent: Agent, signal: AbortSignal): Agent {
  const run: Agent['runMaintenance'] = (task) => task(signal)
  return new Proxy(agent, {
    get: (target, key) => (key === 'runMaintenance' ? run : Reflect.get(target, key)),
  })
}

function unsupported(message: string): never {
  throw LlmError.fromFailure({ code: 'NATIVE_UNSUPPORTED', message })
}

/** One scheduler owns the surface. Basic supplies only its official text transaction. */
export default class ModifyMemory extends BasicCompactionEngine {
  static override Config = z.any<BasicCompactionConfig & Partial<Policy>>()
  static override inject = [...BasicCompactionEngine.inject, 'tools']
  // Cordis can invoke service methods through a Context proxy; JS private brands reject it.
  private readonly policy: Policy
  private readonly retried = new WeakSet<Session>()
  private readonly maintained = new WeakMap<Session, Session['seq']>()

  constructor(ctx: Context, options: unknown = {}) {
    const policy = parsePolicy(options)
    super(ctx, {
      auto: false,
      retainTail: true,
      retainTokens: policy.retainTokens,
      maxTokens: policy.summaryTokens,
      minSummaryTokens: Math.min(512, policy.summaryTokens),
      maxSummaryOmissions: 0,
    })
    this.policy = policy
    if (policy.archive) this.ctx.tools.register(historyTool)
    this.ctx.inject(['commands'], (scope) => {
      registerCommands(
        scope,
        ({ agent, signal, commandId }, selection) =>
          this.reserveManual(agent, signal, selection, commandId),
        async (agent, signal) => {
          const route = agent.model.current()
          if (!route) return 'No active model.'
          return describeMethods({ ctx, agent, route, policy, signal, native: this.native(route) })
        },
      )
    })
    if (!policy.auto) return
    this.ctx.on('agent/pre-step', async ({ agent, signal, modelSelection, turn }, next) => {
      const decision = await next()
      if (decision.kind !== 'enter' || signal.aborted) return decision
      const pending = incoming(this.ctx, modelSelection, decision.messages)
      await this.step(
        agent,
        modelSelection,
        signal,
        pending.tokens,
        decision.messages.some((message) => message.source.kind === 'user'),
        'pressure',
        pending.images,
        turn,
      )
      return decision
    })
    this.ctx.on('agent/request-finish', async ({ agent, reason, signal }, next) => {
      if (reason.kind !== 'error') this.retried.delete(agent.session)
      if (
        reason.kind !== 'error' ||
        reason.failure.code !== CONTEXT_WINDOW_EXCEEDED_CODE ||
        this.retried.has(agent.session) ||
        signal.aborted
      )
        return next()
      const route = agent.model.current()
      if (!route || this.native(route)) return next()
      const before = agent.session.surface.replaceGeneration
      await this.step(agent, route, signal, 0, false, 'context-overflow')
      if (signal.aborted || before >= agent.session.surface.replaceGeneration) return next()
      this.retried.add(agent.session)
      return { kind: 'retry' }
    })
  }

  private native(route: ModelSelection): NativeRoute | undefined {
    const service: NativeRoute | undefined = this.ctx.get('modifyMemoryNative')
    return service?.owns(route.provider) ? service : undefined
  }

  override async compactIfNeeded(
    agent: Agent,
    trigger: CompactionTrigger,
    signal?: AbortSignal,
  ): Promise<CompactionResult | null> {
    const route = agent.model.current()
    return route
      ? this.step(agent, route, signal ?? new AbortController().signal, 0, false, trigger)
      : null
  }

  private async step(
    agent: Agent,
    route: ModelSelection,
    signal: AbortSignal,
    pending: number,
    user: boolean,
    trigger: CompactionTrigger,
    pendingImages?: readonly ImageBlock[],
    turn?: number,
  ): Promise<CompactionResult | null> {
    const { session } = agent
    const policy = this.policy
    const native = this.native(route)
    const options = methods(policy, route.provider, route.model, false)
    const caps = native?.supports(route.provider, route.model)
    const preferNative = options.method === 'auto' || options.method === 'native'
    const header = routeHeader(session, route)
    const info = await this.ctx.llm.resolveModelInfo(route.provider, route.model, signal)
    const allowed = methods(
      policy,
      route.provider,
      route.model,
      info?.inputModalities?.includes('image') === true,
    )
    signal.throwIfAborted()
    const overflow = trigger === 'context-overflow'
    const window = info?.context?.contextWindow
    const local = allowed.method === 'auto' || allowed.method === 'shake'
    const reserve = header?.config.maxTokens ?? info?.defaultMaxTokens ?? 0
    if (window && pending + Math.max(reserve, policy.headroomTokens) >= window)
      throw new LlmError('Newest input exceeds the available context.', 'INVALID_REQUEST')
    if (caps?.automatic && preferNative) return null
    const replay = await native?.inspectWindow(session, signal)
    if (replay?.pinned && replay.tokens === undefined) {
      if (overflow) unsupported('Cannot estimate the active native window after an overflow.')
      return null
    }
    const meter = this.ctx.tokenMeter.measure(session, header)
    const used = replay?.tokens ?? meter.totalTokens
    const price = {
      window: window ?? used + pending + Math.max(reserve, policy.headroomTokens) + 1,
      reserve,
      pending,
      used,
      overflow,
    }
    const warm = pressure(policy, { ...price, cold: false })
    // Server windows are opaque. Never treat a small local replay marker as permission to prune.
    const pinned = replay?.pinned
    if ((native && preferNative) || pinned || options.method === 'native') {
      if (!window && !overflow) return null
      if (!warm.needed && !warm.blocked) return null
      if (warm.blocked)
        throw new LlmError('Newest input exceeds the available context.', 'INVALID_REQUEST')
      if (native && caps?.explicit && preferNative && turn !== undefined) {
        try {
          return await native.compactPressure(agent, turn, signal)
        } catch (error) {
          if (!(error instanceof LlmError) || error.code !== 'NATIVE_UNSUPPORTED') throw error
        }
      }
      if (pinned || policy.mode === 'strict' || options.method === 'native')
        unsupported('No compatible native compaction is available at this boundary.')
      this.ctx.logger.warn(
        'modify-memory: native creation unsupported; local compaction may lose reasoning continuity.',
      )
    }
    if (!meter.nodes.length && !warm.blocked) return null
    const coldPossible = user && pressure(policy, { ...price, cold: true }).needed
    const revision = session.seq
    if (!warm.needed && !coldPossible) {
      if (!local) return null
      const from = this.maintained.get(session)
      if (from !== undefined) {
        const delta = await session.readEvents(from, revision)
        if (!delta.some((event) => event.type === 'tool/result')) {
          this.maintained.set(session, revision)
          return null
        }
      }
    }
    const events = await session.readEvents(undefined, revision)
    signal.throwIfAborted()
    if (revision !== session.seq) return null
    const lastAssistant = user && events.findLast((event) => event.type === 'assistant/message')
    const cold = !!lastAssistant && Date.now() - lastAssistant.time >= policy.coldAfterMs
    const budget = cold ? pressure(policy, { ...price, cold }) : warm
    if (budget.blocked)
      throw new LlmError(
        'Newest input leaves no room for history; reduce input or choose a larger route.',
        'INVALID_REQUEST',
      )
    if (!budget.needed || (!window && !overflow)) {
      if (local) {
        await shake(
          this.ctx,
          session,
          events,
          meter,
          policy,
          'maintenance',
          meter.totalTokens,
          signal,
        )
        this.maintained.set(session, revision)
      }
      return null
    }
    const phase = overflow ? 'emergency' : cold ? 'cold' : 'pressure'
    const estimate = () => this.ctx.tokenMeter.measure(session, header).totalTokens
    if (local) {
      const changes = await shake(
        this.ctx,
        session,
        events,
        meter,
        policy,
        phase,
        budget.goal,
        signal,
      )
      if (changes) {
        const after = estimate()
        this.ctx.logger.info(
          'modify-memory: %s shake %d -> %d estimated tokens',
          phase,
          meter.totalTokens,
          after,
        )
        if (after <= budget.goal) return null
      }
    }
    if (allowed.snap) {
      const { snap } = await import('#modify-memory/snap/index')
      const result = await snap(this.ctx, agent, policy, signal, {
        manual: false,
        goal: budget.goal,
        trigger,
        pendingImages,
        ...route,
      })
      if (result) return result
    }
    if (allowed.summary) {
      // Reuse the settled-range boundary; the base overflow path would re-enter
      // compactRegion with zero retention and include unread tool results.
      const { selectSummarySpan } = await import('#modify-memory/snap/source')
      const checkpoint = session.seq
      const log = revision === checkpoint ? events : await session.readEvents(undefined, checkpoint)
      signal.throwIfAborted()
      if (session.seq !== checkpoint) return null
      const nodes = this.ctx.tokenMeter.measure(session, header).nodes
      const span = selectSummarySpan(
        nodes.map((node) => {
          const event = log[node.seq]
          return { node, event, message: session.deriveEventMessage(event) }
        }),
        log,
        policy,
        { manual: false },
      )
      const first = span[0]
      const last = span.at(-1)
      if (first && last)
        return summaryRequest.run({ trigger }, () =>
          super.compactRegion(first.node.seq, last.node.seq, agent, signal),
        )
    }
    this.ctx.logger.warn(
      'modify-memory: %s %s, no further safe reduction (%d estimated tokens, target %d)',
      phase,
      allowed.method,
      estimate(),
      budget.goal,
    )
    if (!overflow && estimate() + pending >= budget.room)
      throw new LlmError(
        'No safe reduction fits this context. Reduce input or change route.',
        'INVALID_REQUEST',
      )
    return null
  }

  override async compactNow(
    agent: Agent,
    signal: AbortSignal,
    sourceCommandId?: CommandId,
  ): Promise<CompactionResult | null> {
    return (await this.reserveManual(agent, signal, {}, sourceCommandId)).result
  }

  private reserveManual(
    agent: Agent,
    request: AbortSignal,
    selection: ManualSelection,
    sourceCommandId?: CommandId,
  ): Promise<ManualOutcome> {
    request.throwIfAborted()
    try {
      return agent.runMaintenance(async (current) => {
        const signal = AbortSignal.any([current, request])
        signal.throwIfAborted()
        const route = agent.model.current()
        if (!route) throw new ManualCompactionError('changed', 'No active model.')
        return runManual(
          { ctx: this.ctx, agent, route, policy: this.policy, signal, native: this.native(route) },
          selection,
          sourceCommandId,
          () =>
            summaryRequest.run({ trigger: 'manual', focus: selection.focus }, () =>
              super.compactNow(reservedAgent(agent, signal), signal, sourceCommandId),
            ),
        )
      })
    } catch (cause) {
      throw new ManualCompactionError('busy', 'History maintenance requires an idle agent.', {
        cause,
      })
    }
  }

  protected override async summarize(
    input: Parameters<BasicCompactionEngine['summarize']>[0],
    agent: Agent,
    signal: AbortSignal = new AbortController().signal,
  ): ReturnType<BasicCompactionEngine['summarize']> {
    const request = summaryRequest.getStore()
    await beforeCompact(this.ctx, {
      session: agent.session,
      messages: input.messages,
      signal,
      method: 'summary',
      trigger: request?.trigger ?? 'region',
    })
    if (!request?.focus) return super.summarize(input, agent, signal)
    // Request-only guidance: preserve the cacheable prefix and the durable session surface.
    const focus: RequestUserInput = {
      role: 'user',
      content: [{ type: 'text', text: `Focus the summary on: ${request.focus}` }],
    }
    return super.summarize(
      {
        ...input,
        messages: [...input.messages, focus],
        inputTokens: input.inputTokens + estimateContent(focus.content) + ROLE_OVERHEAD,
      },
      agent,
      signal,
    )
  }

  override async compactRegion(
    start: SessionSeq,
    end: SessionSeq,
    agent: Agent,
    signal?: AbortSignal,
  ): Promise<CompactionResult> {
    const route = agent.model.current()
    if (!route) throw new ManualCompactionError('changed', 'No active model.')
    const native = this.native(route)
    const policy = this.policy
    const requested = methods(policy, route.provider, route.model, false)
    if (
      requested.method === 'native' ||
      (native &&
        (policy.mode === 'strict' || (await native.inspectWindow(agent.session, signal)).pinned))
    )
      unsupported('Native compaction cannot replace a partial range.')
    const scope = signal ?? new AbortController().signal
    if (requested.method === 'auto' || requested.method === 'snap') {
      const info = await this.ctx.llm.resolveModelInfo(route.provider, route.model, scope)
      if (info?.inputModalities?.includes('image')) {
        const { snap } = await import('#modify-memory/snap/index')
        const result = await snap(this.ctx, agent, policy, scope, {
          manual: false,
          goal: 0,
          start,
          end,
          ...route,
        })
        if (result) return result
      }
    }
    if (!requested.summary)
      throw new ManualCompactionError('summary', 'No permitted method can compact this range.')
    return super.compactRegion(start, end, agent, scope)
  }
}
