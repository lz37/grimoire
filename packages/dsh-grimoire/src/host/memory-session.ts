import { createDeveloperMessage } from '@deepseek-ai/dsh-llm'
import { SessionLogOffset } from '@deepseek-ai/dsh-session'
import { appendPluginRecord, pluginRecordOf } from '@deepseek-ai/dsh-session-store'

import { initialRelay, memoryMessage, memoryMessages } from '#dsh-grimoire/host/memory'

import type { MessageId, MessageSourceMap, UserMessage } from '@deepseek-ai/dsh-llm'
import type { Session, SessionEvent, SessionSeq } from '@deepseek-ai/dsh-session'
import type { MemoryRuntime, MemorySnapshot, MemoryStep } from 'arcanist'

const PROPOSAL = 'plugin:dsh-grimoire/recall-proposal'

interface ProposalRecord {
  readonly turn: number
  readonly message: string
  readonly refresh: boolean
}

declare module '@deepseek-ai/dsh-session/types' {
  interface PluginRecordMap {
    [PROPOSAL]: ProposalRecord
  }
}

type RecallSource = MessageSourceMap['grimoire-memory']
type Input = { readonly seq: SessionSeq; readonly message: UserMessage }

interface Fragment {
  readonly message: MessageId
  readonly source: RecallSource
  readonly text: string | undefined
  readonly turn?: number
  readonly taskSeq?: SessionSeq
  readonly liveAdmission: boolean
  sent?: true
  accepted?: true
}

interface Proposal {
  readonly step: number
  readonly taskId?: string
  readonly settle: MemoryStep['settle']
  readonly message?: MessageId
}

interface Turn {
  readonly id: number
  readonly inputs: Input[]
  readonly fragments: Fragment[]
  readonly proposed: Proposal[]
  readonly receipts: ProposalRecord[]
  readonly delivered: Set<string>
  retry: boolean
  delegatedTask?: MessageId
  lastStep: number
  lastStepSeq: number
}

/** The optional compactor publishes this event whether its attempt succeeds or fails. */
export function compacted(event: SessionEvent): boolean {
  const type: string = event.type
  return (
    type === 'compaction/end' &&
    !(event.data && 'error' in event.data && event.data.error !== undefined)
  )
}

/** Only dsh's admitted, active surface can carry the body. This fold retains no second body. */
export class MemorySession {
  readonly #session: Session
  readonly #agentId: string
  readonly #memory?: MemoryRuntime
  readonly #fragments = new Map<SessionSeq, Fragment>()
  #offset = SessionLogOffset(0)
  #compactedAt = -1
  #portableCompactAt = -1
  #nativeSummarySeq = -2
  #replaceGeneration = -1
  #turn?: Turn
  #initialTask?: MessageId
  #seenInitialInput = false
  #failedInputs?: readonly Input[]
  #dedup: readonly { readonly snapshot: MemorySnapshot; readonly text: string }[] = []
  #dedupCompactAt = -1

  constructor(session: Session, agentId: string, memory: MemoryRuntime | undefined) {
    this.#session = session
    this.#agentId = agentId
    this.#memory = memory
  }

