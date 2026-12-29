import assert from 'node:assert/strict'

import { assertDescribed, assertInspect, assertRejected } from './assertions.ts'
import { assertStarts, script, serve, workspaceConfig } from './kit.ts'
import { nodeTarget } from './profile.ts'

import type { Case } from './profile.ts'

const workspace = 'ws:proj'
const dynamicTools = ['a-b', 'a_b', 'foo.bar', '1st', '工具', 'shell'] as const

/**
 * A3: parameter fidelity through the real dsh contract, the host/node MCP
 * runtime and the wire transports. One server name exists on all three target
 * kinds; every business field is inspected on the upstream endpoint, not in a
 * rendered summary.
 */
export async function a3Params(test: Case) {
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
      { target, server: 'param', tool: 'inspect', arguments: richArgs, timeout_ms: 10_000 },
      (row) => assertInspect(row, peer.marker, richArgs),
    )
    plan.step(
      'mcp_tool_call',
      { target, server: 'param', tool: 'inspect', timeout_ms: 10_000 },
      (row) => assertInspect(row, peer.marker, {}),
    )
    plan.step(
      'mcp_tool_call',
      { target, server: 'param', tool: 'inspect', arguments: {}, timeout_ms: 10_000 },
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
          timeout_ms: 10_000,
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
      timeout_ms: 10_000,
    },
    (row) => assertRejected(row, 'selector'),
  )
  plan.step(
    'mcp_tool_call',
    { target: nodeTarget, server: 'param', tool: 'inspect', arguments: [], timeout_ms: 10_000 },
    (row) => assertRejected(row, 'arguments'),
  )
  plan.step(
    'mcp_tool_call',
    { target: workspace, server: 'param', tool: 'inspect', arguments: null, timeout_ms: 10_000 },
    (row) => assertRejected(row, 'arguments'),
  )
  plan.step(
    'mcp_tool_call',
    { target: 'global', server: 'param', tool: 'inspect', arguments: {}, timeout_ms: 0 },
    (row) => assertRejected(row, 'timeout_ms'),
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
