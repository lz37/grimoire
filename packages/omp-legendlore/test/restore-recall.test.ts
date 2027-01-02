import { describe, expect, it } from 'vitest'

import {
  createAutomaticRecall,
  formatRecall,
  RECALL_CUSTOM_TYPE,
  RECALL_DELIVERY_TYPE,
} from '#omp-legendlore/recall'

import type { CustomMessage, CustomMessageEntry, SessionEntry } from '@oh-my-pi/pi-coding-agent'

import type { BridgeCallRequest, BridgeResult, RecallSnapshot } from '#omp-legendlore/protocol'
import type { RecallBridge } from '#omp-legendlore/recall'

const snapshotA: RecallSnapshot = {
  snapshotKey: 'snapshot-a',
  space: 'project:/github.example/fictional-team/atlas',
  binding: 'binding-a',
}

const snapshotB: RecallSnapshot = {
  snapshotKey: 'snapshot-b',
  space: snapshotA.space,
  binding: snapshotA.binding,
}

function recallResult(
  text: string | undefined,
  snapshot: RecallSnapshot,
  contextText?: string,
): BridgeResult {
  return {
    space: snapshot.space,
    snapshotKey: snapshot.snapshotKey,
    binding: snapshot.binding,
    result: {
      source: 'hindsight',
      items:
        text === undefined
          ? []
          : [
              {
                id: 'fact-1',
                revision: 'revision-1',
                kind: 'fact',
                text,
                time: '2027-01-01T00:00:00.000Z',
                actions: ['memory_edit'],
              },
            ],
      ...(contextText === undefined
        ? {}
        : { context: [{ kind: 'mental_model' as const, text: contextText, evidence: [] }] }),
    },
  }
}

function validation(reused: boolean): BridgeResult {
  return { space: snapshotA.space, result: { source: 'hindsight', items: [] }, reused }
}

type Step = BridgeResult | Error | Promise<BridgeResult>

class ScriptedBridge implements RecallBridge {
  readonly calls: Array<{ request: BridgeCallRequest; signal: AbortSignal | undefined }> = []
  readonly #steps: Step[]

  constructor(steps: readonly Step[]) {
    this.#steps = [...steps]
  }

  async call(
    request: BridgeCallRequest,
    _deadlineMs?: number,
    signal?: AbortSignal,
  ): Promise<BridgeResult> {
    this.calls.push({ request, signal })
    const step = this.#steps.shift()
    if (step === undefined) throw new Error('unexpected bridge call')
    if (step instanceof Error) throw step
    return step
  }
}

function controller(bridge: RecallBridge) {
  return createAutomaticRecall(bridge, () => '/nonexistent/omp-legendlore/config.json')
}

const task = {
  type: 'message',
  id: 'first-task',
  parentId: null,
  timestamp: '2027-01-01T00:00:00.000Z',
  message: { role: 'user', content: 'Initial task', timestamp: 1 },
} satisfies SessionEntry

function recallMessage(details: unknown, content = 'Recalled synthetic fact'): CustomMessage {
  return {
    role: 'custom',
    customType: RECALL_CUSTOM_TYPE,
    details,
    content,
    display: false,
    timestamp: 2,
  }
}

function journal(message: CustomMessage): CustomMessageEntry {
  return {
    type: 'custom_message',
    id: 'recall-1',
    parentId: task.id,
    timestamp: task.timestamp,
    customType: message.customType,
    content: message.content,
    display: message.display,
    details: message.details,
  }
}

const saved = recallMessage({ deliveryId: 'delivery-a', snapshot: snapshotA })
const delivered: SessionEntry[] = [
  task,
  journal(saved),
  {
    type: 'custom',
    id: 'receipt',
    parentId: 'recall-1',
    timestamp: task.timestamp,
    customType: RECALL_DELIVERY_TYPE,
    data: { taskEntryId: task.id, recallEntryId: 'recall-1' },
  },
]

function scope(branch: SessionEntry[] = []) {
  return { cwd: '/workspace', sessionManager: { getBranch: () => branch } }
}

