import assert from 'node:assert/strict'

import { valueOf } from '../harness/events.ts'
import { correlatedResults } from '../harness/scripted.ts'

import { assertStarts, script, serve, workspaceConfig } from './kit.ts'
import { nodeTarget, providerRequests } from './profile.ts'

import type { ToolRow } from '../harness/events.ts'

import type { Case } from './profile.ts'

const workspace = 'ws:proj'
const shared = 'shared'
const dynamicTools = ['a-b', 'a_b', 'foo.bar', '1st', '工具', 'shell'] as const

function providerResults(test: Case, delegated: boolean) {
  const latest = providerRequests(test.id, delegated).at(-1)
  if (latest === undefined)
    throw new Error(`${test.id}: no ${delegated ? 'child' : 'parent'} provider request`)
  return correlatedResults(latest.messages)
}

export interface ParentResult {
  readonly tool: string
  readonly args: Record<string, unknown>
  readonly content: string
  readonly callId: string
}

type TraceEntry = {
  readonly event: string
  readonly tool?: string
  readonly gate?: string
  readonly id?: number | string
}

/**
 * Correlate each parent provider result with the dsh row for the same scripted
 * step by call id, tool name, arguments and (unless overridden for a truncated
 * long result) content. A swapped id, marker or payload fails instead of lining
 * up positionally.
 */
export function assertParentCorrelation(
  label: string,
  steps: readonly { readonly tool?: string }[],
  rows: readonly ToolRow[],
  results: readonly ParentResult[],
  overrides: Readonly<Record<number, (result: ParentResult, row: ToolRow) => void>> = {},
): void {
  assert.equal(rows.length, steps.length, `${label}: parent dsh row count`)
  assert.equal(results.length, steps.length, `${label}: parent provider result count`)
  for (const [index, step] of steps.entries()) {
    const row = rows[index]
    const result = results[index]
    assert(row !== undefined && result !== undefined)
    assert.equal(row.tool, step.tool, `${label}: step ${index} dsh tool`)
    assert.equal(result.tool, step.tool, `${label}: step ${index} provider tool`)
    assert.equal(
      result.callId,
      row.callId,
      `${label}: step ${index} provider call id differs from dsh call id`,
    )
    assert.deepEqual(
      result.args,
      row.input,
      `${label}: step ${index} provider arguments differ from dsh arguments`,
    )
    const override = overrides[index]
    if (override === undefined)
      assert.equal(
        result.content.trim(),
        row.result.trim(),
        `${label}: step ${index} provider content differs from dsh content`,
      )
    else override(result, row)
  }
}

/** Exactly one delivered response or aborted request for the old gated call. */
export function oldInflightSettlement(
  trace: readonly TraceEntry[],
  receiptId: number | string | undefined,
): 'reply' | 'abort' {
  assert(receiptId !== undefined, 'old gated call has no request id')
  const replies = trace.filter(
    (entry) =>
      entry.event === 'reply' &&
      entry.tool === 'gated' &&
      entry.gate === 'ws-old-call' &&
      entry.id === receiptId,
  )
  const aborts = trace.filter(
    (entry) =>
      entry.event === 'abort' &&
      entry.tool === 'gated' &&
      entry.gate === 'ws-old-call' &&
      entry.id === receiptId,
  )
  assert.equal(
    replies.length + aborts.length,
    1,
    'old gated call must have exactly one endpoint outcome',
  )
  return replies.length === 1 ? 'reply' : 'abort'
}

/**
 * An aborted old in-flight call may only report the exact gated answer backed
 * by a delivered reply, or a genuine failure backed by an observed abort. A
 * stale answer from the earlier inspect call is rejected in both cases.
 */
export function assertOldInflightOutcome(
  content: string,
  marker: string,
  trace: readonly TraceEntry[],
  receiptId: number | string | undefined,
): void {
  const outcome = oldInflightSettlement(trace, receiptId)
  if (outcome === 'reply') {
    assert.equal(
      content.trim(),
      `${marker} gate:ws-old-call:old-inflight`,
      'old gated call did not return the exact gated response',
    )
    return
  }
  assert(!content.includes(marker), 'aborted gated call returned stale endpoint content')
  assert.match(
    content,
    /cancel|clos|disconn|unavailable|failed|stopped|error|gone/iu,
    'aborted gated call did not report a failure',
  )
}

/** Race an endpoint wait against the scenario promise so an early run failure aborts cleanup. */
function waitForRun<T>(run: Promise<unknown>, wait: Promise<T>, label: string): Promise<T> {
  const failed = run.then(
    () => {
      throw new Error(`${label}: scenario ended before the endpoint event`)
    },
    (error: unknown) => {
      throw error
    },
  )
  return Promise.race([wait, failed])
}

function assertInspect(row: ToolRow, marker: string, args: Record<string, unknown>) {
  assert.equal(row.status, 'completed', row.result.slice(0, 350))
  assert.deepEqual(JSON.parse(row.result), { marker, tool: 'inspect', arguments: args })
}

function assertDescribed(row: ToolRow, marker: string, tool: string) {
  assert.equal(row.status, 'completed', row.result.slice(0, 350))
  assert(
    row.result.includes(`## ${tool}`),
    `missing heading for ${tool}: ${row.result.slice(0, 300)}`,
  )
  assert(row.result.includes(`${marker} ${tool}`), `missing ${marker} marker in describe`)
}

function assertRejected(row: ToolRow, field: string) {
  assert(row.result.includes(field), `rejection did not name ${field}: ${row.result.slice(0, 350)}`)
  assert.match(
    row.result,
    /bad_frame|invalid arguments|invalid_arguments|unknown_property|type|minimum/iu,
  )
}

function inputOf(row: ToolRow): Record<string, unknown> {
  assert(row.input && typeof row.input === 'object')
  return row.input as Record<string, unknown>
}

function assertNoMarker(row: ToolRow, marker: string) {
  assert(!row.result.includes(marker), `unexpected ${marker} in ${row.tool} result`)
}

/**
 * A3: parameter fidelity through the real dsh contract, the host/node MCP
 * runtime and the wire transports. One server name exists on all three target
 * kinds; every business field is inspected on the upstream endpoint, not in a
 * rendered summary.
 */
