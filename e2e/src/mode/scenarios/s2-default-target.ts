import { homeOf } from '../../harness/profile.ts'
import { NODES, ROOT_A, ROOT_B } from '../config.ts'

import type { Check, Scenario } from '../scenario.ts'

export const s2DefaultTarget: Scenario = {
  id: 's2-default-target',
  task: 'default target semantics',
  nodes: ['a', 'b'],
  steps: [
    { tool: 'ws_open', args: { target: `node:${NODES.a.alias}`, path: ROOT_A } },
    { tool: 'get_default_target', args: {} },
    { tool: 'set_default_target', args: { target: 'ws:root' } },
    { tool: 'get_default_target', args: {} },
    { tool: 'read', args: { path: 'hello.txt' } },
    { tool: 'shell', args: { command: 'pwd; cat hello.txt' } },
    { tool: 'set_default_target', args: { target: `node:${NODES.a.alias}` } },
    { tool: 'get_default_target', args: {} },
    { tool: 'read', args: { path: 'hello.txt' } },
    {
      tool: 'shell',
      // The nodes share file paths, but each worker supplies its own HOME.
      args: {
        target: `node:${NODES.b.alias}`,
        workdir: ROOT_B,
        command: `printf '%s\\n' "$HOME"; cat hello.txt`,
        timeout_ms: 5000,
      },
    },
    { tool: 'get_default_target', args: {} },
    { tool: 'set_default_target', args: { target: `node:${NODES.b.alias}` } },
    { tool: 'get_default_target', args: {} },
    { tool: 'shell', args: { command: 'pwd' } },
    { tool: 'set_default_target', args: {} },
    { tool: 'get_default_target', args: {} },
    { tool: 'read', args: { target: 'ws:root', path: 'hello.txt' } },
    { tool: 'read', args: { path: 'hello.txt' } },
    { text: 'default target semantics complete' },
  ],
  check({ rows }) {
    const [
      ,
      initial,
      set,
      setRead,
      rel,
      wsCommand,
      replace,
      replaceRead,
      relAfterReplace,
      absolute,
      stillNode,
      savedSet,
      savedRead,
      nodeCommand,
      clear,
      clearedRead,
      wsOnly,
      missing,
    ] = rows
    const checks: Check[] = []
    checks.push([
      initial.status === 'completed' && initial.result.includes('default target not set'),
      `an Agent starts without a default: ${initial.result}`,
    ])
    checks.push([
      set.result.includes('default target: ws:root') &&
        setRead.result.includes('default target: ws:root'),
      `default target set and read back: ${setRead.result}`,
    ])
    checks.push([rel.result.includes('hello from node a'), `relative read under the default`])
    for (const [row, expected] of [
      [wsCommand, `${ROOT_A}\nhello from node a`],
      [nodeCommand, homeOf(NODES.b)],
    ] as const) {
      checks.push([
        row.status === 'completed' &&
          row.tool === 'shell' &&
          typeof row.input === 'object' &&
          row.input !== null &&
          Object.keys(row.input).join() === 'command' &&
          row.result.trim() === `[exit 0]\n${expected}`,
        `command alone uses the saved target and its own default directory: ${row.result.slice(0, 250)}`,
      ])
    }
    checks.push([
      replace.result.includes(`default target: node:${NODES.a.alias}`) &&
        !replace.result.includes('ws:root'),
      `setting a node target replaces the workspace (whole replace, not merge): ${replace.result}`,
    ])
    checks.push([
      replaceRead.result.includes(`default target: node:${NODES.a.alias}`),
      `the getter reports the replaced node target: ${replaceRead.result}`,
    ])
    checks.push([
      relAfterReplace.result.includes('path_invalid') &&
        /not_absolute/u.test(relAfterReplace.result),
      `relative read without a workspace is refused: ${relAfterReplace.result.slice(0, 200)}`,
    ])
    checks.push([
      absolute.status === 'completed' &&
        absolute.result.startsWith('[exit 0]') &&
        absolute.result.includes(`${homeOf(NODES.b)}\nhello from node b`),
      `explicit node B read under default node A is executed by node B: ${absolute.result.slice(0, 300)}`,
    ])
    checks.push([
      stillNode.result.includes(`default target: node:${NODES.a.alias}`) &&
        !stillNode.result.includes(`default target: node:${NODES.b.alias}`) &&
        !stillNode.result.includes('ws:root'),
      `an explicit call does not change the saved default: ${stillNode.result}`,
    ])
    checks.push([
      savedSet.result.includes(`default target: node:${NODES.b.alias}`) &&
        savedRead.result.includes(`default target: node:${NODES.b.alias}`),
      `a saved node target stays readable: ${savedRead.result}`,
    ])
    checks.push([clear.result.includes('default target cleared'), `cleared: ${clear.result}`])
    checks.push([
      clearedRead.result.includes('default target not set'),
      `the cleared default reads back as unset: ${clearedRead.result}`,
    ])
    checks.push([
      wsOnly.result.includes('hello from node a'),
      `explicit workspace-only call resolves the node: ${wsOnly.result}`,
    ])
    checks.push([
      missing.result.includes('target_invalid') && missing.result.includes('target_missing'),
      `an omitted target with no default is refused: ${missing.result.slice(0, 200)}`,
    ])
    return checks
  },
}
