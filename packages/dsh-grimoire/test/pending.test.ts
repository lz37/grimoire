import { describe, expect, it } from 'vitest'
import { SigilError } from '../lib/errors.js'
import { PendingRequests, type PendingOptions } from '../lib/pending.js'

function request(id: string, overrides: Partial<PendingOptions> = {}): PendingOptions {
  return { id, method: 'node.ping', deadlineMs: 1000, ...overrides }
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

  it('a wire error rejects with the upstream code and its message', async () => {
    const pending = new PendingRequests()
    const outcome = pending.expect(request('req-2'))
    pending.settle('req-2', {
      ok: false,
      error: { code: 'upstream_error', message: 'method_unknown' },
    })
    await expect(outcome).rejects.toMatchObject({ code: 'upstream_error' })
    await expect(outcome).rejects.toThrow('method_unknown')
    expect(pending.size).toBe(0)
  })

  it('the relative deadline rejects and clears the entry', async () => {
    const pending = new PendingRequests()
    const outcome = pending.expect(request('req-3', { deadlineMs: 10 }))
    await expect(outcome).rejects.toMatchObject({ code: 'timeout' })
    expect(pending.size).toBe(0)
  })

  it('a dying link fails every outstanding request', async () => {
    const pending = new PendingRequests()
    const first = pending.expect(request('req-4'))
    const second = pending.expect(request('req-5'))
    expect(pending.size).toBe(2)
    pending.failAll(new SigilError('node_offline', 'the node disconnected'))
    await Promise.all([
      expect(first).rejects.toMatchObject({ code: 'node_offline' }),
      expect(second).rejects.toMatchObject({ code: 'node_offline' }),
    ])
    expect(pending.size).toBe(0)
  })

  it('caller cancellation wins over the deadline', async () => {
    const pending = new PendingRequests()
    const controller = new AbortController()
    const outcome = pending.expect(request('req-6', { signal: controller.signal }))
    controller.abort()
    await expect(outcome).rejects.toMatchObject({ code: 'cancelled' })
    expect(pending.size).toBe(0)
  })

  it('an already aborted signal fails before anything is awaited', async () => {
    const pending = new PendingRequests()
    const controller = new AbortController()
    controller.abort()
    const outcome = pending.expect(request('req-7', { signal: controller.signal }))
    await expect(outcome).rejects.toMatchObject({ code: 'cancelled' })
    expect(pending.size).toBe(0)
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
