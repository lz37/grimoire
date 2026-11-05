/**
 * The pending-request store on its own.
 *
 * The queue is the one piece of approval state that outlives a call, so its
 * bounds are the interesting part: the same request must not be parked twice,
 * one requester cannot grow without limit, an answerable request does not live
 * forever, and a disposed agent or a closed workspace takes its requests with it.
 */
import { describe, expect, it } from 'vitest'
import {
  ApprovalQueue,
  type ApprovalRequestInput,
  type NodeFsApply,
  requestKey,
} from '#src/approval/queue'

/** One node call, with the fields a test rarely changes kept fixed. */
function nodeApply(overrides: Partial<NodeFsApply> = {}): NodeFsApply {
  return {
    kind: 'node-fs',
    node: 'alpha',
    nodeId: 'node-1',
    method: 'fs.write',
    params: { path: '/srv/app/config.json', content: 'next\n' },
    grantRoots: ['/srv'],
    grantCapabilities: [],
    ...overrides,
  }
}

/** One request, with the fields a test rarely changes kept fixed. */
function request(overrides: Partial<ApprovalRequestInput> = {}): ApprovalRequestInput {
  return {
    tool: 'write',
    apply: nodeApply(),
    displayPath: 'res://fs/alpha/abs/srv/app/config.json',
    canonicalPath: '/srv/app/config.json',
    preview: { target: 'res://fs/alpha/abs/srv/app/config.json', bytes: 5 },
    reason: 'rotate the service token',
    requesterAgentId: 'sub-1',
    mainAgentId: 'main-1',
    ...overrides,
  }
}

describe('approval queue', () => {
  it('returns the same request for the same call', () => {
    const queue = new ApprovalQueue()
    const first = queue.enqueue(request())
    const second = queue.enqueue(request())

    expect(first.created).toBe(true)
    expect(second.created).toBe(false)
    expect(second.record.id).toBe(first.record.id)
    expect(queue.size).toBe(1)
    expect(requestKey(request())).toHaveLength(64)
  })

  it('keeps two requesters apart, and different content apart', () => {
    const queue = new ApprovalQueue()
    queue.enqueue(request())
    queue.enqueue(request({ requesterAgentId: 'sub-2' }))
    queue.enqueue(
      request({
        apply: nodeApply({ params: { path: '/srv/app/config.json', content: 'other\n' } }),
      }),
    )
    expect(queue.size).toBe(3)
    // The first and third requests name the same requester, so it owns two.
    expect(queue.pendingCount('sub-1')).toBe(2)
  })

  it('evicts the oldest pending request past the per-requester bound', () => {
    const queue = new ApprovalQueue({ maxPerAgent: 2 })
    const first = queue.enqueue(
      request({ apply: nodeApply({ params: { path: '/a', content: '1' } }) }),
    )
    queue.enqueue(request({ apply: nodeApply({ params: { path: '/b', content: '2' } }) }))
    queue.enqueue(request({ apply: nodeApply({ params: { path: '/c', content: '3' } }) }))

    expect(queue.pendingCount('sub-1')).toBe(2)
    expect(queue.get(first.record.id)).toBeUndefined()
  })

  it('drops a request that outlived its pending lifetime', () => {
    let now = 1_000_000
    const queue = new ApprovalQueue({ now: () => now, ttlMs: 1_000 })
    const { record } = queue.enqueue(request())
    now += 999
    expect(queue.get(record.id)).toBeDefined()
    now += 2
    expect(queue.get(record.id)).toBeUndefined()
    expect(queue.size).toBe(0)
  })

  it('forgets every request one agent owned, as requester or decider', () => {
    const queue = new ApprovalQueue()
    const byRequester = queue.enqueue(request({ requesterAgentId: 'sub-9', mainAgentId: 'main-2' }))
    const byMain = queue.enqueue(request({ requesterAgentId: 'sub-1', mainAgentId: 'main-9' }))
    const kept = queue.enqueue(
      request({
        apply: nodeApply({ params: { path: '/srv/app/kept.json', content: 'kept\n' } }),
        mainAgentId: 'main-1',
      }),
    )

    expect(queue.discardAgent('sub-9').map((record) => record.id)).toEqual([byRequester.record.id])
    expect(queue.discardAgent('main-9').map((record) => record.id)).toEqual([byMain.record.id])
    expect(queue.size).toBe(1)
    expect(queue.get(kept.record.id)).toBeDefined()
  })

  it('drops the requests a closed workspace can no longer apply', () => {
    const queue = new ApprovalQueue()
    const workspace = queue.enqueue(
      request({
        apply: nodeApply({ params: { path: 'config.json', workspace: 'demo' } }),
        displayPath: 'res://fs/alpha/ws/demo/config.json',
      }),
    )
    const absolute = queue.enqueue(request())
    const otherNode = queue.enqueue(
      request({ apply: nodeApply({ node: 'beta', nodeId: 'node-2' }) }),
    )

    expect(queue.discard('alpha', 'demo').map((record) => record.id)).toEqual([workspace.record.id])
    expect(queue.size).toBe(2)
    expect(queue.discard('alpha').map((record) => record.id)).toEqual([absolute.record.id])
    expect(queue.all().map((record) => record.id)).toEqual([otherNode.record.id])
  })

  it('takes a decided request exactly once and clears on dispose', () => {
    const queue = new ApprovalQueue()
    const { record } = queue.enqueue(request())
    expect(queue.reject(record.id)?.id).toBe(record.id)
    expect(queue.reject(record.id)).toBeUndefined()

    queue.enqueue(request())
    queue.dispose()
    expect(queue.size).toBe(0)
    expect(queue.all()).toHaveLength(0)
  })
})
