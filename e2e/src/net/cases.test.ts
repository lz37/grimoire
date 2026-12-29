import assert from 'node:assert/strict'
import fs from 'node:fs'
import test from 'node:test'

import { CONTEXT } from '../mode/config.ts'

import { assertOldInflightOutcome, assertParentCorrelation } from './assertions.ts'

import type { ToolRow } from '../harness/events.ts'

test.after(() => fs.rmSync(CONTEXT.runRoot, { recursive: true, force: true }))

function parentFixture() {
  const hostInput = {
    target: 'global',
    server: 'shared',
    tool: 'gated',
    arguments: { gate: 'host-order', text: 'parent-global' },
    timeout_ms: 10_000,
  }
  const stallInput = {
    target: 'ws:proj',
    server: 'shared',
    tool: 'stall',
    arguments: {},
    timeout_ms: 800,
  }
  const rows: ToolRow[] = [
    {
      callId: 'call_1',
      tool: 'mcp_tool_call',
      input: hostInput,
      status: 'completed',
      result: 'host-marker gate:host-order:parent-global',
    },
    {
      callId: 'call_2',
      tool: 'mcp_tool_call',
      input: stallInput,
      status: 'completed',
      result: 'timeout: deadline exceeded',
    },
  ]
  const steps = [{ tool: 'mcp_tool_call' }, { tool: 'mcp_tool_call' }]
  const results = [
    {
      callId: 'call_1',
      tool: 'mcp_tool_call',
      args: hostInput,
      content: 'host-marker gate:host-order:parent-global',
    },
    {
      callId: 'call_2',
      tool: 'mcp_tool_call',
      args: stallInput,
      content: 'timeout: deadline exceeded',
    },
  ]
  return { rows, steps, results }
}

void test('parent provider results must match dsh call ids, arguments, and content', () => {
  const { rows, steps, results } = parentFixture()
  assert.doesNotThrow(() => assertParentCorrelation('ok', steps, rows, results))
})

void test('parent correlation rejects swapped provider result ids', () => {
  const { rows, steps, results } = parentFixture()
  const swapped = [
    { ...results[0], callId: results[1].callId },
    { ...results[1], callId: results[0].callId },
  ]
  assert.throws(
    () => assertParentCorrelation('swapped-ids', steps, rows, swapped),
    /provider call id differs from dsh call id/,
  )
})

void test('parent correlation rejects swapped result content markers', () => {
  const { rows, steps, results } = parentFixture()
  const swapped = [
    { ...results[0], content: results[1].content },
    { ...results[1], content: results[0].content },
  ]
  assert.throws(
    () => assertParentCorrelation('swapped-markers', steps, rows, swapped),
    /provider content differs from dsh content/,
  )
})

void test('parent correlation rejects provider arguments differing from the dsh payload', () => {
  const { rows, steps, results } = parentFixture()
  const altered = [{ ...results[0], args: { ...results[0].args, tool: 'stall' } }, results[1]]
  assert.throws(
    () => assertParentCorrelation('altered-args', steps, rows, altered),
    /provider arguments differ from dsh arguments/,
  )
})

void test('parent correlation rejects a missing or extra provider result', () => {
  const { rows, steps, results } = parentFixture()
  assert.throws(
    () => assertParentCorrelation('missing', steps, rows, [results[0]]),
    /parent provider result count/,
  )
  assert.throws(
    () => assertParentCorrelation('extra', steps, rows, [...results, results[0]]),
    /parent provider result count/,
  )
})

void test('parent correlation allows a per-step content check for a truncated long result', () => {
  const { rows, steps, results } = parentFixture()
  const truncatedRows = [rows[0], { ...rows[1], result: 'truncated preview' }]
  const longResults = [
    results[0],
    { ...results[1], content: 'full tail with timeout: deadline exceeded' },
  ]
  let checked = false
  assert.doesNotThrow(() =>
    assertParentCorrelation('override', steps, truncatedRows, longResults, {
      1: (result) => {
        checked = true
        assert(result.content.includes('timeout: deadline exceeded'))
      },
    }),
  )
  assert.equal(checked, true)
})

void test('old in-flight outcome accepts the exact gated reply and rejects a stale inspect marker', () => {
  const marker = 'ws-old-marker'
  const trace = [{ event: 'reply', tool: 'gated', gate: 'ws-old-call', id: 7 }]
  assert.doesNotThrow(() =>
    assertOldInflightOutcome(`${marker} gate:ws-old-call:old-inflight`, marker, trace, 7),
  )
  const staleInspect = JSON.stringify({
    marker,
    tool: 'inspect',
    arguments: { text: 'pending-old' },
  })
  assert.throws(
    () => assertOldInflightOutcome(staleInspect, marker, trace, 7),
    /exact gated response/,
  )
})

void test('old in-flight outcome accepts a genuine abort failure and rejects stale markers or missing outcomes', () => {
  const marker = 'ws-old-marker'
  const trace = [{ event: 'abort', tool: 'gated', gate: 'ws-old-call', id: 7 }]
  assert.doesNotThrow(() =>
    assertOldInflightOutcome('mcp request cancelled: connection closed', marker, trace, 7),
  )
  assert.throws(
    () => assertOldInflightOutcome(`${marker} gate:ws-old-inflight:old-inflight`, marker, trace, 7),
    /stale endpoint content/,
  )
  assert.throws(
    () => assertOldInflightOutcome('mcp request cancelled: connection closed', marker, [], 7),
    /exactly one endpoint outcome/,
  )
  assert.throws(
    () =>
      assertOldInflightOutcome(
        'mcp request cancelled: connection closed',
        marker,
        [...trace, { event: 'reply', tool: 'gated', gate: 'ws-old-call', id: 7 }],
        7,
      ),
    /exactly one endpoint outcome/,
  )
  assert.throws(
    () => assertOldInflightOutcome('mcp request cancelled: connection closed', marker, trace, 8),
    /exactly one endpoint outcome/,
  )
})
