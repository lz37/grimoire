import path from 'node:path'

import { NODES, ROOT_A } from '../config.ts'

import type { Check, Scenario } from '../scenario.ts'

export const s2DefaultTarget: Scenario = {
  id: 's2-default-target',
  task: 'default target semantics',
  nodes: ['a'],
  steps: [
    { tool: 'ws_open', args: { target: `node:${NODES.a.alias}`, path: ROOT_A } },
    { tool: 'set_default_target', args: { target: 'ws:root' } },
    { tool: 'read', args: { path: 'hello.txt' } },
    { tool: 'set_default_target', args: { target: `node:${NODES.a.alias}` } },
    { tool: 'read', args: { path: 'hello.txt' } },
    {
      tool: 'read',
      args: { target: `node:${NODES.a.alias}`, path: path.join(ROOT_A, 'hello.txt') },
    },
    { tool: 'set_default_target', args: {} },
    { tool: 'read', args: { target: 'ws:root', path: 'hello.txt' } },
    { tool: 'read', args: { path: 'hello.txt' } },
    { text: 'default target semantics complete' },
  ],
  check({ rows }) {
    const [, set, rel, replace, relAfterReplace, absolute, clear, wsOnly, missing] = rows
    const checks: Check[] = []
    checks.push([
      set.result.includes('default target: ws:root'),
      `default target set: ${set.result}`,
    ])
    checks.push([rel.result.includes('hello from node a'), `relative read under the default`])
    checks.push([
      replace.result.includes(`default target: node:${NODES.a.alias}`) &&
        !replace.result.includes('ws:root'),
      `setting a node target replaces the workspace (whole replace, not merge): ${replace.result}`,
    ])
    checks.push([
      relAfterReplace.result.includes('path_invalid') &&
        /not_absolute/u.test(relAfterReplace.result),
      `relative read without a workspace is refused: ${relAfterReplace.result.slice(0, 200)}`,
    ])
    checks.push([
      absolute.result.includes('hello from node a'),
      `explicit absolute read works: ${absolute.result}`,
    ])
    checks.push([clear.result.includes('default target cleared'), `cleared: ${clear.result}`])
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