describe('automatic recall snapshot lifecycle', () => {
  it('validates on a new prompt without retrieving, then checks the provider context again', async () => {
    const bridge = new ScriptedBridge([validation(true), validation(true)])
    const recall = controller(bridge)

    expect(await recall.prepare('resumed task', '/workspace', delivered)).toBeUndefined()
    recall.accepted()
    expect(await recall.prepare('later task', '/workspace', delivered)).toBeUndefined()
    expect(await recall.filterContext([saved], scope(delivered))).toBeUndefined()
    expect(await recall.filterContext([saved])).toEqual([])
    expect(bridge.calls.map(({ request }) => request)).toEqual([
      {
        op: 'recall',
        cwd: '/workspace',
        root: true,
        automatic: true,
        query: 'resumed task',
        restore: snapshotA,
      },
      { op: 'validate_snapshot', cwd: '/workspace', root: true, snapshot: snapshotA },
    ])
  })

  it('restores a continued branch without preparation and suppresses subsequent invalid or denied snapshots', async () => {
    const bridge = new ScriptedBridge([
      validation(true),
      validation(false),
      new Error('project grant revoked'),
    ])
    const recall = controller(bridge)
    recall.accepted()
    expect(await recall.filterContext([task.message, saved], scope(delivered))).toBeUndefined()
    recall.accepted()
    expect(await recall.filterContext([task.message, saved], scope(delivered))).toEqual([
      task.message,
    ])
    expect(await recall.filterContext([task.message, saved], scope(delivered))).toEqual([
      task.message,
    ])
    expect(bridge.calls.map(({ request }) => request.op)).toEqual([
      'validate_snapshot',
      'validate_snapshot',
      'validate_snapshot',
    ])
  })

  it('deduplicates by admitted injection even when two snapshots have the same validity key', async () => {
    const bridge = new ScriptedBridge([
      recallResult('replacement synthetic fact', snapshotA),
      validation(true),
    ])
    const recall = controller(bridge)
    const prepared = await recall.prepare('new task', '/workspace', delivered)
    if (prepared === undefined) throw new Error('expected fresh recall')
    const fresh = recallMessage(prepared.details, prepared.content)
    recall.accepted()
    expect(await recall.filterContext([saved, fresh, { ...fresh }], scope(delivered))).toEqual([
      fresh,
    ])
  })

  it('preserves a scheduled refresh when pre-prompt compaction is followed by an agent start without new preparation', async () => {
    const bridge = new ScriptedBridge([
      validation(true),
      recallResult('post-compact synthetic fact', snapshotB),
    ])
    const recall = controller(bridge)
    expect(
      await recall.prepare('prepared before compaction', '/workspace', delivered),
    ).toBeUndefined()
    recall.compacted()
    recall.accepted()
    const cp: SessionEntry = {
      type: 'compaction',
      id: 'compacted',
      parentId: 'receipt',
      timestamp: task.timestamp,
      summary: 'Synthetic summary',
      firstKeptEntryId: 'recall-1',
      tokensBefore: 10_000,
    }
    const branch = [...delivered, cp]
    expect(await recall.filterContext([saved], scope(branch))).toEqual([])
    const prepared = await recall.prepare('task after compaction', '/workspace', branch)
    expect(prepared?.content).toContain('post-compact synthetic fact')
    expect(bridge.calls[1]?.request).toEqual({
      op: 'recall',
      cwd: '/workspace',
      root: true,
      automatic: true,
      query: 'task after compaction',
      refresh: true,
    })
    recall.accepted()
    expect(await recall.prepare('later task', '/workspace', branch)).toBeUndefined()
  })

  it('keeps a fresh pending injection that the host ordered after pre-prompt compaction', async () => {
    const bridge = new ScriptedBridge([
      recallResult('pending synthetic fact', snapshotA),
      validation(true),
    ])
    const recall = controller(bridge)
    const prepared = await recall.prepare('same task', '/workspace')
    if (prepared === undefined) throw new Error('expected fresh recall')
    recall.compacted()
    recall.accepted()
    expect(
      await recall.filterContext([recallMessage(prepared.details, prepared.content)], scope()),
    ).toBeUndefined()
    expect(await recall.prepare('later task', '/workspace')).toBeUndefined()
    expect(bridge.calls).toHaveLength(2)
  })

  it.each(['gated', 'unrelated request', 'request only', 'acknowledged'] as const)(
    'replays a journaled injection only with a matching provider request and response (%s)',
    async (outcome) => {
      const bridge = new ScriptedBridge([
        recallResult('journaled fact', snapshotA),
        validation(true),
        validation(true),
      ])
      const recall = controller(bridge)
      const prepared = await recall.prepare('first task', '/workspace')
      if (prepared === undefined) throw new Error('expected fresh recall')
      const message = recallMessage(prepared.details, prepared.content)
      const branch: SessionEntry[] = [task, journal(message)]
      recall.accepted()
      expect(await recall.filterContext([task.message, message], scope(branch))).toBeUndefined()
      if (outcome !== 'gated') {
        recall.providerRequest({
          messages: [
            { content: outcome === 'unrelated request' ? 'Other content' : message.content },
          ],
        })
        if (outcome !== 'request only') recall.providerAcknowledged()
      }
      recall.recordDelivery(scope(branch).sessionManager, (data) => {
        branch.push({
          type: 'custom',
          id: 'receipt',
          parentId: 'recall-1',
          timestamp: task.timestamp,
          customType: RECALL_DELIVERY_TYPE,
          data,
        })
      })
      const reopened = controller(bridge)
      const projected = await reopened.filterContext([task.message, message], scope(branch))
      expect(projected).toEqual(outcome === 'acknowledged' ? undefined : [task.message])
    },
  )

  it('does not replay a receipt without its original user turn or across a reset', async () => {
    const bridge = new ScriptedBridge([recallResult('new task synthetic fact', snapshotB)])
    const recall = controller(bridge)
    const edited = [{ ...task, id: 'edited-task' }, ...delivered.slice(1)]
    expect(await recall.filterContext([saved], scope(edited))).toEqual([])
    const cleared: SessionEntry[] = [
      ...delivered,
      {
        type: 'reset_boundary',
        id: 'cleared',
        parentId: 'receipt',
        timestamp: task.timestamp,
      },
    ]
    expect(await recall.filterContext([saved], scope(cleared))).toEqual([])
    const fresh = await recall.prepare('edited task', '/workspace', edited)
    expect(fresh?.content).toContain('new task synthetic fact')
    expect(bridge.calls[0]?.request).not.toHaveProperty('restore')
  })

  it.each(['result', 'error'] as const)(
    'aborts an old preparation and ignores its late %s after switching sessions',
    async (outcome) => {
      const old = Promise.withResolvers<BridgeResult>()
      const bridge = new ScriptedBridge([
        old.promise,
        recallResult('new session fact', snapshotB),
        validation(true),
      ])
      const recall = controller(bridge)
      const stale = recall.prepare('old session', '/workspace')
      recall.reset()
      expect(bridge.calls[0]?.signal?.aborted).toBe(true)
      const fresh = await recall.prepare('new session', '/workspace')
      if (fresh === undefined) throw new Error('expected fresh recall')
      recall.accepted()
      if (outcome === 'result') old.resolve(recallResult('superseded fact', snapshotA))
      else old.reject(new Error('superseded attempt failed'))
      expect(await stale).toBeUndefined()
      expect(
        await recall.filterContext([saved, recallMessage(fresh.details, fresh.content)], scope()),
      ).toEqual([recallMessage(fresh.details, fresh.content)])
    },
  )

  it('drops a late validation result when the branch changed while the check was running', async () => {
    const old = Promise.withResolvers<BridgeResult>()
    const bridge = new ScriptedBridge([old.promise])
    const recall = controller(bridge)
    const stale = recall.filterContext([saved], scope(delivered))
    recall.reset()
    expect(bridge.calls[0]?.signal?.aborted).toBe(true)
    expect(await recall.filterContext([saved], scope())).toEqual([])
    old.resolve(validation(true))
    expect(await stale).toEqual([])
  })

  it('includes existing mental model context in fresh recall', async () => {
    const bridge = new ScriptedBridge([
      recallResult(undefined, snapshotB, 'Existing synthetic model'),
    ])
    const prepared = await controller(bridge).prepare('task with model', '/workspace')
    expect(prepared?.content).toContain('[mental_model] Existing synthetic model')
  })
})

describe('recall item formatting', () => {
  it('omits absent revision and time instead of printing undefined', () => {
    const text = formatRecall('global', {
      space: 'global',
      result: {
        source: 'hindsight',
        items: [
          {
            id: 'native-1',
            kind: 'fact',
            text: 'Native synthetic fact',
            actions: [],
          },
        ],
      },
    })
    expect(text).toContain('id: native-1')
    expect(text).not.toContain('undefined')
    expect(text).not.toContain('revision:')
    expect(text).not.toContain('time:')
    expect(text).not.toContain('actions:')
  })
})