async function a3Params(test: Case) {
  const globalPeer = await serve(test, 'host_param', 'json')
  const nodePeer = await serve(test, 'node_param', 'stream')
  const projPeer = await serve(test, 'proj_param', 'legacy')
  test.host.param = globalPeer.config
  test.node = { param: nodePeer.config }
  workspaceConfig(test, 'proj', { param: projPeer.config })
  const targets = [
    { target: 'global', peer: globalPeer },
    { target: nodeTarget, peer: nodePeer },
    { target: workspace, peer: projPeer },
  ] as const
  const plan = script(test)
  plan.open('proj')
  for (const { target, peer } of targets) {
    const args = { target, server: 'param' }
    plan.step('mcp_ls', args, (row) => {
      assert.equal(row.status, 'completed', row.result.slice(0, 300))
      for (const name of ['inspect', ...dynamicTools])
        assert(row.result.includes(`| param | ${name} |`), `catalog missing ${name}`)
    })
    plan.step('mcp_tool_describe', { ...args, tool: 'a-b' }, (row) =>
      assertDescribed(row, peer.marker, 'a-b'),
    )
    const richArgs = {
      target: `business-${target}`,
      selector: ['business-selector', 'raw'],
      result_id: 'business-result-id',
      false: false,
      zero: 0,
      nil: null,
      empty: '',
      padded: '  padded  ',
      quote: 'he said "hi"',
      backslash: 'C:\\tmp\\x',
      newline: 'line1\nline2\r\n',
      unicode: '多字节 émoji 🚀 工具',
      nested: {
        target: 'inner-target',
        selector: { zero: 0, no: false, nothing: null },
        result_id: ['r1', 2, null],
        list: [1, false, null, { deep: ['a', '', '  '] }],
      },
      emptyObject: {},
      emptyArray: [],
    }
    plan.step(
      'mcp_tool_call',
      { target, server: 'param', tool: 'inspect', arguments: richArgs, timeout: 10_000 },
      (row) => assertInspect(row, peer.marker, richArgs),
    )
    plan.step(
      'mcp_tool_call',
      { target, server: 'param', tool: 'inspect', timeout: 10_000 },
      (row) => assertInspect(row, peer.marker, {}),
    )
    plan.step(
      'mcp_tool_call',
      { target, server: 'param', tool: 'inspect', arguments: {}, timeout: 10_000 },
      (row) => assertInspect(row, peer.marker, {}),
    )
    for (const name of dynamicTools) {
      plan.step(
        'mcp_tool_call',
        {
          target,
          server: 'param',
          tool: name,
          arguments: { text: `dyn-${name}` },
          timeout: 10_000,
        },
        (row) => {
          assert.equal(row.status, 'completed', row.result.slice(0, 300))
          assert.equal(row.result.trim(), `${peer.marker} ${name}: dyn-${name}`)
        },
      )
    }
  }
  // Invalid top-level fields must die at the contract, before any endpoint.
  plan.step(
    'mcp_tool_call',
    {
      target: 'global',
      server: 'param',
      tool: 'inspect',
      arguments: {},
      selector: ['1-2'],
      timeout: 10_000,
    },
    (row) => assertRejected(row, 'selector'),
  )
  plan.step(
    'mcp_tool_call',
    { target: nodeTarget, server: 'param', tool: 'inspect', arguments: [], timeout: 10_000 },
    (row) => assertRejected(row, 'arguments'),
  )
  plan.step(
    'mcp_tool_call',
    { target: workspace, server: 'param', tool: 'inspect', arguments: null, timeout: 10_000 },
    (row) => assertRejected(row, 'arguments'),
  )
  plan.step(
    'mcp_tool_call',
    { target: 'global', server: 'param', tool: 'inspect', arguments: {}, timeout: 0 },
    (row) => assertRejected(row, 'timeout'),
  )
  await plan.verify()
  for (const { target, peer } of targets) {
    assertStarts(peer, 1)
    assert(
      peer.receipts.every((r) => r.valid && r.auth),
      `${peer.marker}: invalid wire receipt`,
    )
    const calls = peer.receipts.filter((r) => r.method === 'tools/call')
    const expected = 3 + dynamicTools.length
    assert.equal(calls.length, expected, `${peer.marker}: invalid call reached upstream`)
    const inspect = calls.filter((r) => r.tool === 'inspect')
    assert.equal(inspect.length, 3, `${peer.marker}: inspect count`)
    assert(
      inspect.every((r) => r.hasArguments === true),
      `${peer.marker}: arguments omitted upstream`,
    )
    const richArgs = inspect.find((r) => {
      const args = r.arguments
      return (
        typeof args === 'object' &&
        args !== null &&
        'target' in args &&
        args.target === `business-${target}`
      )
    })
    assert(richArgs, `${peer.marker}: rich arguments did not reach upstream`)
    assert.deepEqual(richArgs.arguments, {
      target: `business-${target}`,
      selector: ['business-selector', 'raw'],
      result_id: 'business-result-id',
      false: false,
      zero: 0,
      nil: null,
      empty: '',
      padded: '  padded  ',
      quote: 'he said "hi"',
      backslash: 'C:\\tmp\\x',
      newline: 'line1\nline2\r\n',
      unicode: '多字节 émoji 🚀 工具',
      nested: {
        target: 'inner-target',
        selector: { zero: 0, no: false, nothing: null },
        result_id: ['r1', 2, null],
        list: [1, false, null, { deep: ['a', '', '  '] }],
      },
      emptyObject: {},
      emptyArray: [],
    })
    const empty = inspect.filter((r) => r !== richArgs)
    assert.equal(empty.length, 2)
    for (const receipt of empty) {
      assert.deepEqual(receipt.arguments, {})
      assert.equal(receipt.hasArguments, true)
    }
    for (const name of dynamicTools) {
      const receipts = calls.filter((r) => r.tool === name)
      assert.equal(receipts.length, 1, `${peer.marker}: ${name} routed wrong`)
      assert.deepEqual(receipts[0].arguments, { text: `dyn-${name}` })
    }
  }
}

/**
 * R1 concurrency: parent and child overlap on two targets, the later request is
 * released first, and a stalled timeout on a third target is cancelled while the
 * child's other call succeeds. The wire trace supplies the ordering; no result
 * text is used as a proxy for timing.
 */
