import { ManualCompactionError } from '@deepseek-ai/dsh-compaction'
import { SessionLogOffset, SessionSeq } from '@deepseek-ai/dsh-session'
import { appendPluginRecord, pluginRecordOf } from '@deepseek-ai/dsh-session-store'

import { sameRoute } from '#modify-memory/native/config'
import { invalidResponse } from '#modify-memory/native/transport'
import { count, isWindow, nonempty, record } from '#modify-memory/native/wire'

import type { CompactionId } from '@deepseek-ai/dsh-compaction'
import type { MessageId, RequestMessage } from '@deepseek-ai/dsh-llm'
import type { Session, SessionEventMap } from '@deepseek-ai/dsh-session'
import type { SessionStore } from '@deepseek-ai/dsh-session'

import type { Route } from '#modify-memory/native/config'
import type { Item } from '#modify-memory/native/wire'

const RECORD_TYPE = 'plugin:modify-memory/responses-window'

type Coverage = {
  readonly compactionId: CompactionId
  readonly covered: readonly string[]
  readonly outputTokens?: number
}
export type NativeRecord = {
  readonly version: 1
  readonly route: Route
  readonly items: readonly Item[]
} & (
  | { readonly messageId: MessageId; readonly coverage?: Coverage; readonly replayTokens?: number }
  | { readonly messageId?: never; readonly coverage: Coverage }
)

type StoredRecord = NativeRecord & { readonly projectionRevision: number }

declare module '@deepseek-ai/dsh-session/types' {
  interface PluginRecordMap {
    [RECORD_TYPE]: StoredRecord
  }
}

function isRoute(value: unknown): value is Route {
  return (
    record(value) &&
    ((value.protocol === 'responses' && value.accountId === undefined) ||
      (value.protocol === 'codex' && nonempty(value.accountId))) &&
    nonempty(value.provider) &&
    nonempty(value.model) &&
    nonempty(value.responseModel) &&
    nonempty(value.endpoint) &&
    nonempty(value.authorizationDomain) &&
    (value.credential === undefined || nonempty(value.credential))
  )
}

function decode(value: unknown): StoredRecord {
  if (
    !record(value) ||
    value.version !== 1 ||
    !count(value.projectionRevision) ||
    !isRoute(value.route) ||
    !isWindow(value.items)
  ) {
    throw invalidResponse('The stored Native Responses record is invalid or incompatible.')
  }
  const span = value.coverage
  if (
    span !== undefined &&
    (!record(span) ||
      !nonempty(span.compactionId) ||
      !Array.isArray(span.covered) ||
      span.covered.length === 0 ||
      !span.covered.every(nonempty) ||
      (span.outputTokens !== undefined && !count(span.outputTokens)) ||
      !value.items.some((item) => item.type === 'compaction'))
  ) {
    throw invalidResponse('The stored Native Responses checkpoint is incomplete.')
  }
  if (
    (value.messageId === undefined && span === undefined) ||
    (value.messageId !== undefined && !nonempty(value.messageId)) ||
    (value.replayTokens !== undefined && (span !== undefined || !count(value.replayTokens))) ||
    (span === undefined && value.items.some((item) => item.type === 'compaction'))
  ) {
    throw invalidResponse(
      'The stored Native Responses record is missing its owning message or checkpoint.',
    )
  }
  // oxlint-disable-next-line no-unsafe-type-assertion -- The record was validated above; preserve the frozen record while refining its branded IDs.
  return value as StoredRecord
}

interface Checkpoint {
  readonly items: readonly Item[]
  readonly route: Route
  readonly coverage: Coverage
  readonly projectionRevision: number
}

interface Fold {
  cursor: SessionLogOffset
  checkpoint?: Checkpoint
  pending: Checkpoint | undefined
  transaction: CompactionId | undefined
  replies: Map<string, StoredRecord>
  settledCalls: Set<string>
}

export interface WindowInspection {
  readonly pinned: boolean
  /** Exact previous provider charge or a reconstruction of the current window, never the superseded prefix. */
  readonly tokens?: number
}

export interface Plan {
  readonly base?: readonly Item[]
  readonly prefix: number
  readonly replies: ReadonlyMap<string, StoredRecord>
  readonly portableThrough: number
  readonly projectionRevision: number
  readonly settledCalls: ReadonlySet<string>
  readonly outputTokens?: number
}

