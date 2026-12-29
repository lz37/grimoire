import { afterEach, describe, expect, it, vi } from 'vitest'

import { Foreground } from '#arcanist/runtime/foreground'
import { UnseenServant, controlJob, stopJob } from '#arcanist/runtime/unseen-servant'

import type { Produced } from '#arcanist/tools/produced'
import type { CallContext } from '#arcanist/tools/spec'

function session() {
  const notify = vi.fn()
  const controller = new UnseenServant(notify)
  const instance = {}
  const owner = controller.claim('root', instance)
  const request = new AbortController()
  const call = { agentId: 'root', agentInstance: instance, signal: request.signal, log: vi.fn() }
  const output = Promise.withResolvers<Produced>()
  const started = Promise.withResolvers<CallContext>()
  const execute = vi.fn(async (active: CallContext) => {
    started.resolve(active)
    active.execution?.start()
    return output.promise
  })
  return { controller, owner, request, call, output, started, execute, notify }
}

afterEach(() => {
  vi.useRealTimers()
})

describe('controller job ownership', () => {
  it('transfers an already running invocation once and releases the initiating request', async () => {
    vi.useFakeTimers()
    const h = session()
    const result = h.controller.run(h.call, 'transfer', { wait_ms: 20 }, 500, h.execute)
    const active = await h.started.promise
    await vi.advanceTimersByTimeAsync(20)
    const id = (await result).programReceipt?.job
    if (!id) throw new Error('expected the running transfer reference')
    h.request.abort()
    expect(active.signal.aborted).toBe(false)
    expect(controlJob(h.owner, id).job.status).toBe('running')
    expect(() => controlJob(h.controller.claim('child'), id)).toThrow()
    expect(() => controlJob(h.owner, id, 'node:alias')).toThrow()
    h.output.resolve({ value: 'report ready', text: 'report ready' })
    await vi.advanceTimersByTimeAsync(600)
    expect(h.execute).toHaveBeenCalledTimes(1)
    expect(controlJob(h.owner, id).job).toMatchObject({
      status: 'completed',
      detail: 'report ready',
    })
    expect(h.notify).toHaveBeenCalledTimes(1)
    expect(h.notify).toHaveBeenCalledWith('root', h.call.agentInstance, expect.stringContaining(id))
    expect(stopJob(h.owner, id).value).toMatchObject({ outcome: 'already-finished' })
  })

  it('does not create a job when a hard deadline ties the wait or the invocation completes inline', async () => {
    vi.useFakeTimers()
    const h = session()
    const result = h.controller.run(h.call, 'code_mode', { wait_ms: 20 }, 20, h.execute)
    await h.started.promise
    await vi.advanceTimersByTimeAsync(20)
    h.output.resolve({ isError: true, text: 'timeout', value: null })
    await expect(result).resolves.toMatchObject({ isError: true, text: 'timeout' })
    expect(h.owner.visible.size).toBe(0)
    expect(h.notify).not.toHaveBeenCalled()
  })

  it('preserves the original kill reason and reports terminal cancellation only after cleanup', async () => {
    vi.useFakeTimers()
    const h = session()
    const ref = await h.controller.run(
      h.call,
      'code_mode',
      { run_in_background: true },
      500,
      h.execute,
    )
    const id = ref.programReceipt?.job
    if (!id) throw new Error('expected a job')
    const active = await h.started.promise
    expect(() => active.execution?.interact()).toThrow()
    stopJob(h.owner, id, 'operator')
    stopJob(h.owner, id, 'late')
    expect(active.signal.reason).toBe('operator')
    expect(controlJob(h.owner, id).job.status).toBe('stopping')
    expect(h.notify).not.toHaveBeenCalled()
    h.output.reject(new Error('worker interrupted'))
    await vi.advanceTimersByTimeAsync(1)
    expect(controlJob(h.owner, id).job.status).toBe('killed')
    expect(h.notify).toHaveBeenCalledTimes(1)
    expect(h.notify.mock.calls[0]?.[2]).toContain('operator')
  })

  it('does not notify a new Agent with a reused id', async () => {
    vi.useFakeTimers()
    const h = session()
    await h.controller.run(h.call, 'code_mode', { run_in_background: true }, 500, h.execute)
    const replacement = h.controller.claim('root', {})
    expect((await h.started.promise).signal.aborted).toBe(true)
    h.output.resolve({ value: 'private' })
    await vi.advanceTimersByTimeAsync(600)
    expect(replacement.visible.size).toBe(0)
    expect(h.notify).not.toHaveBeenCalled()
  })
})

it('pauses both enclosing handoff clocks until the last question ends, not the hard deadline', async () => {
  vi.useFakeTimers()
  const outer = new Foreground({ waitMs: 25, timeoutMs: 100, handoff: vi.fn() })
  const inner = new Foreground({ waitMs: 12, timeoutMs: 120, parent: outer, handoff: vi.fn() })
  outer.start()
  inner.start()
  await vi.advanceTimersByTimeAsync(5)
  const a = inner.interact()
  const b = inner.interact()
  a()
  await vi.advanceTimersByTimeAsync(50)
  expect(inner.background).toBe(false)
  expect(inner.remainingMs).toBe(45)
  b()
  await vi.advanceTimersByTimeAsync(7)
  expect(inner.background).toBe(true)
  expect(outer.background).toBe(false)
  await vi.advanceTimersByTimeAsync(13)
  expect(outer.background).toBe(true)
  expect(() => inner.interact()).toThrow()
})
