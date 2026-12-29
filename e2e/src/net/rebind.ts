import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

import { valueOf } from '../harness/events.ts'
import { parseJsonObject } from '../harness/scripted.ts'
import { waitLog } from '../harness/wait.ts'

import {
  assertDescribed,
  assertInspect,
  assertNoMarker,
  assertOldInflightOutcome,
  assertParentCorrelation,
  oldInflightSettlement,
  providerResults,
  waitForRun,
} from './assertions.ts'
import { shellQuote } from './child-proof.ts'
import { assertStarts, script, serve, workspaceConfig } from './kit.ts'
import { nodeTarget } from './profile.ts'

import type { ToolRow } from '../harness/events.ts'

import type { Case } from './profile.ts'

const workspace = 'ws:proj'
const shared = 'shared'

/**
 * X2: pending configuration is distinct from an active server, one target's
 * reload replaces only that target's server, old in-flight calls never answer
 * with the new service's identity, workspace close/reopen rebinds cleanly, and
 * a stopped node reconnects once without replaying the dropped request.
 */
export async function x2Rebind(test: Case) {
  const childTask = 'X2 child task: reload workspace only'
  const pendingFile = path.join(test.dir, 'reload-pending')
  const releaseFile = path.join(test.dir, 'reload-wait-release')
  const guardJob = {
    target: nodeTarget,
    shell: 'sh',
    workdir: test.dir,
    command: `until [ -f ${shellQuote(releaseFile)} ]; do sleep 0.05; done`,
    run_in_background: true,
    timeout_ms: 40_000,
  }
  const reloadArgs = {
    target: workspace,
    component: 'mcp',
    server: shared,
    reason: 'Apply the new workspace endpoint',
    timeout_ms: 10_000,
  }
  const rebind = { target: workspace, server: shared, node: nodeTarget, releaseFile }
  test.transforms = true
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
      timeout_ms: 10_000,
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
      timeout_ms: 10_000,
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
      timeout_ms: 10_000,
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
      timeout_ms: 10_000,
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
      assert(
        row.result.includes(
          'To apply: reload {"target":"ws:proj","component":"mcp","server":"shared","timeout_ms":60000}',
        ),
        row.result.slice(0, 300),
      )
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
      timeout_ms: 10_000,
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
      timeout_ms: 10_000,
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
  let approvedRequest: string | undefined
  plan.transform('reload_reply', 'approveRebind', rebind, (row) => {
    assert.equal(row.status, 'completed', row.result.slice(0, 300))
    const answer = valueOf(row)
    assert(answer?.status === 'approved' && typeof answer.request === 'string')
    assert.deepEqual(row.input, { request: answer.request, decision: 'approve' })
    approvedRequest = answer.request
  })
  plan.step('wait', { subagents: ['$CHILD_ID'], timeout_ms: 20_000 }, (row) => {
    assert.equal(row.status, 'completed', row.result.slice(0, 300))
  })
  plan.step(
    'mcp_tool_call',
    {
      target: workspace,
      server: shared,
      tool: 'inspect',
      arguments: { text: 'parent-after-reload' },
      timeout_ms: 10_000,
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
      timeout_ms: 10_000,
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
      timeout_ms: 10_000,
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
      timeout_ms: 10_000,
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
      timeout_ms: 10_000,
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
      timeout_ms: 10_000,
    },
    (row) => assertInspect(row, nodePeer.marker, { text: 'node-after-reconnect' }),
  )

  plan.childStep('mcp_tool_call', {
    target: nodeTarget,
    server: shared,
    tool: 'gated',
    arguments: { gate: 'child-barrier', text: 'child-barrier' },
    timeout_ms: 10_000,
  })
  plan.childStep('shell', guardJob)
  plan.childStep('reload', reloadArgs)
  plan.childTransform('wait', 'waitRebind', { ...rebind, pendingFile })
  // A different notice may interrupt the first wait. Only the matching reload
  // completion lets the child move on to the catalog, never an approval receipt.
  plan.childTransform('wait', 'waitRebind', rebind)
  plan.childTransform('mcp_ls', 'listRebound', rebind)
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
    timeout_ms: 10_000,
  })
  plan.childStep('mcp_tool_call', {
    target: nodeTarget,
    server: shared,
    tool: 'inspect',
    arguments: { text: 'child-node' },
    timeout_ms: 10_000,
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
    await waitForRun(run, waitLog(pendingFile, 'pending ', 'child reload'), 'child reload pending')
    assert.equal(newPeer.receipts.length, 0, 'new server contacted before approval')
    assert.equal(oldPeer.release('ws-old-call'), 1, 'old MCP call was not still in flight')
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
    assert.equal(oldOutcome.event, 'reply', 'the old call must drain on its original server')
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
    assert(reloaded.at >= oldOutcome.at, 'new server started before the old call drained')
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
    fs.writeFileSync(releaseFile, '')
    test.abort?.()
    await run.catch(() => {})
    throw error
  }
  const child = providerResults(test, true)
  assert.equal(child.length, 9, 'missing X2 child results')
  const jobId = /^started (\S+) \(/mu.exec(child[1].content)?.[1]
  assert(jobId, 'missing guard job receipt')
  const pending = parseJsonObject(child[2].content)
  assert.equal(pending.status, 'pending')
  assert.equal(pending.request, approvedRequest, 'approval was not for the child reload')
  const wait = {
    tool: 'wait',
    args: { jobs: [{ target: nodeTarget, id: jobId }], timeout_ms: 12_000 },
  }
  const childExpected = [
    {
      tool: 'mcp_tool_call',
      args: {
        target: nodeTarget,
        server: shared,
        tool: 'gated',
        arguments: { gate: 'child-barrier', text: 'child-barrier' },
        timeout_ms: 10_000,
      },
    },
    { tool: 'shell', args: guardJob },
    { tool: 'reload', args: reloadArgs },
    wait,
    wait,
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
        timeout_ms: 10_000,
      },
    },
    {
      tool: 'mcp_tool_call',
      args: {
        target: nodeTarget,
        server: shared,
        tool: 'inspect',
        arguments: { text: 'child-node' },
        timeout_ms: 10_000,
      },
    },
  ] as const
  for (const [index, expected] of childExpected.entries()) {
    const result = child[index]
    assert.equal(result.tool, expected.tool, `child result ${index} tool`)
    assert.deepEqual(result.args, expected.args, `child result ${index} arguments`)
  }
  assert.equal(child[0].content.trim(), `${nodePeer.marker} gate:child-barrier:child-barrier`)
  assert(child[5].content.includes('| shared | inspect |'))
  assert(child[6].content.includes(`${newPeer.marker} inspect`))
  assert.deepEqual(JSON.parse(child[7].content), {
    marker: newPeer.marker,
    tool: 'inspect',
    arguments: childInspect,
  })
  assert.deepEqual(JSON.parse(child[8].content), {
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
