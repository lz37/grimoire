/**
 * The bridge itself: the synchronous host adapter, reached through the exports.
 *
 * The shared corpus proves that the two builds of the core agree. These tests cover
 * what the corpus cannot see, because it drives only the semantics the core owns:
 * that a real host is what the core talks to — `replace`/`sync`/`rename` for the
 * epoch, `seek`/`read` for a checkpointed page, `touch` for a read that keeps a
 * result alive, `remove`/`scan` for a sweep — and that a host failure arrives as its
 * own code and payload instead of a string.
 */

import assert from 'node:assert/strict'
import test from 'node:test'

import {
  ResultCoreError,
  openStore,
  storeEpoch,
  storePage,
  storeRelease,
  storeResolve,
  storeSweep,
  streamCreate,
  streamFinish,
  streamId,
  streamPage,
  streamRelease,
  streamWrite,
} from '../dist/index.js'

import { createMemoryBridge, encodeText } from './memory-bridge.ts'

/** Limits small enough to exercise compaction and sweeping quickly. */
const LIMITS = {
  retain: 3_000,
  compactAt: 6_000,
  discard: 200_000,
  idleTtlMs: 60_000,
  maxLifetimeMs: 600_000,
  quota: 100_000,
  sweepIntervalMs: 1_000,
}

void test('opening a store writes the epoch through replace, sync and rename', () => {
  const fixture = createMemoryBridge({ startMs: 1_000 })
  const store = openStore({ limits: LIMITS }, fixture.bridge)
  assert.equal(storeEpoch(store).epoch, '1')
  assert.ok(
    fixture.calls.includes('storage.replace'),
    'the epoch is staged under its temporary key',
  )
  assert.ok(fixture.calls.includes('append.sync'), 'an epoch is synced before it is renamed')
  assert.ok(fixture.calls.includes('storage.rename'), 'the staged epoch replaces the record')
  assert.equal(fixture.namespace.text('epoch'), '1\n')

  // A second open is a second process: the epoch moves and nothing is reused.
  const reopened = openStore({ limits: LIMITS }, fixture.bridge)
  assert.equal(storeEpoch(reopened).epoch, '2')
  assert.equal(fixture.namespace.text('epoch'), '2\n')
})

void test('an optional host initialEpoch seeds a fresh namespace and restarts increment it', () => {
  const initial = (1n << 63n) | 0x12345678n
  const fixture = createMemoryBridge({
    startMs: 1_000,
    initialEpoch: initial.toString(),
  })
  const store = openStore({ limits: LIMITS }, fixture.bridge)
  assert.equal(storeEpoch(store).epoch, initial.toString())
  const stream = streamCreate(store, undefined, 1_200)
  assert.equal(streamId(stream).id, `${initial.toString(36)}-1`)

  const reopened = openStore({ limits: LIMITS }, fixture.bridge)
  const next = (initial + 1n).toString()
  assert.equal(storeEpoch(reopened).epoch, next)
  assert.equal(fixture.namespace.text('epoch'), `${(initial + 1n).toString(36)}\n`)
})

void test('a host failure crosses as a structured error with its own message and payload', () => {
  const fixture = createMemoryBridge({ startMs: 0 })
  // An agent-less result is stored under the `0` sentinel prefix, and its id is the
  // first one the store hands out.
  fixture.namespace.deny(
    '0-1-1.jsonl',
    'permission_denied',
    'the host refused to create 0-1-1.jsonl',
    { reason: 'acl' },
  )
  const store = openStore({ limits: LIMITS }, fixture.bridge)
  assert.throws(
    () => streamCreate(store, undefined, 1_200),
    (error: unknown) => {
      assert.ok(error instanceof ResultCoreError, 'the failure is a typed core error')
      // The code is the protocol's projection of the host's io kind, exactly as the
      // node flattens a storage failure; the host's words and payload survive.
      assert.equal(error.code, 'upstream_error')
      assert.equal(error.message, 'the host refused to create 0-1-1.jsonl')
      assert.deepEqual(error.data, { reason: 'acl' })
      return true
    },
  )
  // Transient storage failures must not tell the index to retire a live address.
  assert.throws(
    () => storeResolve(store, undefined, '1-1'),
    (error: unknown) => {
      assert.ok(error instanceof ResultCoreError)
      assert.equal(error.code, 'upstream_error')
      assert.deepEqual(error.data, { reason: 'acl' })
      return true
    },
  )
})

void test('a page whose checkpoint is not at zero reaches the host as a seek', () => {
  const fixture = createMemoryBridge({ startMs: 0 })
  const store = openStore(
    { limits: { ...LIMITS, compactAt: 200_000, discard: 400_000 } },
    fixture.bridge,
  )
  const stream = streamCreate(store, undefined, 1_200)
  for (let index = 0; index < 1_100; index += 1) {
    streamWrite(stream, 'stdout', encodeText('x\n'))
  }
  streamFinish(stream, 'source-end')
  const page = streamPage(stream, ['1030-'])
  // `firstLine` is the file's own first line; the page's own window is the text.
  assert.equal(page.firstLine, 1)
  assert.equal(page.lastLine, 1_100)
  assert.ok(page.text.startsWith('1030:x'), page.text.slice(0, 32))
  assert.ok(fixture.calls.includes('source.seek'), 'the reader starts at a checkpoint')
  assert.ok(fixture.calls.includes('source.read'), 'the checkpoint is read through the host')
})

