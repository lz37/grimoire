import { LlmAdapter, LlmError, resolveRetryPolicy } from '@deepseek-ai/dsh-llm'

import { beforeCompact } from '#modify-memory/lifecycle'
import { buildInput } from '#modify-memory/native/input'
import { streamResponse } from '#modify-memory/native/stream'
import { authorize, invalidResponse, post } from '#modify-memory/native/transport'
import { toTools } from '#modify-memory/native/wire'

import type { Context } from '@deepseek-ai/cordis'
import type { CredentialRef } from '@deepseek-ai/dsh-credentials'
import type {
  GenerateOptions,
  LlmResolvedModelInfo,
  ResolvedRetryPolicy,
  StreamChunk,
} from '@deepseek-ai/dsh-llm'
import type { Session } from '@deepseek-ai/dsh-session'

import type { NativeModel, Route } from '#modify-memory/native/config'
import type { History } from '#modify-memory/native/history'
import type { Item } from '#modify-memory/native/wire'

export interface Binding {
  readonly session: Session
  readonly request: GenerateOptions
  readonly contentGeneration: number
}

export interface Output {
  readonly route: Route
  readonly binding: Binding
  readonly items: readonly Item[]
  readonly compactAt: number
  readonly replayed: boolean
}

const NO_RETRY = resolveRetryPolicy({ mode: 'normal', maxRetries: 0 }, 'modify-memory-native')

export class ResponsesAdapter extends LlmAdapter {
  constructor(
    private readonly ctx: Context,
    private readonly models: ReadonlyMap<string, NativeModel>,
    private readonly history: History,
    private readonly bindings: WeakMap<AbortSignal, Binding>,
    private readonly complete: (output: Output) => void,
    private readonly lifetime: AbortSignal,
    private readonly compactThreshold?: number,
    private readonly credential?: CredentialRef,
  ) {
    super()
  }

  override providerRetryPolicy(): ResolvedRetryPolicy {
    return NO_RETRY
  }

  override listModels(): Promise<readonly LlmResolvedModelInfo[]> {
    return Promise.resolve([...this.models.values()].map((model) => model.info))
  }

  override resolveModel(_provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return Promise.resolve(this.model(model).info)
  }

  model(id: string): NativeModel {
    const model = this.models.get(id)
    if (model === undefined)
      throw new LlmError(
        'The selected model is not configured for Native Responses.',
        'INVALID_REQUEST',
      )
    return model
  }

  override async *stream(options: GenerateOptions): AsyncGenerator<StreamChunk> {
    const model = this.model(options.model)
    const signal =
      options.signal === undefined
        ? this.lifetime
        : AbortSignal.any([options.signal, this.lifetime])
    signal.throwIfAborted()
    if (options.stop !== undefined && options.stop.length > 0) {
      throw new LlmError('Native Responses does not support stop sequences.', 'INVALID_REQUEST')
    }
    const codex = model.route.protocol === 'codex'
    if (codex && (options.temperature !== undefined || options.maxTokens !== undefined)) {
      throw new LlmError(
        'Codex does not support temperature or maxTokens overrides.',
        'INVALID_REQUEST',
      )
    }
    const auth = await authorize(this.ctx, model.route.protocol, this.credential, signal)
    const route =
      auth.accountId === undefined ? model.route : { ...model.route, accountId: auth.accountId }
    const selected = options.signal === undefined ? undefined : this.bindings.get(options.signal)
    const binding =
      options.purpose === undefined &&
      selected?.request.model === route.model &&
      selected.request.provider === route.provider &&
      selected.session.id === options.sessionId
        ? selected
        : undefined
    const history =
      binding === undefined
        ? undefined
        : await this.history.plan(binding.session, binding.request.messages, route)
    const { input, instructions } = await buildInput(
      this.ctx,
      options.messages,
      {
        route,
        signal,
        images: model.info.inputModalities?.includes('image') === true,
        ...(options.system === undefined ? {} : { system: options.system }),
      },
      history,
      binding?.request.messages,
    )
    const tools = toTools(options.tools)
    const threshold = binding === undefined ? undefined : this.compactThreshold
    if (binding && threshold !== undefined) {
      await beforeCompact(this.ctx, {
        session: binding.session,
        messages: binding.request.messages,
        method: 'native',
        trigger: 'automatic',
        signal,
      })
      if (
        this.ctx.sessions.get(binding.session.id) !== binding.session ||
        binding.session.surface.contentGeneration !== binding.contentGeneration
      )
        throw invalidResponse('The session changed before automatic compaction dispatched.')
    }
    const response = await post(
      this.ctx,
      route.endpoint,
      {
        model: route.model,
        input,
        store: false,
        stream: true,
        include: ['reasoning.encrypted_content'],
        ...(codex
          ? { instructions: instructions ?? '', tool_choice: 'auto', parallel_tool_calls: true }
          : instructions
            ? { instructions }
            : {}),
        ...(threshold === undefined
          ? {}
          : { context_management: [{ type: 'compaction', compact_threshold: threshold }] }),
        ...(tools === undefined || tools.length === 0 ? {} : { tools }),
        ...(options.temperature === undefined ? {} : { temperature: options.temperature }),
        ...(options.maxTokens === undefined ? {} : { max_output_tokens: options.maxTokens }),
        ...(options.reasoningEffort === undefined
          ? {}
          : { reasoning: { effort: options.reasoningEffort } }),
      },
      'event-stream',
      signal,
      auth,
    )
    yield* streamResponse(
      response,
      signal,
      {
        route,
        mode: threshold === undefined ? 'generate' : 'automatic',
        input,
        ...(history === undefined ? {} : { settledCalls: history.settledCalls }),
      },
      (items, compactAt) => {
        if (binding === undefined) return
        if (this.ctx.sessions.get(binding.session.id) !== binding.session) {
          throw invalidResponse('The session changed before Native Responses settled.')
        }
        const opaque = items[compactAt]
        if (
          opaque?.type === 'compaction' &&
          input.some(
            (item) =>
              item.type === 'compaction' && item.encrypted_content === opaque.encrypted_content,
          )
        ) {
          throw invalidResponse(
            'Native Responses returned the existing compaction window without progress.',
          )
        }
        this.complete({ route, items, binding, compactAt, replayed: history?.base !== undefined })
      },
    )
  }
}
