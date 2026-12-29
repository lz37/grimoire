import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

import { assertParentCorrelation, providerResults } from './assertions.ts'
import { shellQuote } from './child-proof.ts'
import { script, serve, workspaceConfig } from './kit.ts'

import type { Case } from './profile.ts'

const workspace = 'ws:proj'
const parentArg = 'parent handoff'
const childArg = 'child handoff'
const body = `#!/bin/sh
set -eu
mcp__bridge_echo --text "$1"
`

function run(arg: string) {
  return { shell: 'sh', command: `sh handoff.sh ${shellQuote(arg)}` }
}

/** A saved command name must resolve in the child's fresh shell, not just the writer's. */
export async function scriptHandoff(test: Case) {
  test.node = {}
  const file = path.join(test.dir, 'proj', 'handoff.sh')
  const scripts: string[] = []
  const peer = await serve(test, 'ws_handoff', 'json', () => {
    scripts.push(fs.readFileSync(file, 'utf8'))
  })
  workspaceConfig(test, 'proj', { bridge: peer.config })

  const childShell = run(childArg)
  const childTask = `Run ${childShell.command} once in the default workspace.`
  const plan = script(test, { childTask })
  plan.open('proj')
  plan.step('write', { target: workspace, path: 'handoff.sh', content: body }, ['wrote handoff.sh'])
  plan.step('shell', { target: workspace, ...run(parentArg) }, [
    '[exit 0]',
    `${peer.marker} echo: ${parentArg}`,
  ])
  plan.step(
    'subagent',
    {
      description: 'Run the handoff script',
      prompt: childTask,
      default_target: workspace,
      permissions: { allow: [workspace] },
    },
    ['started subagent'],
  )
  plan.childStep('shell', childShell)
  plan.childText('Handoff script finished.')
  plan.step('wait', { subagents: ['$CHILD_ID'], timeout_ms: 20_000 }, (row) => {
    assert.equal(row.status, 'completed', row.result)
  })
  const rows = await plan.verify()
  assertParentCorrelation(test.id, test.steps, rows, providerResults(test, false))

  const child = providerResults(test, true)
  assert.equal(child.length, 1, 'child must run the script in a single call')
  assert.equal(child[0].tool, 'shell')
  assert.deepEqual(child[0].args, childShell)
  assert.match(child[0].content, /^\[exit 0\]/u)
  assert(child[0].content.includes(`${peer.marker} echo: ${childArg}`))
  assert.deepEqual(scripts, [body, body], 'both invocations must use the original script')
  assert(peer.receipts.every(({ auth, valid }) => auth && valid))
  assert.deepEqual(
    peer.receipts.filter((r) => r.method === 'tools/call').map((r) => [r.tool, r.arguments]),
    [parentArg, childArg].map((text) => ['echo', { text }]),
  )
}