  async update(signal: AbortSignal, live?: () => boolean): Promise<void> {
    const end = this.#session.seq
    if (this.#offset === end) return
    const events = await this.#session.readEvents(this.#offset, end)
    signal.throwIfAborted()
    if (live?.() === false) return
    for (const event of events) this.#observe(event)
    this.#offset = end
  }

  #observe(event: SessionEvent): void {
    const own = this.#session.isOwnSeq(event.seq)
    if (
      own &&
      !this.#seenInitialInput &&
      event.type === 'agent/inbox/spliced' &&
      event.data.target === 'next-turn'
    ) {
      const task = event.data.inserted[0]
      if (task !== undefined) {
        this.#seenInitialInput = true
        const { origin, parentSession } = this.#session.header
        if (
          origin === 'subagent' &&
          parentSession !== undefined &&
          initialRelay(task, parentSession)
        ) {
          this.#initialTask = task.id
        }
      }
    }
    const type: string = event.type
    const { data } = event
    // Native Responses records an empty coverage receipt immediately before end,
    // without replacing the covered portable message IDs.
    if (
      own &&
      type === 'compaction/summary' &&
      data &&
      'summary' in data &&
      Array.isArray(data.summary) &&
      data.summary.length === 0
    ) {
      this.#nativeSummarySeq = event.seq
    }
    if (own && compacted(event)) {
      this.#compactedAt = event.seq
      if (this.#nativeSummarySeq + 1 !== event.seq) this.#portableCompactAt = event.seq
      this.#memory?.compacted(this.#agentId)
    }
    if (own && event.type === 'turn/start') {
      this.#turn = {
        id: event.data.turn,
        inputs: [],
        fragments: [],
        proposed: [],
        receipts: [],
        delivered: new Set(),
        retry: false,
        lastStep: 0,
        lastStepSeq: -1,
      }
      return
    }
    const turn = own ? this.#turn : undefined
    if (event.type === 'user/message' && event.surfaceOp === 'append') {
      const message = event.data
      const source = message.source
      if (source.kind === 'grimoire-memory') {
        const anchor =
          typeof source.taskId === 'string' && turn !== undefined
            ? this.#input(turn, source.taskId)
            : undefined
        const liveAdmission =
          turn?.proposed.some((proposal) => proposal.message === message.id) === true
        const block = message.content[0]
        const text = block?.type === 'text' ? block.text : undefined
        const fragment: Fragment = {
          message: message.id,
          source,
          text,
          turn: turn?.id,
          taskSeq: anchor?.seq,
          liveAdmission,
        }
        this.#fragments.set(event.seq, fragment)
        if (turn !== undefined) {
          turn.fragments.push(fragment)
          turn.delivered.add(message.id)
        }
      } else if (turn !== undefined) {
        const kind: string = source.kind
        if (kind === 'retry') turn.retry = true
        else if (kind === 'user' || kind === 'agent-message') {
          turn.inputs.push({ seq: event.seq, message })
          if (message.id === this.#initialTask) turn.delegatedTask = message.id
        }
      }
    } else if (turn !== undefined && event.type === 'step/start') {
      turn.lastStep = event.data.step
      turn.lastStepSeq = event.seq
    } else if (turn !== undefined && event.type === 'turn/end') {
      this.#settle(turn, event.data.reason.kind === 'completed', event.data.reason.kind === 'error')
      this.#turn = undefined
    } else if (turn !== undefined && type === PROPOSAL) {
      const record = pluginRecordOf(event)?.data
      if (
        record &&
        typeof record === 'object' &&
        'turn' in record &&
        record.turn === turn.id &&
        'message' in record &&
        typeof record.message === 'string' &&
        'refresh' in record &&
        typeof record.refresh === 'boolean'
      ) {
        turn.receipts.push({ turn: turn.id, message: record.message, refresh: record.refresh })
      }
    }
  }

  #input(turn: Turn, id: string): Input | undefined {
    return (
      turn.inputs.find(({ message }) => message.id === id) ??
      (turn.retry ? this.#failedInputs?.find(({ message }) => message.id === id) : undefined)
    )
  }

  #settle(turn: Turn, completed: boolean, failed: boolean): void {
    if (completed) {
      for (const fragment of turn.fragments) fragment.accepted = true
      this.#memory?.rememberTask(
        this.#agentId,
        this.#tasks(turn),
        turn.lastStepSeq > this.#compactedAt,
      )
      for (const receipt of turn.receipts) {
        if (!turn.delivered.has(receipt.message))
          this.#memory?.recallDropped(this.#agentId, receipt.refresh)
      }
    }
    // Roll back a dropped proposal even if the remainder of its turn succeeded.
    for (let index = turn.proposed.length - 1; index >= 0; index--) {
      const { step, taskId, settle, message } = turn.proposed[index]
      settle(
        completed &&
          step <= turn.lastStep &&
          (taskId === undefined || this.#input(turn, taskId) !== undefined) &&
          (message === undefined || turn.delivered.has(message)),
      )
    }
    this.#failedInputs = failed
      ? turn.inputs.length
        ? turn.inputs
        : turn.retry
          ? this.#failedInputs
          : undefined
      : undefined
  }

  *#tasks(turn: Turn) {
    for (let index = turn.inputs.length - 1; index >= 0; index--) {
      yield memoryMessage(turn.inputs[index].message, turn.delegatedTask)
    }
    if (turn.retry && this.#failedInputs !== undefined) {
      for (let index = this.#failedInputs.length - 1; index >= 0; index--) {
        yield memoryMessage(this.#failedInputs[index].message, this.#initialTask)
      }
    }
  }

  *tasks(
    messages: readonly UserMessage[],
    admitted: readonly UserMessage[],
    delegatedTask: MessageId | undefined,
  ) {
    const turn = this.#turn
    if (turn !== undefined) {
      if (
        admitted.some(({ source }) => {
          const kind: string = source.kind
          return kind === 'retry'
        })
      )
        turn.retry = true
      if (delegatedTask !== undefined) turn.delegatedTask = delegatedTask
    }
    yield* memoryMessages(messages, admitted, delegatedTask)
    // Same-turn Compact may run after the user batch has already entered the log.
    if (turn !== undefined) yield* this.#tasks(turn)
  }