async function r1Overlap(test: Case) {
  const childTask = 'R1 child task: concurrent calls'
  const hostPeer = await serve(test, 'host_r1', 'json')
  const nodePeer = await serve(test, 'node_r1', 'stream')
  const wsPeer = await serve(test, 'ws_r1', 'json')
  test.host[shared] = hostPeer.config
  test.node = { [shared]: nodePeer.config }
  workspaceConfig(test, 'proj', { [shared]: wsPeer.config })
  const plan = script(test, { childTask })
  plan.open('proj')
  plan.step(
    'subagent',
    {
      description: 'R1 overlap child',
      prompt: childTask,
      default_target: workspace,
      permissions: { allow: ['global', nodeTarget, workspace] },
    },
    (row) => {
      assert.equal(row.status, 'completed', row.result.slice(0, 300))
      assert.match(row.result, /started subagent/iu)
    },
  )
  plan.step(
    'mcp_tool_call',
    {
      target: 'global',
      server: shared,
      tool: 'gated',
      arguments: { gate: 'host-A', text: 'parent-global' },
      timeout: 10_000,
    },
    (row) => {
      assert.equal(row.status, 'completed', row.result.slice(0, 300))
      assert(row.result.includes(`${hostPeer.marker} gate:host-A:parent-global`))
      assertNoMarker(row, nodePeer.marker)
      assertNoMarker(row, wsPeer.marker)
    },
  )
  plan.step(
    'mcp_tool_call',
    {
      target: workspace,
      server: shared,
      tool: 'stall',
      arguments: {},
      timeout: 2500,
    },
    (row) => {
      assert.match(row.result, /timeout|deadline|timed out/iu)
      assertNoMarker(row, hostPeer.marker)
      assertNoMarker(row, nodePeer.marker)
      assertNoMarker(row, wsPeer.marker)
    },
  )
  plan.echo(workspace, shared, `${wsPeer.marker} `)
  plan.step('wait', { subagents: ['$CHILD_ID'], timeout: 20_000 }, (row) => {
    assert.equal(row.status, 'completed', row.result.slice(0, 300))
    assert.match(row.result, /subagent|completed|finished/iu)
  })
  plan.childStep('mcp_tool_call', {
    target: workspace,
    server: shared,
    tool: 'gated',
    arguments: { gate: 'child-start', text: 'child-start' },
    timeout: 10_000,
  })
  plan.childStep('mcp_tool_call', {
    target: nodeTarget,
    server: shared,
    tool: 'gated',
    arguments: { gate: 'node-B', text: 'child-node' },
    timeout: 10_000,
  })
  plan.childStep('mcp_tool_call', {
    target: nodeTarget,
    server: shared,
    tool: 'gated',
    arguments: { gate: 'node-C', text: 'child-echo' },
    timeout: 10_000,
  })
  plan.childText('R1 child complete.')

  const run = plan.verify()
  try {
    const hostReq = await waitForRun(
      run,
      hostPeer.waitFor(
        (e) =>
          e.event === 'request' &&
          e.tool === 'gated' &&
          typeof e.arguments === 'object' &&
          e.arguments !== null &&
          (e.arguments as Record<string, unknown>)['gate'] === 'host-A',
        'host gated host-A',
      ),
      'host gated host-A',
    )
    const wsStartReq = await waitForRun(
      run,
      wsPeer.waitFor(
        (e) =>
          e.event === 'request' &&
          e.tool === 'gated' &&
          typeof e.arguments === 'object' &&
          e.arguments !== null &&
          (e.arguments as Record<string, unknown>)['gate'] === 'child-start',
        'workspace child-start',
      ),
      'workspace child-start',
    )
    wsPeer.release('child-start')
    const wsStartReply = await waitForRun(
      run,
      wsPeer.waitFor(
        (e) => e.event === 'reply' && e.gate === 'child-start',
        'workspace child-start reply',
      ),
      'workspace child-start reply',
    )
    assert(wsStartReq.at <= wsStartReply.at)
    const nodeBReq = await waitForRun(
      run,
      nodePeer.waitFor(
        (e) =>
          e.event === 'request' &&
          e.tool === 'gated' &&
          typeof e.arguments === 'object' &&
          e.arguments !== null &&
          (e.arguments as Record<string, unknown>)['gate'] === 'node-B',
        'node gated node-B',
      ),
      'node gated node-B',
    )
    assert(hostReq.at < nodeBReq.at, 'host request did not precede node-B')
    nodePeer.release('node-B')
    const nodeBReply = await waitForRun(
      run,
      nodePeer.waitFor((e) => e.event === 'reply' && e.gate === 'node-B', 'node-B reply'),
      'node-B reply',
    )
    assert(!hostPeer.trace.some((e) => e.event === 'reply' && e.gate === 'host-A'))
    hostPeer.release('host-A')
    const hostReply = await waitForRun(
      run,
      hostPeer.waitFor((e) => e.event === 'reply' && e.gate === 'host-A', 'host-A reply'),
      'host-A reply',
    )
    assert(nodeBReply.at < hostReply.at, 'node-B did not settle before host-A')

    const stallReq = await waitForRun(
      run,
      wsPeer.waitFor((e) => e.event === 'request' && e.tool === 'stall', 'workspace stall request'),
      'workspace stall request',
    )
    await waitForRun(
      run,
      nodePeer.waitFor(
        (e) =>
          e.event === 'request' &&
          e.tool === 'gated' &&
          typeof e.arguments === 'object' &&
          e.arguments !== null &&
          (e.arguments as Record<string, unknown>)['gate'] === 'node-C',
        'node gated node-C',
      ),
      'node gated node-C',
    )
    nodePeer.release('node-C')
    const nodeCReply = await waitForRun(
      run,
      nodePeer.waitFor((e) => e.event === 'reply' && e.gate === 'node-C', 'node-C reply'),
      'node-C reply',
    )
    const stallAbort = await waitForRun(
      run,
      wsPeer.waitFor((e) => e.event === 'abort' && e.tool === 'stall', 'workspace stall abort'),
      'workspace stall abort',
    )
    assert(stallReq.at < nodeCReply.at, 'stall was not still in flight when node-C replied')
    assert(nodeCReply.at < stallAbort.at, 'node-C did not succeed before stall timeout')
    const rows = await run
    const child = providerResults(test, true)
    assert.equal(child.length, 3, 'missing child tool results')
    const expected = [
      {
        args: {
          target: workspace,
          server: shared,
          tool: 'gated',
          arguments: { gate: 'child-start', text: 'child-start' },
          timeout: 10_000,
        },
        content: `${wsPeer.marker} gate:child-start:child-start`,
      },
      {
        args: {
          target: nodeTarget,
          server: shared,
          tool: 'gated',
          arguments: { gate: 'node-B', text: 'child-node' },
          timeout: 10_000,
        },
        content: `${nodePeer.marker} gate:node-B:child-node`,
      },
      {
        args: {
          target: nodeTarget,
          server: shared,
          tool: 'gated',
          arguments: { gate: 'node-C', text: 'child-echo' },
          timeout: 10_000,
        },
        content: `${nodePeer.marker} gate:node-C:child-echo`,
      },
    ] as const
    for (const [index, call] of expected.entries()) {
      const result = child[index]
      assert.equal(result.tool, 'mcp_tool_call', `child result ${index} tool`)
      assert.deepEqual(result.args, call.args, `child result ${index} arguments`)
      assert.equal(result.content.trim(), call.content, `child result ${index} content`)
    }
    assert(child.every((result) => !result.content.includes(hostPeer.marker)))
    assertParentCorrelation('r1-overlap', test.steps, rows, providerResults(test, false))
  } catch (error) {
    test.abort?.()
    await run.catch(() => {})
    throw error
  }
  assertStarts(hostPeer, 1)
  assertStarts(nodePeer, 1)
  assertStarts(wsPeer, 1)
  for (const peer of test.endpoints) {
    assert(
      peer.receipts.every((r) => r.valid && r.auth),
      `${peer.marker}: invalid wire receipt`,
    )
  }
  assert.equal(hostPeer.receipts.filter((r) => r.method === 'tools/call').length, 1)
  assert.equal(nodePeer.receipts.filter((r) => r.method === 'tools/call').length, 2)
  assert.equal(wsPeer.receipts.filter((r) => r.method === 'tools/call').length, 3)
  const stalls = wsPeer.receipts.filter((r) => r.tool === 'stall')
  assert.equal(stalls.length, 1, 'stall was replayed')
  const stall = stalls[0]
  assert(
    wsPeer.receipts.some(
      (r) => r.id === stall.id && (r.event === 'aborted' || r.method === 'notifications/cancelled'),
    ),
    'timeout did not cancel the upstream call',
  )
}