function sameModel(message: RequestMessage, route: Route): boolean {
  return (
    message.role !== 'assistant' ||
    (message.source.provider === route.provider && message.source.model === route.model)
  )
}

function conversationStart(messages: readonly RequestMessage[]): number {
  return messages[0]?.role === 'system' ? 1 : 0
}

export function covers(messages: readonly RequestMessage[], covered: readonly string[]): boolean {
  // dsh deliberately reconstructs the protected system head after compaction.
  // Its current instructions travel separately; every conversation id must match.
  const start = conversationStart(messages)
  return (
    covered.length + start <= messages.length &&
    covered.every((id, index) => messages[start + index]?.id === id)
  )
}

export function messageIds(messages: readonly RequestMessage[]): string[] {
  const ids: string[] = []
  for (let index = conversationStart(messages); index < messages.length; index++) {
    const id = messages[index]?.id
    if (id === undefined)
      throw invalidResponse('Native Responses could not identify a Session message.')
    ids.push(id)
  }
  return ids
}

function projectionRevision(session: Session): number {
  const { contentGeneration, replaceGeneration } = session.surface
  // Positional replacements are checked by coverage IDs except for the protected
  // system head. In-place projections do not change IDs. Conservatively discard
  // native reuse after any new projection; dsh does not expose per-node revisions.
  return contentGeneration - replaceGeneration
}

export function appendWindow(session: Session, data: NativeRecord): SessionSeq {
  return appendPluginRecord(session, RECORD_TYPE, {
    ...data,
    projectionRevision: projectionRevision(session),
  })
}

interface SurfaceSpan {
  readonly shadowedRange: { start: SessionSeq; end: SessionSeq }
  readonly shadowedSeqs: SessionSeq[]
}

export function coverageSpan(session: Session, through?: SessionSeq): SurfaceSpan | undefined {
  const { nodes, systemNodes } = session.surface
  const first = nodes[0] === systemNodes[0]?.seq ? 1 : 0
  const last = through === undefined ? nodes.length - 1 : nodes.indexOf(through)
  const start = nodes[first]
  const end = nodes[last]
  if (first > last || start === undefined || end === undefined) return undefined
  return { shadowedRange: { start, end }, shadowedSeqs: nodes.slice(first, last + 1) }
}

export interface WindowReceipt {
  readonly summarySeq: SessionSeq
  readonly endSeq: SessionSeq
}

export function commitWindow(
  session: Session,
  owner: SessionEventMap['compaction/start'],
  span: SurfaceSpan,
  route: Route,
  shadowedTokenCount: number,
): WindowReceipt {
  const seq = session.seq
  // v4 requires a coverage receipt before success. The native window has no
  // text summary or surface replacement; portable history remains intact.
  session.append([
    [
      'compaction/summary',
      {
        compactionId: owner.compactionId,
        ...(owner.sourceCommandId === undefined ? {} : { sourceCommandId: owner.sourceCommandId }),
        summary: [],
        ...span,
        shadowedTokenCount,
        provider: route.provider,
        model: route.model,
      },
    ],
    ['compaction/end', owner],
  ])
  return { summarySeq: SessionSeq(seq), endSeq: SessionSeq(seq + 1) }
}

/** In-memory indexes cache only the current branch; the dsh log is the only writer. */
export class History {
  #sessions = new WeakMap<Session, Fold>()
  #failed = new WeakSet<Session>()

  block(session: Session): void {
    this.#failed.add(session)
  }

  async publish(
    store: Pick<SessionStore, 'flush'>,
    session: Session,
    commit: () => WindowReceipt | Promise<WindowReceipt>,
  ): Promise<WindowReceipt> {
    try {
      if (!(await store.flush(session))) throw new Error('No Session durability listener.')
    } catch (cause: unknown) {
      throw new ManualCompactionError(
        'persistence',
        'Native compaction could not save its candidate.',
        { cause },
      )
    }
    const receipt = await commit()
    try {
      if (!(await store.flush(session))) throw new Error('No Session durability listener.')
    } catch (cause: unknown) {
      // The public store publishes an append before asynchronous persistence.
      // A rejected/absent closing acknowledgment may leave a committed prefix
      // on disk; never use it without reopening to inspect the actual log.
      this.block(session)
      throw new ManualCompactionError(
        'persistence',
        'Native compaction could not confirm its receipt was saved.',
        { cause },
      )
    }
    return receipt
  }

