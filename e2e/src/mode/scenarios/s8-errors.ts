import { NODES, ROOT_A, ROOT_B } from '../config.ts'

import type { Check, Scenario } from '../scenario.ts'

export const s8Errors: Scenario = {
  id: 's8-errors',
  task: 'error paths',
  nodes: ['a', 'b'],
  steps: [
    { tool: 'read', args: { path: 'hello.txt' } },
    { tool: 'workspace', args: { action: 'open', node: NODES.a.alias, path: ROOT_A } },
    { tool: 'workspace', args: { action: 'open', node: NODES.b.alias, path: ROOT_B } },
    { tool: 'anchor', args: { workspace: 'root' } },
    { tool: 'read', args: { path: 'hello.txt' } },
    { tool: 'anchor', args: { workspace: 'nope-field' } },
    { tool: 'read', args: { path: 'hello.txt' } },
    { tool: 'anchor', args: { node: NODES.a.alias } },
    { tool: 'mcp', args: { action: 'call', server: 'e2e', tool: 'echo', arguments: {} } },
    { text: 'errors complete' },
  ],
  check({ rows }) {
    const [noNode, openA, openB, , ambiguous, , unknown, , noWorkspace] = rows
    const checks: Check[] = []
    checks.push([
      noNode.status !== 'completed' && noNode.result.includes('node_required'),
      `read without node or anchor → node_required: ${noNode.result.slice(0, 200)}`,
    ])
    checks.push([
      openA.result.includes(`node=${NODES.a.alias} workspace=root`) &&
        openB.result.includes(`node=${NODES.b.alias} workspace=root`),
      `the same alias is open on two nodes: ${openA.result.slice(0, 120)} | ${openB.result.slice(0, 120)}`,
    ])
    checks.push([
      ambiguous.status !== 'completed' &&
        ambiguous.result.includes('ws_ambiguous') &&
        ambiguous.result.includes(NODES.a.alias) &&
        ambiguous.result.includes(NODES.b.alias),
      `workspace-only call on a shared alias → ws_ambiguous naming both nodes: ${ambiguous.result.slice(0, 300)}`,
    ])
    checks.push([
      unknown.status !== 'completed' && unknown.result.includes('ws_unknown'),
      `unknown workspace → ws_unknown: ${unknown.result.slice(0, 200)}`,
    ])
    checks.push([
      noWorkspace.status !== 'completed' && noWorkspace.result.includes('target_required'),
      `mcp without a workspace → target_required: ${noWorkspace.result.slice(0, 200)}`,
    ])
    return checks
  },
}