/**
 * R1 results: a large isError answer is stored on each target without losing
 * isError, read twice on its original target without another upstream call, and
 * not readable through a sibling target.
 */
async function r1Results(test: Case) {
  const hostPeer = await serve(test, 'host_res', 'json')
  const nodePeer = await serve(test, 'node_res', 'stream')
  const wsPeer = await serve(test, 'ws_res', 'legacy')
  test.host[shared] = hostPeer.config
  test.node = { [shared]: nodePeer.config }
  workspaceConfig(test, 'proj', { [shared]: wsPeer.config })
  const plan = script(test)
  plan.open('proj')
  const ids = new Map<string, string>()
  const targets = [
    { target: 'global', peer: hostPeer, wrong: nodeTarget },
    { target: nodeTarget, peer: nodePeer, wrong: workspace },
    { target: workspace, peer: wsPeer, wrong: 'global' },
  ] as const
  for (const { target, peer, wrong } of targets) {
    plan.step(
      'mcp_tool_call',
      { target, server: shared, tool: 'bulk_error', arguments: {}, timeout: 10_000 },
      (row) => {
        assert.equal(row.status, 'completed', row.result.slice(0, 350))
        const shown = providerResults(test, false).find(
          (item) => item.callId === row.callId,
        )?.content
        assert(
          shown && shown.startsWith('{"isError":true,"content":"'),
          'large isError bit was lost',
        )
        assert(shown.includes(`${peer.marker} error-last`))
        assert(!shown.includes(`${peer.marker} error-first`))
        const hint = /result_read \{ target: \\"([^"]+)\\", id: \\"([^"\\]+)\\"/u.exec(shown)
        assert(hint, 'continuation hint missing')
        assert.equal(hint[1], target)
        ids.set(row.callId, hint[2])
      },
    )
    plan.step(
      'result_read',
      { target: '$RESULT_TARGET', id: '$RESULT_ID', selector: ['-2'] },
      (row) => {
        assert.equal(row.status, 'completed', row.result.slice(0, 350))
        assert.equal(inputOf(row).target, target)
        assert(row.result.includes(`${peer.marker} error-last`))
        assert(!row.result.includes(`${peer.marker} error-first`))
      },
    )
    plan.step(
      'result_read',
      { target: '$RESULT_TARGET', id: '$RESULT_ID', selector: ['1-2'] },
      (row) => {
        assert.equal(row.status, 'completed', row.result.slice(0, 350))
        assert.equal(inputOf(row).target, target)
        assert(row.result.includes(`${peer.marker} error-first`))
        assert(!row.result.includes(`${peer.marker} error-last`))
      },
    )
    plan.step('result_read', { target: wrong, id: '$RESULT_ID', selector: ['-2'] }, (row) => {
      assert.equal(inputOf(row).target, wrong)
      assert(!row.result.includes(`${peer.marker} error-last`))
      assert.match(
        row.result,
        /gone|no result|not.found|not.available|expired|unknown|not.exist|no.such|denied|invalid|not.owned|missing|unavailable|not.accessible/iu,
      )
    })
  }
  const rows = await plan.verify()
  const bulkRows = rows.filter((row) => row.tool === 'mcp_tool_call')
  assert.equal(bulkRows.length, 3)
  for (const [index, { target, peer }] of targets.entries()) {
    const row = bulkRows[index]
    const id = ids.get(row.callId)
    assert(id, `${target}: missing result id in hint`)
    const reads = rows.filter(
      (candidate) =>
        candidate.tool === 'result_read' &&
        inputOf(candidate).target === target &&
        inputOf(candidate).id === id,
    )
    assert(reads.length >= 2, `${target}: two reads did not reuse id ${id}`)
    assertStarts(peer, 1)
    assert(peer.receipts.every((r) => r.valid && r.auth))
    const calls = peer.receipts.filter((r) => r.method === 'tools/call')
    assert.equal(calls.length, 1, `${peer.marker}: result_read replayed upstream`)
    assert.equal(calls[0].tool, 'bulk_error')
  }
}

/**
 * X1: same-named servers on global/node/workspace, nested business fields with
 * the reserved names, one refusal, one large result, one timeout, a denied child
 * target with zero upstream arrivals, and deliberately reversed responses.
 */
async function x1Attribution(test: Case) {
  const childTask = 'X1 child task: denied and reversed'
  const hostPeer = await serve(test, 'host_x1', 'json')
  const nodePeer = await serve(test, 'node_x1', 'stream')
  const wsPeer = await serve(test, 'ws_x1', 'legacy')
  test.host[shared] = hostPeer.config
  test.node = { [shared]: nodePeer.config }
  workspaceConfig(test, 'proj', { [shared]: wsPeer.config })
  const plan = script(test, { childTask })
  plan.open('proj')
  plan.step(
    'subagent',
    {
      description: 'X1 child',
      prompt: childTask,
      default_target: workspace,
      permissions: { allow: [workspace] },
    },
    (row) => {
      assert.equal(row.status, 'completed', row.result.slice(0, 300))
      assert.match(row.result, /started subagent/iu)
    },
  )
  plan.step(
    'mcp_tool_call',
    {
      target: 'global',
      server: shared,
      tool: 'gated',
      arguments: { gate: 'host-order', text: 'parent-global' },
      timeout: 10_000,
    },
    (row) => {
      assert.equal(row.status, 'completed', row.result.slice(0, 300))
      assert.equal(row.result.trim(), `${hostPeer.marker} gate:host-order:parent-global`)
      assertNoMarker(row, nodePeer.marker)
      assertNoMarker(row, wsPeer.marker)
    },
  )
  const refuseArgs = { target: 'biz-refuse', selector: ['s'], result_id: 'r-refuse' }
  plan.step(
    'mcp_tool_call',
    { target: nodeTarget, server: shared, tool: 'refuse', arguments: refuseArgs, timeout: 10_000 },
    (row) => {
      assert.equal(row.status, 'completed', row.result.slice(0, 300))
      assert.deepEqual(valueOf(row), { isError: true, content: 'user input rejected' })
      assertNoMarker(row, wsPeer.marker)
    },
  )
  const bulkArgs = { target: 'biz-bulk', selector: ['s'], result_id: 'r-bulk' }
  plan.step(
    'mcp_tool_call',
    { target: workspace, server: shared, tool: 'bulk', arguments: bulkArgs, timeout: 10_000 },
    (row) => {
      assert.equal(row.status, 'completed', row.result.slice(0, 300))
    },
  )
  plan.step(
    'result_read',
    { target: '$RESULT_TARGET', id: '$RESULT_ID', selector: ['-2'] },
    (row) => {
      assert.equal(row.status, 'completed', row.result.slice(0, 300))
      assert.equal(inputOf(row).target, workspace)
      assert(row.result.includes(`${wsPeer.marker} last`))
      assert(!row.result.includes(`${wsPeer.marker} first`))
    },
  )
  const stallArgs = { target: 'biz-stall', selector: ['s'], result_id: 'r-stall' }
  plan.step(
    'mcp_tool_call',
    { target: 'global', server: shared, tool: 'stall', arguments: stallArgs, timeout: 800 },
    (row) => {
      assert.match(row.result, /timeout|deadline|timed out/iu)
      assertNoMarker(row, nodePeer.marker)
      assertNoMarker(row, wsPeer.marker)
    },
  )
  plan.echo('global', shared, `${hostPeer.marker} `, undefined, 'after-timeout')
  const nodeBiz = { target: 'business-node', selector: ['selector-node'], result_id: 'result-node' }
  plan.step(
    'mcp_tool_call',
    { target: nodeTarget, server: shared, tool: 'inspect', arguments: nodeBiz, timeout: 10_000 },
    (row) => assertInspect(row, nodePeer.marker, nodeBiz),
  )
  plan.step('wait', { subagents: ['$CHILD_ID'], timeout: 20_000 }, (row) => {
    assert.equal(row.status, 'completed', row.result.slice(0, 300))
  })

  plan.childStep('mcp_tool_call', {
    target: workspace,
    server: shared,
    tool: 'gated',
    arguments: { gate: 'child-start', text: 'child-start' },
    timeout: 10_000,
  })
  const deniedArgs = {
    text: 'deny-attempt',
    target: 'biz-denied',
    selector: ['s'],
    result_id: 'r-denied',
  }
  plan.childStep('mcp_tool_call', {
    target: nodeTarget,
    server: shared,
    tool: 'inspect',
    arguments: deniedArgs,
    timeout: 10_000,
  })
  plan.childStep('mcp_tool_call', {
    target: workspace,
    server: shared,
    tool: 'gated',
    arguments: { gate: 'ws-order', text: 'child-workspace' },
    timeout: 10_000,
  })
  plan.childText('X1 child complete.')

  const run = plan.verify()
  let rows: ToolRow[] = []
  try {
    const hostReq = await waitForRun(
      run,
      hostPeer.waitFor(
        (e) =>
          e.event === 'request' &&
          e.tool === 'gated' &&
          typeof e.arguments === 'object' &&
          e.arguments !== null &&
          (e.arguments as Record<string, unknown>)['gate'] === 'host-order',
        'host-order request',
      ),
      'host-order request',
    )
    await waitForRun(
      run,
      wsPeer.waitFor(
        (e) =>
          e.event === 'request' &&
          e.tool === 'gated' &&
          typeof e.arguments === 'object' &&
          e.arguments !== null &&
          (e.arguments as Record<string, unknown>)['gate'] === 'child-start',
        'child-start request',
      ),
      'child-start request',
    )
    wsPeer.release('child-start')
    await waitForRun(
      run,
      wsPeer.waitFor((e) => e.event === 'reply' && e.gate === 'child-start', 'child-start reply'),
      'child-start reply',
    )
    const wsOrderReq = await waitForRun(
      run,
      wsPeer.waitFor(
        (e) =>
          e.event === 'request' &&
          e.tool === 'gated' &&
          typeof e.arguments === 'object' &&
          e.arguments !== null &&
          (e.arguments as Record<string, unknown>)['gate'] === 'ws-order',
        'ws-order request',
      ),
      'ws-order request',
    )
    assert(hostReq.at < wsOrderReq.at, 'host request did not precede ws-order')
    wsPeer.release('ws-order')
    const wsReply = await waitForRun(
      run,
      wsPeer.waitFor((e) => e.event === 'reply' && e.gate === 'ws-order', 'ws-order reply'),
      'ws-order reply',
    )
    assert(!hostPeer.trace.some((e) => e.event === 'reply' && e.gate === 'host-order'))
    hostPeer.release('host-order')
    const hostReply = await waitForRun(
      run,
      hostPeer.waitFor((e) => e.event === 'reply' && e.gate === 'host-order', 'host-order reply'),
      'host-order reply',
    )
    assert(wsReply.at < hostReply.at, 'responses were not reversed')
    rows = await run
  } catch (error) {
    test.abort?.()
    await run.catch(() => {})
    throw error
  }
  const child = providerResults(test, true)
  assert.equal(child.length, 3, 'missing X1 child results')
  assert.equal(child[0].tool, 'mcp_tool_call')
  assert.deepEqual(child[0].args, {
    target: workspace,
    server: shared,
    tool: 'gated',
    arguments: { gate: 'child-start', text: 'child-start' },
    timeout: 10_000,
  })
  assert.equal(child[0].content.trim(), `${wsPeer.marker} gate:child-start:child-start`)
  assert.equal(child[1].tool, 'mcp_tool_call')
  assert.deepEqual(child[1].args, {
    target: nodeTarget,
    server: shared,
    tool: 'inspect',
    arguments: deniedArgs,
    timeout: 10_000,
  })
  assert.match(child[1].content, /target_denied|denied/iu)
  assert(!child[1].content.includes(nodePeer.marker))
  assert.equal(child[2].tool, 'mcp_tool_call')
  assert.deepEqual(child[2].args, {
    target: workspace,
    server: shared,
    tool: 'gated',
    arguments: { gate: 'ws-order', text: 'child-workspace' },
    timeout: 10_000,
  })
  assert.equal(child[2].content.trim(), `${wsPeer.marker} gate:ws-order:child-workspace`)
  assert(child.every((result) => !result.content.includes(hostPeer.marker)))
  assertParentCorrelation('x1-attribution', test.steps, rows, providerResults(test, false), {
    4: (result) => {
      assert(result.content.includes(`${wsPeer.marker} last`), 'bulk tail missing')
      assert(
        !result.content.includes(`${wsPeer.marker} first`),
        'bulk head appeared instead of tail',
      )
      assert(
        result.content.includes('result_read { target: "ws:proj", id: "'),
        'bulk continuation hint missing',
      )
    },
  })

  assertStarts(hostPeer, 1)
  assertStarts(nodePeer, 1)
  assertStarts(wsPeer, 1)
  for (const peer of test.endpoints)
    assert(
      peer.receipts.every((r) => r.valid && r.auth),
      `${peer.marker}: invalid wire receipt`,
    )
  const hostCalls = hostPeer.receipts.filter((r) => r.method === 'tools/call')
  assert.equal(hostCalls.length, 3, 'host calls were replayed or lost')
  const nodeCalls = nodePeer.receipts.filter((r) => r.method === 'tools/call')
  assert.equal(nodeCalls.length, 2, 'denied call reached the node or calls were replayed')
  assert(
    !nodeCalls.some(
      (r) =>
        typeof r.arguments === 'object' &&
        r.arguments !== null &&
        (r.arguments as Record<string, unknown>)['text'] === 'deny-attempt',
    ),
    'denied child reached upstream',
  )
  const refuse = nodeCalls.find((r) => r.tool === 'refuse')
  assert.deepEqual(refuse?.arguments, refuseArgs)
  const inspect = nodeCalls.find((r) => r.tool === 'inspect')
  assert.deepEqual(inspect?.arguments, nodeBiz)
  const wsCalls = wsPeer.receipts.filter((r) => r.method === 'tools/call')
  assert.equal(wsCalls.length, 3, 'workspace calls were replayed or lost')
  assert.equal(wsCalls.filter((r) => r.tool === 'bulk').length, 1)
  assert.deepEqual(wsCalls.find((r) => r.tool === 'bulk')?.arguments, bulkArgs)
  const stall = hostCalls.find((r) => r.tool === 'stall')
  assert.deepEqual(stall?.arguments, stallArgs)
  assert(
    hostPeer.receipts.some(
      (r) =>
        r.id === stall?.id && (r.event === 'aborted' || r.method === 'notifications/cancelled'),
    ),
    'X1 timeout did not cancel upstream',
  )
}

/**
 * X2: pending configuration is distinct from an active server, one target's
 * reload replaces only that target's server, old in-flight calls never answer
 * with the new service's identity, workspace close/reopen rebinds cleanly, and
 * a stopped node reconnects once without replaying the dropped request.
 */
async function x2Rebind(test: Case) {
  const childTask = 'X2 child task: reload workspace only'
  const hostPeer = await serve(test, 'host_x2', 'json', async () => {
    if (test.reconnect) await test.reconnect()
  })
  const nodePeer = await serve(test, 'node_x2', 'json')
  const oldPeer = await serve(test, 'ws_old_x2', 'json')
  const newPeer = await serve(test, 'ws_new_x2', 'json')
  test.host[shared] = hostPeer.config
  test.node = { [shared]: nodePeer.config }
  workspaceConfig(test, 'proj', { [shared]: oldPeer.config })
  const plan = script(test, { childTask })
  plan.open('proj')
  plan.step('mcp_ls', { target: 'global', server: shared }, ['| shared | inspect |'])
  plan.step('mcp_tool_describe', { target: 'global', server: shared, tool: 'inspect' }, (row) =>
    assertDescribed(row, hostPeer.marker, 'inspect'),
  )
  plan.step(
    'mcp_tool_call',
    {
      target: 'global',
      server: shared,
      tool: 'inspect',
      arguments: { text: 'global-before' },
      timeout: 10_000,
    },
    (row) => assertInspect(row, hostPeer.marker, { text: 'global-before' }),
  )
  plan.step('mcp_ls', { target: nodeTarget, server: shared }, ['| shared | inspect |'])
  plan.step('mcp_tool_describe', { target: nodeTarget, server: shared, tool: 'inspect' }, (row) =>
    assertDescribed(row, nodePeer.marker, 'inspect'),
  )
  plan.step(
    'mcp_tool_call',
    {
      target: nodeTarget,
      server: shared,
      tool: 'inspect',
      arguments: { text: 'node-before' },
      timeout: 10_000,
    },
    (row) => assertInspect(row, nodePeer.marker, { text: 'node-before' }),
  )
  plan.step('mcp_ls', { target: workspace, server: shared }, ['| shared | inspect |'])
  plan.step('mcp_tool_describe', { target: workspace, server: shared, tool: 'inspect' }, (row) =>
    assertDescribed(row, oldPeer.marker, 'inspect'),
  )
  plan.step(
    'mcp_tool_call',
    {
      target: workspace,
      server: shared,
      tool: 'inspect',
      arguments: { text: 'ws-before' },
      timeout: 10_000,
    },
    (row) => assertInspect(row, oldPeer.marker, { text: 'ws-before' }),
  )
  plan.step(
    'mcp_tool_call',
    {
      target: workspace,
      server: shared,
      tool: 'echo',
      arguments: { text: 'trigger-config' },
      timeout: 10_000,
    },
    [`${oldPeer.marker} echo: trigger-config`],
  )
  plan.step(
    'ws_stat',
    { target: workspace },
    (row) => {
      assert.equal(row.status, 'completed')
      assert(row.result.includes('[config changed] target=ws:proj'), row.result.slice(0, 300))
      assert(row.result.includes('mcp modified: shared'), row.result.slice(0, 300))
      assert(row.result.includes('mcp_reload'), row.result.slice(0, 300))
    },
    1200,
  )
  plan.step('mcp_ls', { target: workspace, server: shared }, (row) => {
    assert.equal(row.status, 'completed')
    assert(row.result.includes('| shared | inspect |'))
    assert(row.result.includes('mcp modified: shared'))
    assert(!row.result.includes(newPeer.marker))
  })
  plan.step('mcp_tool_describe', { target: workspace, server: shared, tool: 'inspect' }, (row) => {
    assertDescribed(row, oldPeer.marker, 'inspect')
    assertNoMarker(row, newPeer.marker)
  })
  plan.step(
    'mcp_tool_call',
    {
      target: workspace,
      server: shared,
      tool: 'inspect',
      arguments: { text: 'pending-old' },
      timeout: 10_000,
    },
    (row) => assertInspect(row, oldPeer.marker, { text: 'pending-old' }),
  )
  plan.step(
    'subagent',
    {
      description: 'X2 reload child',
      prompt: childTask,
      default_target: workspace,
      permissions: { allow: [workspace, nodeTarget] },
    },
    (row) => {
      assert.equal(row.status, 'completed', row.result.slice(0, 300))
      assert.match(row.result, /started subagent/iu)
    },
  )
  plan.step(
    'mcp_tool_call',
    {
      target: workspace,
      server: shared,
      tool: 'gated',
      arguments: { gate: 'ws-old-call', text: 'old-inflight' },
      timeout: 10_000,
    },
    (row) => {
      assertNoMarker(row, newPeer.marker)
      const receipt = oldPeer.receipts.find(
        (entry) =>
          entry.method === 'tools/call' &&
          entry.tool === 'gated' &&
          typeof entry.arguments === 'object' &&
          entry.arguments !== null &&
          (entry.arguments as Record<string, unknown>)['gate'] === 'ws-old-call' &&
          (entry.arguments as Record<string, unknown>)['text'] === 'old-inflight',
      )
      assert(receipt, 'ws-old-call did not reach the old workspace server')
      assertOldInflightOutcome(row.result, oldPeer.marker, oldPeer.trace, receipt.id)
    },
  )
  plan.step('wait', { subagents: ['$CHILD_ID'], timeout: 20_000 }, (row) => {
    assert.equal(row.status, 'completed', row.result.slice(0, 300))
  })
  plan.step(
    'mcp_tool_call',
    {
      target: workspace,
      server: shared,
      tool: 'inspect',
      arguments: { text: 'parent-after-reload' },
      timeout: 10_000,
    },
    (row) => assertInspect(row, newPeer.marker, { text: 'parent-after-reload' }),
  )
  plan.step(
    'mcp_tool_call',
    {
      target: nodeTarget,
      server: shared,
      tool: 'inspect',
      arguments: { text: 'node-after-reload' },
      timeout: 10_000,
    },
    (row) => assertInspect(row, nodePeer.marker, { text: 'node-after-reload' }),
  )
  plan.close('proj')
  plan.step(
    'mcp_tool_call',
    {
      target: workspace,
      server: shared,
      tool: 'inspect',
      arguments: { text: 'after-close' },
      timeout: 10_000,
    },
    (row) => {
      assert.match(
        row.result,
        /target_invalid|workspace_unknown|ws_unknown|workspace_closed|ws_closed|unknown workspace|not open on any node/iu,
      )
      assert.match(
        row.result,
        /workspace_unknown|ws_unknown|workspace_closed|ws_closed|unknown workspace|not open/iu,
      )
      assertNoMarker(row, oldPeer.marker)
      assertNoMarker(row, newPeer.marker)
    },
  )
  plan.open('proj')
  plan.step('mcp_ls', { target: workspace, server: shared }, ['| shared | inspect |'])
  plan.step('mcp_tool_describe', { target: workspace, server: shared, tool: 'inspect' }, (row) =>
    assertDescribed(row, newPeer.marker, 'inspect'),
  )
  plan.step(
    'mcp_tool_call',
    {
      target: workspace,
      server: shared,
      tool: 'inspect',
      arguments: { text: 'after-reopen' },
      timeout: 10_000,
    },
    (row) => assertInspect(row, newPeer.marker, { text: 'after-reopen' }),
  )
  plan.step(
    'mcp_tool_call',
    {
      target: nodeTarget,
      server: shared,
      tool: 'gated',
      arguments: { gate: 'node-offline', text: 'node-inflight' },
      timeout: 10_000,
    },
    (row) => {
      assert.match(row.result, /offline|unavailable|disconnect|cancel|closed|failed|stopped/iu)
      assertNoMarker(row, nodePeer.marker)
    },
  )
  plan.echo('global', shared, `${hostPeer.marker} `, undefined, 'reconnect-trigger')
  plan.step(
    'mcp_tool_call',
    {
      target: nodeTarget,
      server: shared,
      tool: 'inspect',
      arguments: { text: 'node-after-reconnect' },
      timeout: 10_000,
    },
    (row) => assertInspect(row, nodePeer.marker, { text: 'node-after-reconnect' }),
  )

  plan.childStep('mcp_tool_call', {
    target: nodeTarget,
    server: shared,
    tool: 'gated',
    arguments: { gate: 'child-barrier', text: 'child-barrier' },
    timeout: 10_000,
  })
  plan.childStep('mcp_reload', { target: workspace, server: shared, timeout: 10_000 })
  plan.childStep('mcp_ls', { target: workspace, server: shared })
  plan.childStep('mcp_tool_describe', { target: workspace, server: shared, tool: 'inspect' })
  const childInspect = {
    text: 'child-new',
    target: 'biz-child',
    selector: ['s'],
    result_id: 'r-child',
  }
  plan.childStep('mcp_tool_call', {
    target: workspace,
    server: shared,
    tool: 'inspect',
    arguments: childInspect,
    timeout: 10_000,
  })
  plan.childStep('mcp_tool_call', {
    target: nodeTarget,
    server: shared,
    tool: 'inspect',
    arguments: { text: 'child-node' },
    timeout: 10_000,
  })
  plan.childText('X2 child complete.')

  const run = plan.verify()
  let rows: ToolRow[] = []
  try {
    await waitForRun(
      run,
      oldPeer.waitFor(
        (e) =>
          e.event === 'request' &&
          e.tool === 'echo' &&
          typeof e.arguments === 'object' &&
          e.arguments !== null &&
          (e.arguments as Record<string, unknown>)['text'] === 'trigger-config',
        'trigger-config request',
      ),
      'trigger-config request',
    )
    workspaceConfig(test, 'proj', { [shared]: newPeer.config })
    const oldReq = await waitForRun(
      run,
      oldPeer.waitFor(
        (e) =>
          e.event === 'request' &&
          e.tool === 'gated' &&
          typeof e.arguments === 'object' &&
          e.arguments !== null &&
          (e.arguments as Record<string, unknown>)['gate'] === 'ws-old-call',
        'ws-old-call request',
      ),
      'ws-old-call request',
    )
    await waitForRun(
      run,
      nodePeer.waitFor(
        (e) =>
          e.event === 'request' &&
          e.tool === 'gated' &&
          typeof e.arguments === 'object' &&
          e.arguments !== null &&
          (e.arguments as Record<string, unknown>)['gate'] === 'child-barrier',
        'child-barrier request',
      ),
      'child-barrier request',
    )
    nodePeer.release('child-barrier')
    await waitForRun(
      run,
      nodePeer.waitFor(
        (e) => e.event === 'reply' && e.gate === 'child-barrier',
        'child-barrier reply',
      ),
      'child-barrier reply',
    )
    const reloaded = await waitForRun(
      run,
      newPeer.waitFor(
        (e) =>
          e.event === 'request' && (e.method === 'server/discover' || e.method === 'initialize'),
        'new workspace server start',
      ),
      'new workspace server start',
    )
    assert(reloaded.at > oldReq.at, 'new workspace service started before old call request')
    oldPeer.release('ws-old-call')
    const oldOutcome = await waitForRun(
      run,
      oldPeer.waitFor(
        (e) =>
          (e.event === 'abort' || e.event === 'reply') &&
          (e.gate === 'ws-old-call' || (e.tool === 'gated' && e.gate === 'ws-old-call')),
        'ws-old-call outcome',
      ),
      'ws-old-call outcome',
    )
    assert.equal(oldOutcome.event === 'abort' || oldOutcome.event === 'reply', true)
    await waitForRun(
      run,
      nodePeer.waitFor(
        (e) =>
          e.event === 'request' &&
          e.tool === 'gated' &&
          typeof e.arguments === 'object' &&
          e.arguments !== null &&
          (e.arguments as Record<string, unknown>)['gate'] === 'node-offline',
        'node-offline request',
      ),
      'node-offline request',
    )
    await test.stopNode!()
    await waitForRun(
      run,
      nodePeer.waitFor(
        (e) => e.event === 'abort' && e.gate === 'node-offline',
        'node-offline abort',
      ),
      'node-offline abort',
    )
    rows = await run
  } catch (error) {
    test.abort?.()
    await run.catch(() => {})
    throw error
  }
  const child = providerResults(test, true)
  assert.equal(child.length, 6, 'missing X2 child results')
  const childExpected = [
    {
      tool: 'mcp_tool_call',
      args: {
        target: nodeTarget,
        server: shared,
        tool: 'gated',
        arguments: { gate: 'child-barrier', text: 'child-barrier' },
        timeout: 10_000,
      },
    },
    { tool: 'mcp_reload', args: { target: workspace, server: shared, timeout: 10_000 } },
    { tool: 'mcp_ls', args: { target: workspace, server: shared } },
    {
      tool: 'mcp_tool_describe',
      args: { target: workspace, server: shared, tool: 'inspect' },
    },
    {
      tool: 'mcp_tool_call',
      args: {
        target: workspace,
        server: shared,
        tool: 'inspect',
        arguments: childInspect,
        timeout: 10_000,
      },
    },
    {
      tool: 'mcp_tool_call',
      args: {
        target: nodeTarget,
        server: shared,
        tool: 'inspect',
        arguments: { text: 'child-node' },
        timeout: 10_000,
      },
    },
  ] as const
  for (const [index, expected] of childExpected.entries()) {
    const result = child[index]
    assert.equal(result.tool, expected.tool, `child result ${index} tool`)
    assert.deepEqual(result.args, expected.args, `child result ${index} arguments`)
  }
  assert.equal(child[0].content.trim(), `${nodePeer.marker} gate:child-barrier:child-barrier`)
  assert(child[1].content.includes(`${shared}: running`), child[1].content.slice(0, 200))
  assert(child[2].content.includes('| shared | inspect |'))
  assert(child[3].content.includes(`${newPeer.marker} inspect`))
  assert.deepEqual(JSON.parse(child[4].content), {
    marker: newPeer.marker,
    tool: 'inspect',
    arguments: childInspect,
  })
  assert.deepEqual(JSON.parse(child[5].content), {
    marker: nodePeer.marker,
    tool: 'inspect',
    arguments: { text: 'child-node' },
  })
  assert(child.every((result) => !result.content.includes(oldPeer.marker)))
  assertParentCorrelation('x2-rebind', test.steps, rows, providerResults(test, false))

  assertStarts(hostPeer, 1)
  assertStarts(oldPeer, 1)
  assertStarts(newPeer, 2)
  assertStarts(nodePeer, 2)
  for (const peer of test.endpoints)
    assert(
      peer.receipts.every((r) => r.valid && r.auth),
      `${peer.marker}: invalid wire receipt`,
    )
  const afterCloseArrivals = (peer: typeof oldPeer) =>
    peer.receipts.filter(
      (r) =>
        r.method === 'tools/call' &&
        typeof r.arguments === 'object' &&
        r.arguments !== null &&
        (r.arguments as Record<string, unknown>)['text'] === 'after-close',
    )
  assert.equal(
    afterCloseArrivals(oldPeer).length,
    0,
    'closed workspace call reached old workspace server',
  )
  assert.equal(
    afterCloseArrivals(newPeer).length,
    0,
    'closed workspace call reached new workspace server',
  )
  const oldCalls = oldPeer.receipts.filter((r) => r.method === 'tools/call')
  assert.equal(oldCalls.length, 4, 'unexpected arrival at old workspace server')
  assert.equal(oldCalls.filter((r) => r.tool === 'gated').length, 1, 'old call was replayed')
  const oldGated = oldCalls.find((r) => r.tool === 'gated')
  assert(oldGated, 'old workspace gated call missing')
  oldInflightSettlement(oldPeer.trace, oldGated.id)
  assert.equal(oldCalls.filter((r) => r.tool === 'echo').length, 1)
  assert.equal(
    oldCalls.some(
      (r) =>
        typeof r.arguments === 'object' &&
        r.arguments !== null &&
        (r.arguments as Record<string, unknown>)['text'] === 'pending-old',
    ),
    true,
  )
  const newCalls = newPeer.receipts.filter((r) => r.method === 'tools/call')
  assert.equal(newCalls.length, 3, 'unexpected arrival at new workspace server')
  assert.equal(
    newCalls.filter((r) => r.tool === 'gated').length,
    0,
    'old request reached new server',
  )
  assert.equal(
    newCalls.some((r) => {
      const args = r.arguments
      return (
        typeof args === 'object' &&
        args !== null &&
        (args as Record<string, unknown>)['text'] === 'pending-old'
      )
    }),
    false,
    'pending config reached new server before reload',
  )
  assert(
    newCalls.some(
      (r) =>
        typeof r.arguments === 'object' &&
        r.arguments !== null &&
        (r.arguments as Record<string, unknown>)['text'] === 'after-reopen',
    ),
    'reopened workspace did not use new binding',
  )
  const nodeCalls = nodePeer.receipts.filter((r) => r.method === 'tools/call')
  const nodeGated = nodeCalls.filter((r) => r.tool === 'gated')
  const gateOf = (receipt: (typeof nodeGated)[number]) => {
    const args = receipt.arguments
    return typeof args === 'object' && args !== null
      ? (args as Record<string, unknown>)['gate']
      : undefined
  }
  assert.equal(
    nodeGated.filter((receipt) => gateOf(receipt) === 'child-barrier').length,
    1,
    'child-barrier gated call was replayed or lost',
  )
  assert.equal(
    nodeGated.filter((receipt) => gateOf(receipt) === 'node-offline').length,
    1,
    'offline gated call was replayed or lost',
  )
  assert.equal(nodeGated.length, 2, 'unexpected gated call on node')
  assert.equal(
    nodeCalls.some(
      (r) =>
        typeof r.arguments === 'object' &&
        r.arguments !== null &&
        (r.arguments as Record<string, unknown>)['text'] === 'node-after-reconnect',
    ),
    true,
  )
  const hostCalls = hostPeer.receipts.filter((r) => r.method === 'tools/call')
  assert.equal(hostCalls.filter((r) => r.tool === 'echo').length, 1)
}

export const networkCases: Record<string, (test: Case) => Promise<void>> = {
  'a3-params': a3Params,
  'r1-overlap': r1Overlap,
  'r1-results': r1Results,
  'x1-attribution': x1Attribution,
  'x2-rebind': x2Rebind,
}
