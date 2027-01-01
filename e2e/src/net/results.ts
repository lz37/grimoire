import assert from 'node:assert/strict'
import path from 'node:path'

import { inputOf, providerResults } from './assertions.ts'
import { assertStarts, script, serve, workspaceConfig } from './kit.ts'
import { nodeTarget } from './profile.ts'

import type { Case } from './profile.ts'

const workspace = 'ws:proj'
const shared = 'shared'
const resultId = /^[0-9a-f]{32}$/u

/**
 * R1 results: a large isError answer from each provider is addressed only by
 * the system's logical result path, read through `read` without replaying the
 * upstream call, continued from the page receipt, listed by the owning Agent,
 * and unavailable to a sibling Agent.
 */
export async function r1Results(test: Case) {
  const childTask = 'R1 results child task: forbidden result access'
  const hostPeer = await serve(test, 'host_res', 'json')
  const nodePeer = await serve(test, 'node_res', 'stream')
  const wsPeer = await serve(test, 'ws_res', 'legacy')
  test.host[shared] = hostPeer.config
  test.node = { [shared]: nodePeer.config }
  workspaceConfig(test, 'proj', { [shared]: wsPeer.config })
  const idFile = path.join(test.dir, 'parent-result-id')
  test.transforms = true
  const plan = script(test, { childTask })
  plan.open('proj')
  const ids = new Map<string, string>()
  const targets = [
    { target: 'global', peer: hostPeer },
    { target: nodeTarget, peer: nodePeer },
    { target: workspace, peer: wsPeer },
  ] as const
  for (const { target, peer } of targets) {
    plan.step(
      'mcp_tool_call',
      { target, server: shared, tool: 'bulk_error', arguments: {}, timeout_ms: 10_000 },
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
        const hint =
          /read with read \{ target: \\?"result\\?", path: \\?"([0-9a-f]{32})\\?", selector: (\[[^\]]*\]) \}/u.exec(
            shown,
          )
        assert(hint, 'result read hint missing or malformed')
        const [, pathValue, selectorText] = hint
        assert(resultId.test(pathValue), `invalid result path ${pathValue}`)
        const parsed: unknown = JSON.parse(selectorText.replaceAll('\\"', '"'))
        assert(Array.isArray(parsed))
        const selector = parsed.map((entry: unknown) => {
          assert(typeof entry === 'string', 'stored result hint selector must be strings')
          return entry
        })
        assert.deepEqual(selector, ['-200'], 'stored result hint selector')
        ids.set(target, pathValue)
      },
    )
    plan.step(
      'read',
      { target: 'result', path: '$RESULT_PATH', selector: '$NEXT_SELECTOR' },
      (row) => {
        assert.equal(row.status, 'completed', row.result.slice(0, 350))
        assert.equal(inputOf(row).target, 'result')
        assert.equal(inputOf(row).path, ids.get(target))
        assert.deepEqual(inputOf(row).selector, ['-200'])
        assert(row.result.includes(`${peer.marker} error-last`))
        assert(!row.result.includes(`${peer.marker} error-first`))
      },
    )
    plan.step('read', { target: 'result', path: '$RESULT_PATH', selector: ['1-1'] }, (row) => {
      assert.equal(row.status, 'completed', row.result.slice(0, 350))
      const pathValue = ids.get(target)
      assert(pathValue)
      assert.equal(inputOf(row).path, pathValue)
      assert(row.result.includes(`${peer.marker} error-first`))
      assert(!row.result.includes(`${peer.marker} error-last`))
      assert(
        row.result.includes(
          `next: read { target: "result", path: ${JSON.stringify(pathValue)}, selector: ["2-2"] }`,
        ),
        'result page continuation did not keep target and path',
      )
    })
    plan.step(
      'read',
      { target: 'result', path: '$RESULT_PATH', selector: '$NEXT_SELECTOR' },
      (row) => {
        assert.equal(row.status, 'completed', row.result.slice(0, 350))
        assert.equal(inputOf(row).target, 'result')
        assert.equal(inputOf(row).path, ids.get(target))
        assert.deepEqual(inputOf(row).selector, ['2-2'])
        assert(row.result.includes('2:bounded error payload'))
        assert(!row.result.includes(`${peer.marker} error-first`))
      },
    )
    if (target === 'global') {
      plan.transform('read', 'publishResult', { file: idFile, selector: ['-1'] }, (row) => {
        assert.equal(row.status, 'completed', row.result.slice(0, 350))
        assert.equal(inputOf(row).path, ids.get('global'))
        assert(row.result.includes(`${hostPeer.marker} error-last`))
        assert(!row.result.includes(`${hostPeer.marker} error-first`))
      })
    }
  }
  plan.step(
    'subagent',
    {
      description: 'R1 results child',
      prompt: childTask,
      default_target: workspace,
      permissions: { allow: [workspace] },
    },
    (row) => {
      assert.equal(row.status, 'completed', row.result.slice(0, 300))
      assert.match(row.result, /started subagent/iu)
    },
  )
  plan.childTransform('read', 'readSharedResult', { file: idFile, selector: ['-1'] })
  plan.childStep('read', { target: 'result', path: '.' })
  plan.childText('R1 results child complete.')
  plan.step('wait', { subagents: ['$CHILD_ID'], timeout_ms: 20_000 }, (row) => {
    assert.equal(row.status, 'completed', row.result.slice(0, 300))
  })
  plan.step('read', { target: 'result', path: '.' }, (row) => {
    assert.equal(row.status, 'completed', row.result.slice(0, 350))
    for (const pathValue of ids.values()) assert(row.result.includes(pathValue))
  })
  plan.step('read', { target: 'result', path: 'nested/path' }, (row) => {
    assert.match(row.result, /invalid|bad_frame|path/iu)
    for (const peer of [hostPeer, nodePeer, wsPeer]) assert(!row.result.includes(peer.marker))
  })
  plan.step('read', { target: 'result', path: '0'.repeat(32) }, (row) => {
    assert.match(row.result, /result_unavailable|gone|unavailable|not.found|unknown/iu)
    for (const peer of [hostPeer, nodePeer, wsPeer]) assert(!row.result.includes(peer.marker))
  })
  plan.step(
    'shell',
    { target: 'result', workdir: '.', command: 'printf forbidden', timeout_ms: 1000 },
    (row) => {
      assert.match(row.result, /target_invalid|kind_not_allowed|invalid|not allowed/iu)
      for (const peer of [hostPeer, nodePeer, wsPeer]) assert(!row.result.includes(peer.marker))
    },
  )
  plan.step('set_default_target', { target: 'result' }, (row) => {
    assert.match(row.result, /target_invalid|kind_not_allowed|invalid|not allowed/iu)
    for (const peer of [hostPeer, nodePeer, wsPeer]) assert(!row.result.includes(peer.marker))
  })
  plan.step(
    'mcp_tool_call',
    { target: 'result', server: shared, tool: 'inspect', arguments: {}, timeout_ms: 1000 },
    (row) => {
      assert.match(row.result, /target_invalid|kind_not_allowed|invalid|not allowed/iu)
      for (const peer of [hostPeer, nodePeer, wsPeer]) assert(!row.result.includes(peer.marker))
    },
  )
  const rows = await plan.verify()
  const bulkRows = rows.filter(
    (row) =>
      row.tool === 'mcp_tool_call' &&
      inputOf(row).server === shared &&
      inputOf(row).tool === 'bulk_error',
  )
  assert.equal(bulkRows.length, 3)
  assert.equal(new Set(ids.values()).size, 3, 'logical result paths were not unique')
  const child = providerResults(test, true)
  assert.equal(child.length, 2, 'missing child results')
  assert.equal(child[0].tool, 'read')
  assert.equal(child[0].args.target, 'result')
  assert(resultId.test(String(child[0].args.path)))
  assert.match(child[0].content, /result_unavailable|gone|unavailable|not.found|unknown/iu)
  assert(!child[0].content.includes(hostPeer.marker))
  assert.equal(child[1].tool, 'read')
  assert.deepEqual(child[1].args, { target: 'result', path: '.' })
  assert.match(child[1].content, /no results|no stored results|0 results/iu)
  assert(!child[1].content.includes(hostPeer.marker))
  for (const pathValue of ids.values()) assert(!child[1].content.includes(pathValue))
  for (const [index, { target, peer }] of targets.entries()) {
    const row = bulkRows[index]
    assert(resultId.test(ids.get(target) ?? ''), `${target}: missing logical result path`)
    assert.equal(inputOf(row).target, target)
    assertStarts(peer, 1)
    assert(peer.receipts.every((r) => r.valid && r.auth))
    const calls = peer.receipts.filter((r) => r.method === 'tools/call')
    assert.equal(calls.length, 1, `${peer.marker}: result read replayed upstream`)
    assert.equal(calls[0].tool, 'bulk_error')
  }
}
