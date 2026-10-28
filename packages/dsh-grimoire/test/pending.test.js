import assert from 'node:assert/strict'
import test from 'node:test'
import { SigilError } from '../lib/errors.js'
import { PendingRequests } from '../lib/pending.js'

function request(id, overrides = {}) {
  return { id, method: 'node.ping', deadlineMs: 1000, ...overrides }
}

test('one response settles one request and the entry is gone afterwards', async () => {
  const pending = new PendingRequests()
  const outcome = pending.expect(request('req-1'))
  assert.equal(pending.size, 1)
  assert.equal(pending.settle('req-1', { ok: true, result: {} }), true)
  assert.deepEqual(await outcome, {})
  assert.equal(pending.size, 0)
  // A second answer for the same id is no longer a terminal event.
  assert.equal(pending.settle('req-1', { ok: true, result: { late: true } }), false)
})

test('an unknown response id is not an error, it is simply not pending', () => {
  const pending = new PendingRequests()
  assert.equal(pending.settle('never-issued', { ok: true, result: {} }), false)
})

test('a wire error rejects with the upstream code and its message', async () => {
  const pending = new PendingRequests()
  const outcome = pending.expect(request('req-2'))
  pending.settle('req-2', {
    ok: false,
    error: { code: 'upstream_error', message: 'method_unknown' },
  })
  await assert.rejects(outcome, (error) => {
    assert.equal(error.code, 'upstream_error')
    assert.match(error.message, /method_unknown/)
    assert.equal(pending.size, 0)
    return true
  })
})

test('the relative deadline rejects and clears the entry', async () => {
  const pending = new PendingRequests()
  const outcome = pending.expect(request('req-3', { deadlineMs: 10 }))
  await assert.rejects(outcome, (error) => error.code === 'timeout')
  assert.equal(pending.size, 0)
})

test('a dying link fails every outstanding request', async () => {
  const pending = new PendingRequests()
  const first = pending.expect(request('req-4'))
  const second = pending.expect(request('req-5'))
  assert.equal(pending.size, 2)
  pending.failAll(new SigilError('node_offline', 'the node disconnected'))
  await assert.rejects(first, (error) => error.code === 'node_offline')
  await assert.rejects(second, (error) => error.code === 'node_offline')
  assert.equal(pending.size, 0)
})

test('caller cancellation wins over the deadline', async () => {
  const pending = new PendingRequests()
  const controller = new AbortController()
  const outcome = pending.expect(request('req-6', { signal: controller.signal }))
  controller.abort()
  await assert.rejects(outcome, (error) => error.code === 'cancelled')
  assert.equal(pending.size, 0)
})

test('an already aborted signal fails before anything is awaited', async () => {
  const pending = new PendingRequests()
  const controller = new AbortController()
  controller.abort()
  const outcome = pending.expect(request('req-7', { signal: controller.signal }))
  await assert.rejects(outcome, (error) => error.code === 'cancelled')
  assert.equal(pending.size, 0)
})

test('duplicate ids are a caller bug, not a silent overwrite', async () => {
  const pending = new PendingRequests()
  const first = pending.expect(request('req-8'))
  assert.throws(() => pending.expect(request('req-8')), /already pending/)
  pending.settle('req-8', { ok: true, result: {} })
  assert.deepEqual(await first, {})
  assert.equal(pending.size, 0)
})
