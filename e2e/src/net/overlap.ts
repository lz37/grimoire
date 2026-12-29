import assert from 'node:assert/strict'

import {
  assertNoMarker,
  assertParentCorrelation,
  providerResults,
  waitForRun,
} from './assertions.ts'
import { assertStarts, script, serve, workspaceConfig } from './kit.ts'
import { nodeTarget } from './profile.ts'

import type { Case } from './profile.ts'

const workspace = 'ws:proj'
const shared = 'shared'

/**
 * R1 concurrency: parent and child overlap on two targets, the later request is
 * released first, and a stalled timeout on a third target is cancelled while the
 * child's other call succeeds. The wire trace supplies the ordering; no result
 * text is used as a proxy for timing.
 */
export async function r1Overlap(test: Case) {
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
      timeout_ms: 10_000,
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
      timeout_ms: 2500,
    },
    (row) => {
      assert.match(row.result, /timeout|deadline|timed out/iu)
      assertNoMarker(row, hostPeer.marker)
      assertNoMarker(row, nodePeer.marker)
      assertNoMarker(row, wsPeer.marker)
    },
  )
  plan.echo(workspace, shared, `${wsPeer.marker} `)
  plan.step('wait', { subagents: ['$CHILD_ID'], timeout_ms: 20_000 }, (row) => {
    assert.equal(row.status, 'completed', row.result.slice(0, 300))
    assert.match(row.result, /subagent|completed|finished/iu)
  })
  plan.childStep('mcp_tool_call', {
    target: workspace,
    server: shared,
    tool: 'gated',
    arguments: { gate: 'child-start', text: 'child-start' },
    timeout_ms: 10_000,
  })
  plan.childStep('mcp_tool_call', {
    target: nodeTarget,
    server: shared,
    tool: 'gated',
    arguments: { gate: 'node-B', text: 'child-node' },
    timeout_ms: 10_000,
  })
  plan.childStep('mcp_tool_call', {
    target: nodeTarget,
    server: shared,
    tool: 'gated',
    arguments: { gate: 'node-C', text: 'child-echo' },
    timeout_ms: 10_000,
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
          timeout_ms: 10_000,
        },
        content: `${wsPeer.marker} gate:child-start:child-start`,
      },
      {
        args: {
          target: nodeTarget,
          server: shared,
          tool: 'gated',
          arguments: { gate: 'node-B', text: 'child-node' },
          timeout_ms: 10_000,
        },
        content: `${nodePeer.marker} gate:node-B:child-node`,
      },
      {
        args: {
          target: nodeTarget,
          server: shared,
          tool: 'gated',
          arguments: { gate: 'node-C', text: 'child-echo' },
          timeout_ms: 10_000,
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
