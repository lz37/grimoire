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

import { afterEach, expect, it } from 'vitest'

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
} from '#dsh-grimoire/result/core'

import { createMemoryBridge, encodeText } from './memory-bridge.js'

import type { ResultHostBridge, ResultLimitOverrides } from '#dsh-grimoire/result/core'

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

const stores = new Set<number>()

function open(bridge: ResultHostBridge, limits: ResultLimitOverrides = LIMITS): number {
  const store = openStore({ limits }, bridge)
  stores.add(store)
  return store
}

function closeStore(store: number): Record<string, never> {
  const result = storeRelease(store)
  stores.delete(store)
  return result
}

afterEach(() => {
  for (const store of stores) closeStore(store)
})

function caughtCoreError(run: () => unknown): ResultCoreError {
  try {
    run()
  } catch (error) {
    expect.assert(error instanceof ResultCoreError, 'the failure is a typed core error')
    return error
  }
  throw new Error('expected a ResultCoreError')
}

it('opening a store writes the epoch through replace, sync and rename', () => {
  const fixture = createMemoryBridge({ startMs: 1_000 })
  const store = open(fixture.bridge)
  expect(storeEpoch(store).epoch).toBe('1')
  expect(fixture.calls, 'the epoch is staged under its temporary key').toContain('storage.replace')
  expect(fixture.calls, 'an epoch is synced before it is renamed').toContain('append.sync')
  expect(fixture.calls, 'the staged epoch replaces the record').toContain('storage.rename')
  expect(fixture.namespace.text('epoch')).toBe('1\n')

  // A second open is a second process: the epoch moves and nothing is reused.
  const reopened = open(fixture.bridge)
  expect(storeEpoch(reopened).epoch).toBe('2')
  expect(fixture.namespace.text('epoch')).toBe('2\n')
})

it('an optional host initialEpoch seeds a fresh namespace and restarts increment it', () => {
  const initial = (1n << 63n) | 0x12345678n
  const fixture = createMemoryBridge({
    startMs: 1_000,
    initialEpoch: initial.toString(),
  })
  const store = open(fixture.bridge)
  expect(storeEpoch(store).epoch).toBe(initial.toString())
  const stream = streamCreate(store, undefined, 1_200)
  expect(streamId(stream).id).toBe(`${initial.toString(36)}-1`)

  const reopened = open(fixture.bridge)
  const next = (initial + 1n).toString()
  expect(storeEpoch(reopened).epoch).toBe(next)
  expect(fixture.namespace.text('epoch')).toBe(`${(initial + 1n).toString(36)}\n`)
})

it('a host failure crosses as a structured error with its own message and payload', () => {
  const fixture = createMemoryBridge({ startMs: 0 })
  // An agent-less result is stored under the `0` sentinel prefix, and its id is the
  // first one the store hands out.
  fixture.namespace.deny(
    '0-1-1.jsonl',
    'permission_denied',
    'the host refused to create 0-1-1.jsonl',
    {
      reason: 'acl',
    },
  )
  const store = open(fixture.bridge)
  // The code is the protocol's projection of the host's io kind, exactly as the
  // node flattens a storage failure; the host's words and payload survive.
  const createFailure = caughtCoreError(() => streamCreate(store, undefined, 1_200))
  expect(createFailure.code).toBe('upstream_error')
  expect(createFailure.message).toBe('the host refused to create 0-1-1.jsonl')
  expect(createFailure.data).toStrictEqual({ reason: 'acl' })

  // Transient storage failures must not tell the index to retire a live address.
  const resolveFailure = caughtCoreError(() => storeResolve(store, undefined, '1-1'))
  expect(resolveFailure.code).toBe('upstream_error')
  expect(resolveFailure.data).toStrictEqual({ reason: 'acl' })
})

it('a page whose checkpoint is not at zero reaches the host as a seek', () => {
  const fixture = createMemoryBridge({ startMs: 0 })
  const store = open(fixture.bridge, { ...LIMITS, compactAt: 200_000, discard: 400_000 })
  const stream = streamCreate(store, undefined, 1_200)
  const line = encodeText('x\n')
  for (let index = 0; index < 1_100; index += 1) {
    streamWrite(stream, 'stdout', line)
  }
  streamFinish(stream, 'source-end')
  const page = streamPage(stream, ['1030-'])
  // `firstLine` is the file's own first line; the page's own window is the text.
  expect(page.firstLine).toBe(1)
  expect(page.lastLine).toBe(1_100)
  expect(page.text, page.text.slice(0, 32)).toMatch(/^1030:x/)
  expect(fixture.calls, 'the reader starts at a checkpoint').toContain('source.seek')
  expect(fixture.calls, 'the checkpoint is read through the host').toContain('source.read')
})

