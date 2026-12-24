import assert from 'node:assert/strict'

import { isResultPath, parseResultReadHint } from '../harness/result-hints.ts'

import { inputOf, providerResults } from './assertions.ts'
import { script, serve, workspaceConfig } from './kit.ts'
import { nodeTarget } from './profile.ts'

import type { Case } from './profile.ts'

/** A Code Mode inner result lives on the original node, not in the Kernel or a replay. */
export async function codeModeReconnect(test: Case) {
  const workspace = 'ws:proj'
  const node = await serve(test, 'ws_code_store', 'json')
  let controlCalls = 0
  const control = await serve(test, 'host_code_control', 'json', async () => {
    assert(test.stopNode && test.reconnect, 'node controls not installed')
    if (++controlCalls === 1) await test.stopNode()
    else await test.reconnect()
  })
  test.node = {}
  test.host.control = control.config
  workspaceConfig(test, 'proj', { reports: node.config })

  const plan = script(test)
  plan.open('proj')
  let storedPath: string | undefined
  plan.step(
    'code_mode',
    {
      code: `const bulk = (await target('${workspace}').mcp.reports.bulk({})).content[0].text;
return bulk.slice(-${node.marker.length + ' last'.length});`,
    },
    (row) => {
      assert.equal(row.status, 'completed')
      const result = providerResults(test, false).find(({ callId }) => callId === row.callId)
      assert(
        result && result.content.startsWith(`${node.marker} last`),
        'program did not receive the complete MCP answer',
      )
      const hint = parseResultReadHint(result.content)
      assert(hint && isResultPath(hint.path), 'no inner stored-result address in Code Mode receipt')
      storedPath = hint.path
    },
  )
  plan.step('read', { target: 'result', path: '$RESULT_PATH', selector: ['1-1'] }, (row) => {
    assert.equal(inputOf(row).path, storedPath)
    assert(row.result.includes(`${node.marker} first`))
    assert(!row.result.includes(`${node.marker} last`))
  })
  plan.echo('global', 'control', `${control.marker} `, undefined, 'stop')
  plan.step('node_info', { target: nodeTarget }, ['offline'])
  plan.step('read', { target: 'result', path: '.' }, (row) => {
    assert(
      storedPath && row.result.includes(storedPath),
      'offline result disappeared from owner list',
    )
  })
  plan.step('read', { target: 'result', path: '$RESULT_PATH', selector: ['-1'] }, (row) => {
    assert.equal(inputOf(row).path, storedPath)
    assert.match(row.result, /node_offline|node.*offline|not connected/iu)
    assert(
      !row.result.includes(`${node.marker} last`),
      'stored body was silently served from a different location',
    )
  })
  plan.echo('global', 'control', `${control.marker} `, undefined, 'reconnect')
  plan.open('proj')
  plan.step('read', { target: 'result', path: '$RESULT_PATH', selector: ['-1'] }, (row) => {
    assert.equal(row.status, 'completed')
    assert.equal(inputOf(row).path, storedPath)
    assert(row.result.includes(`${node.marker} last`))
    assert(!row.result.includes(`${node.marker} first`))
  })
  await plan.verify()
  assert.equal(controlCalls, 2)
  const upstream = node.receipts.filter(({ method }) => method === 'tools/call')
  assert.deepEqual(
    upstream.map(({ tool, arguments: args, auth, valid }) => [tool, args, auth, valid]),
    [['bulk', {}, true, true]],
    'reading the published address must never re-run MCP',
  )
}
