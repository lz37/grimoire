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
    { tool: 'read', args: { target: 'result', path: '.' } },
    { tool: 'get_default_target', args: {} },
    { tool: 'set_default_target', args: { target: 'result' } },
    { tool: 'get_default_target', args: {} },
    {
      tool: 'shell',
      args: { target: 'result', workdir: ROOT_A, command: 'printf x', timeout_ms: 30000 },
    },
    { tool: 'glob', args: { target: 'result', path: '.', pattern: '*' } },
    { tool: 'read', args: { target: 'result', path: './task' } },
    {
      tool: 'read',
      args: {
        target: 'result',
        path: '0123456789abcdef0123456789abcdef',
        selector: ['img'],
      },
    },
    {
      tool: 'mcp_tool_call',
      args: { server: 'e2e', tool: 'echo', arguments: {}, timeout_ms: 10000 },
    },
    { text: 'errors complete' },
  ],
  check({ rows }) {
    const [
      noTarget,
      openA,
      conflict,
      ,
      pinned,
      unknown,
      stillPinned,
      clear,
      listNoDefault,
      afterList,
      refusedDefault,
      afterRefused,
      refusedShell,
      refusedGlob,
      badPath,
      badSelector,
      noWorkspace,
    ] = rows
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
      listNoDefault.tool === 'read' &&
        listNoDefault.result.startsWith('1:') &&
        !/(?:target_invalid|target_missing|bad_frame|path_invalid)/u.test(listNoDefault.result),
      `read { target: "result", path: "." } lists without any default: ${listNoDefault.result.slice(0, 200)}`,
    ])
    checks.push([
      afterList.result.includes('default target not set'),
      `result listing does not set a default: ${afterList.result}`,
    ])
    checks.push([
      refusedDefault.result.includes('target_invalid') &&
        refusedDefault.result.includes('malformed_target') &&
        afterRefused.result.includes('default target not set'),
      `result cannot become the default target: ${refusedDefault.result}; ${afterRefused.result}`,
    ])
    checks.push([
      refusedShell.result.includes('target_invalid') &&
        refusedShell.result.includes('malformed_target'),
      `result is not a shell execution target: ${refusedShell.result}`,
    ])
    checks.push([
      refusedGlob.result.includes('target_invalid') &&
        refusedGlob.result.includes('malformed_target'),
      `result is not a glob target: ${refusedGlob.result}`,
    ])
    checks.push([
      badPath.result.includes('bad_frame') && badPath.result.includes('invalid_params'),
      `a normalized result path is refused before dispatch: ${badPath.result.slice(0, 200)}`,
    ])
    checks.push([
      badSelector.result.includes('bad_frame') &&
        /(?:selector_unsupported|invalid_selector)/u.test(badSelector.result),
      `img is not accepted as a result selector: ${badSelector.result.slice(0, 200)}`,
    ])
    checks.push([
      noWorkspace.result.includes('target_missing') && !noWorkspace.result.includes('mcp_'),
      `a target-requiring MCP call with no default is refused before any node call: ${noWorkspace.result.slice(0, 200)}`,
    ])
    return checks
  },
}