  async inspectPlan(
    session: Session,
    messages: readonly RequestMessage[],
    route: Route,
    getAccount: () => Promise<string | undefined>,
  ): Promise<{ plan: Plan; route: Route } | undefined> {
    this.assertWritable(session)
    const { checkpoint } = await this.#fold(session)
    if (
      checkpoint === undefined ||
      checkpoint.projectionRevision !== projectionRevision(session) ||
      !covers(messages, checkpoint.coverage.covered)
    )
      return undefined
    if (route.protocol === 'codex') {
      const storedAccount = checkpoint.route.accountId
      if (
        storedAccount === undefined ||
        !sameRoute(checkpoint.route, { ...route, accountId: storedAccount })
      )
        return undefined
      const accountId = await getAccount()
      if (accountId === undefined) return undefined
      route = { ...route, accountId }
    }
    const plan = await this.plan(session, messages, route)
    return plan.base === undefined ? undefined : { plan, route }
  }

  assertWritable(session: Session): void {
    if (this.#failed.has(session)) {
      throw invalidResponse(
        'Native Responses could not confirm its previous checkpoint write. Reopen the session before continuing.',
      )
    }
  }

  async #fold(session: Session): Promise<Fold> {
    let state = this.#sessions.get(session)
    if (state === undefined) {
      state = {
        cursor: SessionLogOffset(0),
        pending: undefined,
        transaction: undefined,
        replies: new Map(),
        settledCalls: new Set(),
      }
      this.#sessions.set(session, state)
    }
    if (session.seq === state.cursor) return state
    const events = await session.readEvents(state.cursor)
    for (const event of events) {
      if (event.seq < state.cursor) continue
      if (event.type === 'session/end-seed' || event.type === 'turn/end') {
        state.pending = undefined
        state.transaction = undefined
      } else if (event.type === 'compaction/start') {
        if (state.pending?.coverage.compactionId !== event.data.compactionId)
          state.pending = undefined
        state.transaction = event.data.compactionId
      } else if (event.type === 'tool/result') {
        state.settledCalls.add(event.data.message.toolCallId)
      } else if (event.type === 'compaction/end' && event.data.compactionId === state.transaction) {
        if (
          state.pending?.coverage.compactionId === state.transaction &&
          state.pending !== undefined &&
          event.data.error === undefined
        ) {
          state.checkpoint = state.pending
          state.replies.clear()
        }
        state.pending = undefined
        state.transaction = undefined
      } else {
        const plugin = pluginRecordOf(event)
        if (plugin?.type === RECORD_TYPE) {
          const stored = decode(plugin.data)
          if (stored.coverage === undefined && stored.messageId !== undefined) {
            state.replies.set(stored.messageId, stored)
          } else if (stored.coverage !== undefined) {
            state.pending = {
              items: stored.items,
              route: stored.route,
              coverage: stored.coverage,
              projectionRevision: stored.projectionRevision,
            }
          }
        }
      }
      state.cursor = SessionLogOffset(event.seq + 1)
    }
    return state
  }

  async plan(session: Session, messages: readonly RequestMessage[], route: Route): Promise<Plan> {
    this.assertWritable(session)
    const { checkpoint, replies, settledCalls } = await this.#fold(session)
    const revision = projectionRevision(session)
    // An incompatible assistant response ends the prior provider's prefix, even if its
    // route later becomes selected again. Cross-route reconstruction uses dsh messages.
    const portableThrough = messages.findLastIndex((message) => {
      const reply = message.id === undefined ? undefined : replies.get(message.id)
      return !sameModel(message, route) || (reply !== undefined && !sameRoute(reply.route, route))
    })
    const common = { replies, portableThrough, projectionRevision: revision, settledCalls }
    if (
      checkpoint !== undefined &&
      checkpoint.projectionRevision === revision &&
      sameRoute(checkpoint.route, route)
    ) {
      const prefix = conversationStart(messages) + checkpoint.coverage.covered.length
      if (portableThrough < prefix && covers(messages, checkpoint.coverage.covered)) {
        return {
          ...common,
          base: checkpoint.items,
          prefix,
          ...(checkpoint.coverage.outputTokens === undefined
            ? {}
            : { outputTokens: checkpoint.coverage.outputTokens }),
        }
      }
    }
    return { ...common, prefix: 0 }
  }
}
