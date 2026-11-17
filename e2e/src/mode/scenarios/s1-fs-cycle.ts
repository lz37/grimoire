import fs from 'node:fs'
import path from 'node:path'

import { valueOf } from '../../harness/events.ts'
import { NODES, ROOT_A } from '../config.ts'

import type { Check, Scenario } from '../scenario.ts'

export const s1FsCycle: Scenario = {
  id: 's1-fs-cycle',
  task: 'file cycle',
  nodes: ['a'],
  steps: [
    { tool: 'node', args: {} },
    { tool: 'workspace', args: { action: 'open', node: NODES.a.alias, path: ROOT_A } },
    { tool: 'anchor', args: { node: NODES.a.alias, workspace: 'root' } },
    { tool: 'read', args: { path: 'hello.txt' } },
    { tool: 'write', args: { path: 'cycle.rs', content: 'alpha\n' } },
    { tool: 'edit', args: { path: 'cycle.rs', old_string: 'alpha', new_string: 'beta' } },
    { tool: 'read', args: { path: 'cycle.rs' } },
    { tool: 'delete', args: { path: 'cycle.rs' } },
    { tool: 'read', args: { path: 'cycle.rs' } },
    { text: 'fs cycle complete' },
  ],
  check({ rows }) {
    const [list, open, anchor, read1, write, edit, read2, del, read3] = rows
    const checks: Check[] = []
    checks.push([
      list.tool === 'node' && list.result.includes(`${NODES.a.alias} (online)`),
      `node list sees ${NODES.a.alias} online: ${list.result.slice(0, 200)}`,
    ])
    checks.push([
      open.result.includes(`node=${NODES.a.alias} workspace=root`) && open.result.includes(ROOT_A),
      `workspace open returns the alias and its real path: ${open.result.slice(0, 200)}`,
    ])
    const pinned = valueOf(anchor)
    checks.push([
      pinned?.node === NODES.a.alias && pinned?.workspace === 'root',
      `anchor pinned node/workspace: ${anchor.result}`,
    ])
    checks.push([read1.result.includes('hello from node a'), `read hello.txt: ${read1.result}`])
    checks.push([
      write.result.startsWith('wrote ') && write.result.includes('/cycle.rs'),
      `write text: ${write.result}`,
    ])
    checks.push([edit.result.includes('(1 replacements)'), `edit text: ${edit.result}`])
    const diagnosticMessages = ['未知标识符 café', 'warning 警告', 'information 信息', 'hint 提示']
    for (const [name, outcome] of [
      ['write', write],
      ['edit', edit],
    ] as const) {
      checks.push([
        diagnosticMessages.every((message) => outcome.result.includes(message)),
        `${name} carries all four same-version diagnostic severities: ${outcome.result}`,
      ])
    }
    checks.push([
      diagnosticMessages.every((message) => !del.result.includes(message)),
      `delete never emits file diagnostics: ${del.result}`,
    ])
    checks.push([read2.result.includes('1:beta'), `read after edit: ${read2.result}`])
    checks.push([del.result.startsWith('deleted 1 entries'), `delete text: ${del.result}`])
    checks.push([
      read3.status !== 'completed' && read3.result.includes('not_found'),
      `read after delete fails: ${read3.status} ${read3.result.slice(0, 200)}`,
    ])
    checks.push([
      !fs.existsSync(path.join(ROOT_A, 'cycle.rs')),
      'node-side: cycle.rs is gone from disk',
    ])
    return checks
  },
}