void test('a read slides the idle clock, and a sweep removes what nobody read', () => {
  const fixture = createMemoryBridge({ startMs: 5_000 })
  const store = openStore({ limits: LIMITS }, fixture.bridge)
  const stream = streamCreate(store, undefined, 1_200)
  streamWrite(stream, 'stdout', encodeText('one\n'))
  streamFinish(stream, 'source-end')

  fixture.namespace.advance(10)
  streamPage(stream, ['1-'])
  const written = fixture.namespace.files().find((entry) => entry.key.endsWith('.jsonl'))
  assert.ok(written !== undefined, 'the result has a file')
  assert.equal(written.modifiedMs, 5_010, 'the read slid the file its own idle clock')
  assert.ok(fixture.calls.includes('storage.touch'))

  // Past the idle lifetime with no further read, the closed result expires.
  fixture.namespace.advance(LIMITS.idleTtlMs + 1)
  const report = storeSweep(store)
  assert.equal(report.removed, 1)
  assert.ok(fixture.calls.includes('storage.scan'), 'the sweep scanned the namespace')
  assert.ok(fixture.calls.includes('storage.remove'))
  assert.equal(fixture.namespace.keys().length, 1, 'only the epoch record survives')
  assert.equal(fixture.namespace.keys()[0], 'epoch')
})

void test('releasing a stream drops its handle and leaves the store usable', () => {
  const fixture = createMemoryBridge({ startMs: 0 })
  const store = openStore({ limits: LIMITS }, fixture.bridge)
  const stream = streamCreate(store, undefined, 1_200)
  streamWrite(stream, 'stdout', encodeText('kept\n'))
  assert.deepEqual(streamRelease(stream), {})
  assert.throws(
    () => streamWrite(stream, 'stdout', encodeText('late\n')),
    (error: unknown) => {
      assert.ok(error instanceof ResultCoreError)
      assert.equal(error.code, 'bad_frame')
      return true
    },
  )
  // The store still lists what the released stream wrote.
  assert.equal(storeEpoch(store).epoch, '1')
})

void test('disposing a store releases its host handles and deletes nothing', () => {
  const fixture = createMemoryBridge({ startMs: 0 })
  const store = openStore({ limits: LIMITS }, fixture.bridge)
  const stream = streamCreate(store, undefined, 1_200)
  streamWrite(stream, 'stdout', encodeText('kept\n'))
  const key = fixture.namespace.keys().find((name) => name.endsWith('.jsonl'))
  assert.ok(key !== undefined, 'the stream wrote a file')
  const kept = fixture.namespace.text(key)
  assert.ok(fixture.namespace.handles().appends > 0, 'the stream still holds its write handle')

  // The host's shutdown: every handle goes, not one byte does.
  assert.deepEqual(storeRelease(store), {})
  assert.equal(fixture.namespace.handles().appends, 0, 'the write handle was closed')
  assert.equal(fixture.namespace.handles().sources, 0)
  assert.equal(fixture.namespace.text(key), kept, 'a dispose never deletes a result')
  assert.equal(fixture.namespace.text('epoch'), '1\n', 'the epoch record is untouched')
  assert.deepEqual(fixture.namespace.keys().toSorted(), ['epoch', key].toSorted())

  // Every handle is gone, and the store cannot be used again.
  assert.throws(
    () => storeEpoch(store),
    (error: unknown) => {
      assert.ok(error instanceof ResultCoreError)
      assert.equal(error.code, 'bad_frame')
      return true
    },
  )
  assert.throws(
    () => streamWrite(stream, 'stdout', encodeText('late\n')),
    (error: unknown) => {
      assert.ok(error instanceof ResultCoreError)
      assert.equal(error.code, 'bad_frame')
      return true
    },
  )
})

void test('a dispose leaves the open file for the next open to seal', () => {
  const fixture = createMemoryBridge({ startMs: 0 })
  const store = openStore({ limits: LIMITS }, fixture.bridge)
  const stream = streamCreate(store, undefined, 1_200)
  streamWrite(stream, 'stdout', encodeText('orphan\n'))
  const key = fixture.namespace.keys().find((name) => name.endsWith('.jsonl'))
  assert.ok(key !== undefined)
  assert.equal(fixture.namespace.text(key).includes('"k":"end"'), false, 'the file is open')

  storeRelease(store)
  // A new process over the same namespace seals what the last one left open.
  const restarted = openStore({ limits: LIMITS }, fixture.bridge)
  assert.equal(storeEpoch(restarted).epoch, '2')
  const sealed = fixture.namespace.text(key)
  assert.ok(sealed.includes('"reason":"node-shutdown"'), sealed)
  const page = storePage(restarted, undefined, '1-1', ['1-'])
  assert.equal(page.closed, true)
  assert.equal(page.endReason, 'node-shutdown')
})