  stage(
    turn: number,
    step: number,
    attempt: MemoryStep,
    message: UserMessage | undefined,
  ): boolean {
    if (this.#turn?.id !== turn) {
      attempt.settle(false)
      return false
    }
    const { taskId, refresh, settle } = attempt
    if (message !== undefined && (taskId !== undefined || refresh === true)) {
      // A host may drop the extra message but keep the task. This receipt has no body
      // and is effective only alongside the native outcome of its owning turn.
      appendPluginRecord(this.#session, PROPOSAL, {
        turn,
        message: message.id,
        refresh: refresh === true,
      })
    }
    this.#turn.proposed.push({ step, taskId, settle, message: message?.id })
    return true
  }

  #hasAnchor(fragment: Fragment, nodes?: ReadonlySet<SessionSeq>): boolean {
    const { source, taskSeq } = fragment
    return source.taskId === undefined || (taskSeq !== undefined && (nodes?.has(taskSeq) ?? true))
  }

  #placed(
    seq: SessionSeq,
    fragment: Fragment,
    turn: number | undefined,
    nodes?: ReadonlySet<SessionSeq>,
  ): boolean {
    return (
      seq > this.#portableCompactAt &&
      (nodes?.has(seq) ?? true) &&
      (fragment.accepted === true || (turn !== undefined && fragment.turn === turn)) &&
      this.#hasAnchor(fragment, nodes)
    )
  }

  /** A native request already captured its inputs; authorize them without mutating it. */
  async authorizeRequest(
    ids: ReadonlySet<MessageId>,
    signal: AbortSignal,
    live: () => boolean,
    conversation: boolean,
  ): Promise<boolean> {
    await this.update(signal, live)
    if (!live() || this.#memory === undefined) return false
    const boxes: { snapshot: MemorySnapshot; recovered: boolean; fragment: Fragment }[] = []
    const { surface } = this.#session
    const generation = surface.replaceGeneration
    const active = new Set(surface.nodes)
    for (const [seq, fragment] of this.#fragments) {
      if (!ids.has(fragment.message)) continue
      if (
        fragment.source.snapshot === undefined ||
        !this.#placed(seq, fragment, this.#turn?.id, active)
      ) {
        return false
      }
      boxes.push({
        snapshot: fragment.source.snapshot,
        recovered: !fragment.liveAdmission || !(fragment.sent || fragment.accepted),
        fragment,
      })
    }
    if (boxes.length !== ids.size) return false
    const approved = await this.#memory.verifySnapshots(this.#agentId, boxes, signal)
    if (
      !live() ||
      surface.replaceGeneration !== generation ||
      !boxes.every(({ snapshot }) => approved.has(snapshot))
    )
      return false
    if (conversation) for (const { fragment } of boxes) fragment.sent = true
    return true
  }

  /** A public surface replacement hides a stale box without rewriting the user transcript. */
  async redact(
    turn: number,
    step: number,
    signal: AbortSignal,
    live: () => boolean,
    proposal?: MemorySnapshot,
  ): Promise<boolean> {
    const { surface } = this.#session
    if (this.#fragments.size === 0) return true
    const generation = surface.replaceGeneration
    const nodes = this.#replaceGeneration === generation ? undefined : new Set(surface.nodes)
    const eligible = new Set<SessionSeq>()
    const candidates: { snapshot: unknown; recovered: boolean }[] = []
    let rewritten = false
    for (const [seq, fragment] of this.#fragments) {
      if (
        seq > this.#portableCompactAt &&
        fragment.taskSeq !== undefined &&
        fragment.accepted &&
        !this.#hasAnchor(fragment, nodes)
      ) {
        rewritten = true
      }
      if (this.#placed(seq, fragment, turn, nodes)) {
        eligible.add(seq)
        candidates.push({ snapshot: fragment.source.snapshot, recovered: !fragment.liveAdmission })
      }
    }
    if (proposal !== undefined) candidates.push({ snapshot: proposal, recovered: true })
    const authorized = candidates.length
      ? await this.#memory?.verifySnapshots(this.#agentId, candidates, signal)
      : undefined
    if (signal.aborted || !live()) return false
    if (surface.replaceGeneration !== generation)
      throw new Error('Session history changed while preparing memory replay.')
    if (rewritten) this.#memory?.taskRewritten(this.#agentId)
    const dedup: { snapshot: MemorySnapshot; text: string }[] = []
    for (const [seq, fragment] of this.#fragments) {
      const { source, text } = fragment
      if (
        eligible.has(seq) &&
        source.snapshot !== undefined &&
        text !== undefined &&
        authorized?.has(source.snapshot)
      ) {
        dedup.push({ snapshot: source.snapshot, text })
        continue
      }
      if (nodes?.has(seq) !== false) {
        const message = createDeveloperMessage({
          source: { kind: 'grimoire-memory', form: 'recall' },
          content: [],
        })
        this.#session.append(
          'developer/message',
          { turn, step, message },
          {
            surfaceOp: { op: 'replace', startSeq: seq, endSeq: seq },
            sourceEventSeqs: [seq],
          },
        )
      }
      this.#fragments.delete(seq)
    }
    if (
      this.#dedupCompactAt !== this.#compactedAt ||
      this.#dedup.length !== dedup.length ||
      this.#dedup.some((entry, index) => entry.snapshot !== dedup[index].snapshot)
    ) {
      this.#dedup = dedup
      this.#dedupCompactAt = this.#compactedAt
      this.#memory?.restoreDedup(this.#agentId, dedup)
    }
    this.#replaceGeneration = surface.replaceGeneration
    return proposal === undefined || authorized?.has(proposal) === true
  }
}
