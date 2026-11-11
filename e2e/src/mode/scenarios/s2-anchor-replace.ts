import path from 'node:path'

import { valueOf } from '../../harness/events.ts'
import { NODES, ROOT_A } from '../config.ts'

import type { Check, Scenario } from '../scenario.ts'

export const s2AnchorReplace: Scenario = {
  id: 's2-anchor-replace',
  task: 'anchor semantics',
  nodes: ['a'],
  steps: [
    { tool: 'workspace', args: { action: 'open', node: NODES.a.alias, path: ROOT_A } },
    { tool: 'anchor', args: { node: NODES.a.alias, workspace: 'root' } },
    { tool: 'read', args: { path: 'hello.txt' } },
    { tool: 'anchor', args: { node: NODES.a.alias } },
    { tool: 'read', args: { path: 'hello.txt' } },
    { tool: 'read', args: { node: NODES.a.alias, path: path.join(ROOT_A, 'hello.txt') } },
    { tool: 'anchor', args: {} },
    { tool: 'read', args: { node: NODES.a.alias, path: path.join(ROOT_A, 'hello.txt') } },
    { tool: 'read', args: { workspace: 'root', path: 'hello.txt' } },
    { text: 'anchor semantics complete' },
  ],
  check({ rows }) {
    const [, set, rel, setNodeOnly, relAfterClear, absolute, clear, absoluteOnly, wsOnly] = rows
    const checks: Check[] = []
    const pinned = valueOf(set)
    checks.push([
      pinned?.node === NODES.a.alias && pinned?.workspace === 'root',
      `anchor set both: ${set.result}`,
    ])
    checks.push([rel.result.includes('hello from node a'), `relative read under anchor`])
    const cleared: Record<string, unknown> = valueOf(setNodeOnly) ?? {}
    checks.push([
      cleared.node === NODES.a.alias &&
        cleared.workspace === undefined &&
        !setNodeOnly.result.includes('"workspace"'),
      `anchor {node} drops the workspace (whole replace, not merge): ${setNodeOnly.result}`,
    ])
    checks.push([
      relAfterClear.status !== 'completed' &&
        /not_absolute|path_invalid/u.test(relAfterClear.result),
      `relative read without workspace is refused: ${relAfterClear.result.slice(0, 200)}`,
    ])
    checks.push([
      absolute.result.includes('hello from node a'),
      `explicit absolute read works: ${absolute.result}`,
    ])
    const empty: Record<string, unknown> = valueOf(clear) ?? {}
    checks.push([
      empty.node === undefined && empty.workspace === undefined,
      `anchor {} clears both: ${clear.result}`,
    ])
    checks.push([
      absoluteOnly.result.includes('hello from node a'),
      `explicit node still works with an empty anchor: ${absoluteOnly.result}`,
    ])
    checks.push([
      wsOnly.result.includes('hello from node a'),
      `workspace-only call resolves the node: ${wsOnly.result}`,
    ])
    return checks
  },
}
