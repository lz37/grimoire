import assert from 'node:assert/strict'

import { valueOf } from '../harness/events.ts'

import {
  assertInspect,
  assertNoMarker,
  assertParentCorrelation,
  inputOf,
  providerResults,
  waitForRun,
} from './assertions.ts'
import { assertStarts, script, serve, workspaceConfig } from './kit.ts'
import { nodeTarget } from './profile.ts'

import type { ToolRow } from '../harness/events.ts'

import type { Case } from './profile.ts'

const workspace = 'ws:proj'
const shared = 'shared'

/**
 * X1: same-named servers on global/node/workspace, nested business fields with
 * the reserved names, one refusal, one large result, one timeout, a denied child
 * target with zero upstream arrivals, and deliberately reversed responses.
 */
export async function x1Attribution(test: Case) {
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
      timeout_ms: 10_000,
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
    {
      target: nodeTarget,
      server: shared,
      tool: 'refuse',
      arguments: refuseArgs,
      timeout_ms: 10_000,
    },
    (row) => {
      assert.equal(row.status, 'completed', row.result.slice(0, 300))
      assert.deepEqual(valueOf(row), { isError: true, content: 'user input rejected' })
      assertNoMarker(row, wsPeer.marker)
    },
  )
  const bulkArgs = { target: 'biz-bulk', selector: ['s'], result_id: 'r-bulk' }
  plan.step(
    'mcp_tool_call',
    { target: workspace, server: shared, tool: 'bulk', arguments: bulkArgs, timeout_ms: 10_000 },
    (row) => {
      assert.equal(row.status, 'completed', row.result.slice(0, 300))
    },
  )
  plan.step('read', { target: 'result', path: '$RESULT_PATH', selector: ['-2'] }, (row) => {
    assert.equal(row.status, 'completed', row.result.slice(0, 300))
    assert.equal(inputOf(row).target, 'result')
    assert.match(String(inputOf(row).path), /^[0-9a-f]{32}$/u)
    assert.deepEqual(inputOf(row).selector, ['-2'])
    assert(row.result.includes(`${wsPeer.marker} last`))
    assert(!row.result.includes(`${wsPeer.marker} first`))
  })
  const stallArgs = { target: 'biz-stall', selector: ['s'], result_id: 'r-stall' }
  plan.step(
    'mcp_tool_call',
    { target: 'global', server: shared, tool: 'stall', arguments: stallArgs, timeout_ms: 800 },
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
    { target: nodeTarget, server: shared, tool: 'inspect', arguments: nodeBiz, timeout_ms: 10_000 },
    (row) => assertInspect(row, nodePeer.marker, nodeBiz),
  )
  plan.step('wait', { subagents: ['$CHILD_ID'], timeout_ms: 20_000 }, (row) => {
    assert.equal(row.status, 'completed', row.result.slice(0, 300))
  })

  plan.childStep('mcp_tool_call', {
    target: workspace,
    server: shared,
    tool: 'gated',
    arguments: { gate: 'child-start', text: 'child-start' },
    timeout_ms: 10_000,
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
    timeout_ms: 10_000,
  })
  plan.childStep('mcp_tool_call', {
    target: workspace,
    server: shared,
    tool: 'gated',
    arguments: { gate: 'ws-order', text: 'child-workspace' },
    timeout_ms: 10_000,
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
    timeout_ms: 10_000,
  })
  assert.equal(child[0].content.trim(), `${wsPeer.marker} gate:child-start:child-start`)
  assert.equal(child[1].tool, 'mcp_tool_call')
  assert.deepEqual(child[1].args, {
    target: nodeTarget,
    server: shared,
    tool: 'inspect',
    arguments: deniedArgs,
    timeout_ms: 10_000,
  })
  assert.match(child[1].content, /target_denied|denied/iu)
  assert(!child[1].content.includes(nodePeer.marker))
  assert.equal(child[2].tool, 'mcp_tool_call')
  assert.deepEqual(child[2].args, {
    target: workspace,
    server: shared,
    tool: 'gated',
    arguments: { gate: 'ws-order', text: 'child-workspace' },
    timeout_ms: 10_000,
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
      assert.match(
        result.content,
        /read with read \{ target: "result", path: "[0-9a-f]{32}", selector: \["-200"\] \}/u,
        'bulk result read hint missing',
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
