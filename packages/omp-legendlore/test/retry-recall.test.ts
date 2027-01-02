import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import { createAutomaticRecall } from '#omp-legendlore/recall'

import type { BridgeCallRequest, BridgeResult } from '#omp-legendlore/protocol'
import type { RecallBridge } from '#omp-legendlore/recall'

function recallResult(text: string, snapshotKey = 'snapshot-key'): BridgeResult {
  return {
    space: 'project:atlas',
    snapshotKey,
    binding: 'binding-a',
    result: {
      source: 'hindsight',
      items: [
        {
          id: 'fact-1',
          revision: 'revision-1',
          kind: 'fact',
          text,
          time: '2027-01-01T00:00:00.000Z',
          actions: ['memory_edit'],
        },
      ],
    },
  }
}

type Step = BridgeResult | Error | 'skipped'

class ScriptedBridge implements RecallBridge {
  readonly calls: Array<{ request: BridgeCallRequest; deadlineMs: number | undefined }> = []
  readonly #steps: Step[]

  constructor(steps: readonly Step[]) {
    this.#steps = [...steps]
  }

  async call(request: BridgeCallRequest, deadlineMs?: number): Promise<BridgeResult> {
    this.calls.push({ request, deadlineMs })
    const step = this.#steps.shift()
    if (step === undefined) throw new Error('unexpected bridge call')
    if (step instanceof Error) throw step
    if (step === 'skipped') {
      return { space: '', result: { source: 'hindsight', items: [] }, skipped: true }
    }
    return step
  }
}

function controller(bridge: RecallBridge) {
  return createAutomaticRecall(bridge, () => '/nonexistent/omp-legendlore/config.json')
}

describe('automatic recall retry validation', () => {
  it('revalidates repeated same-prompt attempts instead of replaying cached text', async () => {
    const bridge = new ScriptedBridge([
      recallResult('old synthetic fact'),
      recallResult('corrected synthetic fact'),
      new Error('target_denied: revoked mapping'),
      recallResult('new session synthetic fact'),
    ])
    const recall = createAutomaticRecall(bridge, () => '/nonexistent/omp-legendlore/config.json')
    const initial = await recall.prepare('same prompt', '/workspace')
    expect(initial?.content).toContain('old synthetic fact')
    expect(initial?.details.snapshot).toEqual({
      snapshotKey: 'snapshot-key',
      space: 'project:atlas',
      binding: 'binding-a',
    })
    expect(bridge.calls).toHaveLength(1)

    const retried = await recall.prepare('same prompt', '/workspace')
    expect(retried?.content).toContain('corrected synthetic fact')
    expect(retried?.content).not.toContain('old synthetic fact')
    expect(bridge.calls).toHaveLength(2)

    const revoked = await recall.prepare('same prompt', '/workspace')
    expect(revoked).toBeUndefined()
    expect(bridge.calls).toHaveLength(3)

    recall.accepted()
    expect(await recall.prepare('same prompt', '/workspace')).toBeUndefined()
    expect(bridge.calls).toHaveLength(3)

    recall.reset()
    const fresh = await recall.prepare('same prompt', '/workspace')
    expect(fresh?.content).toContain('new session synthetic fact')
    expect(bridge.calls).toHaveLength(4)
    for (const { request, deadlineMs } of bridge.calls) {
      expect(request).toMatchObject({
        op: 'recall',
        cwd: '/workspace',
        root: true,
        query: 'same prompt',
        automatic: true,
      })
      expect(deadlineMs).toBe(1400)
    }
  })

  it.each([
    [1000, 1500],
    [120_000, 25_000],
    [2_147_483_647, 25_000],
  ])('bounds a %i ms recall budget by the host allowance', async (timeoutMs, deadlineMs) => {
    const dir = mkdtempSync(join(tmpdir(), 'omp-legendlore-recall-'))
    try {
      const path = join(dir, 'recall.json')
      writeFileSync(path, JSON.stringify({ recall: { timeoutMs } }))
      const bridge = new ScriptedBridge([recallResult('slow synthetic fact')])
      const recall = createAutomaticRecall(bridge, () => path)
      expect((await recall.prepare('prompt', '/workspace'))?.content).toContain(
        'slow synthetic fact',
      )
      expect(bridge.calls[0]?.deadlineMs).toBe(deadlineMs)
    } finally {
      rmSync(dir, { force: true, recursive: true })
    }
  })

  it('retries a prompt that first found nothing and allows a different prompt to supersede it', async () => {
    const bridge = new ScriptedBridge([
      'skipped',
      recallResult('appeared synthetic fact'),
      new Error('target_denied: revoked mapping'),
    ])
    const recall = controller(bridge)
    expect(await recall.prepare('prompt', '/workspace')).toBeUndefined()
    expect(bridge.calls).toHaveLength(1)

    const appeared = await recall.prepare('prompt', '/workspace')
    expect(appeared?.content).toContain('appeared synthetic fact')
    expect(bridge.calls).toHaveLength(2)

    expect(await recall.prepare('another prompt', '/workspace')).toBeUndefined()
    expect(bridge.calls).toHaveLength(3)
    expect(bridge.calls[2]?.request).toMatchObject({ query: 'another prompt' })
    recall.accepted()
    expect(await recall.prepare('later prompt', '/workspace')).toBeUndefined()
    expect(bridge.calls).toHaveLength(3)
  })
})