it('a read slides the idle clock, and a sweep removes what nobody read', () => {
  const fixture = createMemoryBridge({ startMs: 5_000 })
  const store = open(fixture.bridge)
  const stream = streamCreate(store, undefined, 1_200)
  streamWrite(stream, 'stdout', encodeText('one\n'))
  streamFinish(stream, 'source-end')

  fixture.namespace.advance(10)
  streamPage(stream, ['1-'])
  const written = fixture.namespace.files().find((entry) => entry.key.endsWith('.jsonl'))
  expect.assert(written !== undefined, 'the result has a file')
  expect(written.modifiedMs, 'the read slid the file its own idle clock').toBe(5_010)
  expect(fixture.calls).toContain('storage.touch')

  // Past the idle lifetime with no further read, the closed result expires.
  fixture.namespace.advance(LIMITS.idleTtlMs + 1)
  const report = storeSweep(store)
  expect(report.removed).toBe(1)
  expect(fixture.calls, 'the sweep scanned the namespace').toContain('storage.scan')
  expect(fixture.calls).toContain('storage.remove')
  expect(fixture.namespace.keys(), 'only the epoch record survives').toStrictEqual(['epoch'])
})

it('releasing a stream drops its handle and leaves the store usable', () => {
  const fixture = createMemoryBridge({ startMs: 0 })
  const store = open(fixture.bridge)
  const stream = streamCreate(store, undefined, 1_200)
  streamWrite(stream, 'stdout', encodeText('kept\n'))
  expect(streamRelease(stream)).toStrictEqual({})
  expect(caughtCoreError(() => streamWrite(stream, 'stdout', encodeText('late\n'))).code).toBe(
    'bad_frame',
  )
  expect(storeEpoch(store).epoch).toBe('1')
})

it('disposing a store releases its host handles and deletes nothing', () => {
  const fixture = createMemoryBridge({ startMs: 0 })
  const store = open(fixture.bridge)
  const stream = streamCreate(store, undefined, 1_200)
  streamWrite(stream, 'stdout', encodeText('kept\n'))
  const key = fixture.namespace.keys().find((name) => name.endsWith('.jsonl'))
  expect.assert(key !== undefined, 'the stream wrote a file')
  const kept = fixture.namespace.text(key)
  expect(
    fixture.namespace.handles().appends,
    'the stream still holds its write handle',
  ).toBeGreaterThan(0)

  // The host's shutdown: every handle goes, not one byte does.
  expect(closeStore(store)).toStrictEqual({})
  expect(fixture.namespace.handles().appends, 'the write handle was closed').toBe(0)
  expect(fixture.namespace.handles().sources).toBe(0)
  expect(fixture.namespace.text(key), 'a dispose never deletes a result').toBe(kept)
  expect(fixture.namespace.text('epoch'), 'the epoch record is untouched').toBe('1\n')
  expect(fixture.namespace.keys().toSorted()).toStrictEqual(['epoch', key].toSorted())

  // Every handle is gone, and the store cannot be used again.
  expect(caughtCoreError(() => storeEpoch(store)).code).toBe('bad_frame')
  expect(caughtCoreError(() => streamWrite(stream, 'stdout', encodeText('late\n'))).code).toBe(
    'bad_frame',
  )
})

it('a dispose leaves the open file for the next open to seal', () => {
  const fixture = createMemoryBridge({ startMs: 0 })
  const store = open(fixture.bridge)
  const stream = streamCreate(store, undefined, 1_200)
  streamWrite(stream, 'stdout', encodeText('orphan\n'))
  const key = fixture.namespace.keys().find((name) => name.endsWith('.jsonl'))
  expect.assert(key !== undefined)
  expect(fixture.namespace.text(key), 'the file is open').not.toContain('"k":"end"')

  closeStore(store)
  // A new process over the same namespace seals what the last one left open.
  const restarted = open(fixture.bridge)
  expect(storeEpoch(restarted).epoch).toBe('2')
  expect(fixture.namespace.text(key)).toContain('"reason":"node-shutdown"')
  const page = storePage(restarted, undefined, '1-1', ['1-'])
  expect(page.closed).toBe(true)
  expect(page.endReason).toBe('node-shutdown')
})
