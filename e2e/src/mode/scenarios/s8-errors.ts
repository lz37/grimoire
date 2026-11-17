import { NODES, ROOT_A, ROOT_B } from '../config.ts'

import type { Check, Scenario } from '../scenario.ts'

export const s8Errors: Scenario = {
  id: 's8-errors',
  task: 'error paths',
  nodes: ['a', 'b'],
  steps: [
    { tool: 'read', args: { path: 'hello.txt' } },
    { tool: 'ws_open', args: { target: `node:${NODES.a.alias}`, path: ROOT_A, name: 'root' } },
    { tool: 'ws_open', args: { target: `node:${NODES.b.alias}`, path: ROOT_B, name: 'root' } },
    { tool: 'set_default_target', args: { target: 'ws:root' } },
    { tool: 'read', args: { path: 'hello.txt' } },
    { tool: 'set_default_target', args: { target: 'ws:nope-field' } },
    { tool: 'read', args: { path: 'hello.txt' } },
    { tool: 'set_default_target', args: {} },
    { tool: 'mcp_tool_call', args: { server: 'e2e', tool: 'echo', arguments: {}, timeout: 10000 } },
    { text: 'errors complete' },
  ],
  check({ rows }) {
    const [noTarget, openA, conflict, , pinned, unknown, stillPinned, clear, noWorkspace] = rows
    const checks: Check[] = []
    checks.push([
      noTarget.result.includes('target_invalid') && noTarget.result.includes('target_missing'),
      `read without a target or default → target_missing: ${noTarget.result.slice(0, 200)}`,
    ])
    checks.push([
      openA.result.includes(`node=${NODES.a.alias} workspace=root`),
      `ws_open binds the alias on its node: ${openA.result.slice(0, 200)}`,
    ])
    checks.push([
      conflict.result.includes('ws_name_taken') && conflict.result.includes('root'),
      `the same alias on a second node is refused, not silently merged: ${conflict.result.slice(0, 300)}`,
    ])
    checks.push([
      pinned.status === 'completed' && pinned.result.includes('hello from node a'),
      `an explicit default workspace resolves the read: ${pinned.result.slice(0, 200)}`,
    ])
    checks.push([
      unknown.result.includes('target_invalid') && unknown.result.includes('workspace_unknown'),
      `an unknown workspace default → workspace_unknown: ${unknown.result.slice(0, 200)}`,
    ])
    checks.push([
      stillPinned.status === 'completed' && stillPinned.result.includes('hello from node a'),
      `a refused replacement leaves the old default in place: ${stillPinned.result.slice(0, 200)}`,
    ])
    checks.push([
      clear.result.includes('default target cleared'),
      `set_default_target with no target clears it: ${clear.result}`,
    ])
    checks.push([
      noWorkspace.result.includes('target_missing') && !noWorkspace.result.includes('mcp_'),
      `a target-requiring MCP call with no default is refused before any node call: ${noWorkspace.result.slice(0, 200)}`,
    ])
    return checks
  },
}
