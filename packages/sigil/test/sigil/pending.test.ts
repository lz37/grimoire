import { describe, expect, it, vi } from 'vitest'

import { SigilError } from '#sigil/errors'
import { PendingRequests } from '#sigil/sigil/pending'

import type { ProtocolError } from '#sigil/protocol.gen'
import type { RequestEvent } from '#sigil/sigil/frame'
import type { CancelReason, PendingOptions } from '#sigil/sigil/pending'

function request(id: string, overrides: Partial<PendingOptions> = {}): PendingOptions {
  return { id, method: 'node.ping', deadlineMs: 1000, ...overrides }
}

/** One event frame, shaped exactly as the decoder delivers it. */
function event(id: string, seq: number, data: string): RequestEvent {
  return { type: 'event', id, stream: 'stdout', seq, data }
}

describe('PendingRequests', () => {
  it('one response settles one request and the entry is gone afterwards', async () => {
    const pending = new PendingRequests()
    const outcome = pending.expect(request('req-1'))
    expect(pending.size).toBe(1)
    expect(pending.settle('req-1', { ok: true, result: {} })).toBe(true)
    await expect(outcome).resolves.toEqual({})
    expect(pending.size).toBe(0)
    // A second answer for the same id is no longer a terminal event.
    expect(pending.settle('req-1', { ok: true, result: { late: true } })).toBe(false)
  })

  it('an unknown response id is not an error, it is simply not pending', () => {
    const pending = new PendingRequests()
    expect(pending.settle('never-issued', { ok: true, result: {} })).toBe(false)
  })

  it('a wire error rejects with the node code and its message', async () => {
    const pending = new PendingRequests()
    const outcome = pending.expect(request('req-2'))
    pending.settle('req-2', {
      ok: false,
      error: { code: 'upstream_error', message: 'method_unknown' },
    })
    await expect(outcome).rejects.toMatchObject({ code: 'upstream_error', delivery: 'answered' })
    await expect(outcome).rejects.toThrow('method_unknown')
    expect(pending.size).toBe(0)
  })

  it('a remote error is answered regardless of delivery hints in its data', async () => {
    const pending = new PendingRequests()
    const outcome = pending.expect(request('req-forged'))
    pending.settle('req-forged', {
      ok: false,
      error: {
        code: 'precondition_failed',
        message: 'stale',
        data: { delivery: 'unsent' },
      },
    })
    await expect(outcome).rejects.toMatchObject({
      code: 'precondition_failed',
      delivery: 'answered',
      data: { delivery: 'unsent' },
    })
  })

  it('keeps the codes a node chose instead of collapsing them to upstream_error', async () => {
    const pending = new PendingRequests()
    const expectCode = async (code: ProtocolError['code']) => {
      const outcome = pending.expect(request(`req-${code}`))
      pending.settle(`req-${code}`, {
        ok: false,
        error: { code, message: `${code} happened` },
      })
      await expect(outcome).rejects.toMatchObject({ code })
      await expect(outcome).rejects.toThrow(`${code}: ${code} happened`)
    }
    await expectCode('path_invalid')
    await expectCode('shell_unavailable')
    await expectCode('scope_invalid')
    expect(pending.size).toBe(0)
  })

  it('events reach their own request in arrival order', () => {
    const pending = new PendingRequests()
    const seen: string[] = []
    const outcome = pending.expect(
      request('req-stream', {
        onEvent: (frame) => seen.push(`${frame.seq}:${frame.data}`),
      }),
    )
    expect(pending.emit('req-stream', event('req-stream', 1, 'first\n'))).toBe(true)
    expect(pending.emit('req-stream', event('req-stream', 2, 'second\n'))).toBe(true)
    expect(seen).toEqual(['1:first\n', '2:second\n'])
    // An event is not terminal: the request is still waiting for its response.
    expect(pending.size).toBe(1)
    pending.settle('req-stream', { ok: true, result: {} })
    return expect(outcome).resolves.toEqual({})
  })

  it('an event for an unknown or settled request is not delivered', async () => {
    const pending = new PendingRequests()
    const seen: RequestEvent[] = []
    expect(pending.emit('never-issued', event('never-issued', 1, 'x'))).toBe(false)

    const outcome = pending.expect(request('req-late', { onEvent: (frame) => seen.push(frame) }))
    pending.settle('req-late', { ok: true, result: {} })
    await expect(outcome).resolves.toEqual({})
    expect(pending.emit('req-late', event('req-late', 1, 'late\n'))).toBe(false)
    expect(seen).toEqual([])
  })

  it('a request without an event sink simply drops its events', async () => {
    const pending = new PendingRequests()
    const outcome = pending.expect(request('req-quiet'))
    expect(pending.emit('req-quiet', event('req-quiet', 1, 'x'))).toBe(true)
    pending.settle('req-quiet', { ok: true, result: {} })
    await expect(outcome).resolves.toEqual({})
  })

  it('the relative deadline rejects, clears the entry, and asks for one cancel', async () => {
    vi.useFakeTimers()
    try {
      const pending = new PendingRequests()
      const cancels: CancelReason[] = []
      const outcome = pending.expect(
        request('req-3', { deadlineMs: 10, onCancel: (reason) => cancels.push(reason) }),
      )
      expect(pending.size).toBe(1)
      vi.advanceTimersByTime(10)
      await expect(outcome).rejects.toMatchObject({ code: 'timeout', delivery: 'sent' })
      expect(pending.size).toBe(0)
      expect(cancels).toEqual(['timeout'])
      // The cleared timer cannot fire a second settlement or a second cancel.
      vi.advanceTimersByTime(1000)
      expect(cancels).toEqual(['timeout'])
    } finally {
      vi.useRealTimers()
    }
  })

  it('a dying link fails every outstanding request', async () => {
    const pending = new PendingRequests()
    const first = pending.expect(request('req-4'))
    const second = pending.expect(request('req-5'))
    expect(pending.size).toBe(2)
    pending.failAll(new SigilError('node_offline', 'the node disconnected', { delivery: 'unsent' }))
    await Promise.all([
      expect(first).rejects.toMatchObject({ code: 'node_offline', delivery: 'sent' }),
      expect(second).rejects.toMatchObject({ code: 'node_offline', delivery: 'sent' }),
    ])
    expect(pending.size).toBe(0)
  })

  it('fails one request with its own delivery and leaves other waiters sent', async () => {
    const pending = new PendingRequests()
    const unsent = pending.expect(request('req-unsent'))
    const sent = pending.expect(request('req-sent'))
    expect(
      pending.fail(
        'req-unsent',
        new SigilError('node_offline', 'the link refused', { delivery: 'unsent' }),
      ),
    ).toBe(true)
    await expect(unsent).rejects.toMatchObject({ code: 'node_offline', delivery: 'unsent' })
    expect(pending.size).toBe(1)
    pending.failAll(new SigilError('node_offline', 'the link was lost'))
    await expect(sent).rejects.toMatchObject({ code: 'node_offline', delivery: 'sent' })
  })

  it('a dying link does not ask a cancelled node to stop', async () => {
    const pending = new PendingRequests()
    const cancels: CancelReason[] = []
    const outcome = pending.expect(request('req-dead', { onCancel: (r) => cancels.push(r) }))
    pending.failAll(new SigilError('node_offline', 'the node disconnected'))
    await expect(outcome).rejects.toMatchObject({ code: 'node_offline' })
    expect(cancels).toEqual([])
  })

  it('caller cancellation wins over the deadline and asks for one cancel', async () => {
    const pending = new PendingRequests()
    const controller = new AbortController()
    const cancels: CancelReason[] = []
    const outcome = pending.expect(
      request('req-6', { signal: controller.signal, onCancel: (r) => cancels.push(r) }),
    )
    controller.abort()
    await expect(outcome).rejects.toMatchObject({ code: 'cancelled', delivery: 'sent' })
    expect(pending.size).toBe(0)
    expect(cancels).toEqual(['cancelled'])
  })

  it('an already aborted signal fails before anything is awaited', async () => {
    const pending = new PendingRequests()
    const controller = new AbortController()
    const cancels: CancelReason[] = []
    controller.abort()
    const outcome = pending.expect(
      request('req-7', { signal: controller.signal, onCancel: (r) => cancels.push(r) }),
    )
    await expect(outcome).rejects.toMatchObject({ code: 'cancelled', delivery: 'sent' })
    expect(pending.size).toBe(0)
    expect(cancels).toEqual(['cancelled'])
  })

  it('a node response never asks the node to cancel work it already finished', async () => {
    const pending = new PendingRequests()
    const controller = new AbortController()
    const cancels: CancelReason[] = []
    const outcome = pending.expect(
      request('req-answered', { signal: controller.signal, onCancel: (r) => cancels.push(r) }),
    )
    pending.settle('req-answered', { ok: true, result: { done: true } })
    await expect(outcome).resolves.toEqual({ done: true })
    // Late abort after settlement is not a terminal event either.
    controller.abort()
    expect(cancels).toEqual([])
  })

  it('duplicate ids are a caller bug, not a silent overwrite', async () => {
    const pending = new PendingRequests()
    const first = pending.expect(request('req-8'))
    expect(() => pending.expect(request('req-8'))).toThrow(/already pending/)
    pending.settle('req-8', { ok: true, result: {} })
    await expect(first).resolves.toEqual({})
    expect(pending.size).toBe(0)
  })
})
