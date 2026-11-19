import fs from 'node:fs'
import path from 'node:path'

import { NODES, ROOT_A } from '../config.ts'

import type { Check, Scenario } from '../scenario.ts'

export const s5Mcp: Scenario = {
  id: 's5-mcp',
  task: 'mcp server',
  nodes: ['a'],
  steps: [
    { tool: 'ws_open', args: { target: `node:${NODES.a.alias}`, path: ROOT_A } },
    { tool: 'set_default_target', args: { target: 'ws:root' } },
    { tool: 'mcp_ls', args: {} },
    { tool: 'mcp_ls', args: { server: 'e2e' } },
    { tool: 'mcp_ls', args: { server: 'e2e', selector: ['33-64'] } },
    { tool: 'mcp_tool_describe', args: { server: 'e2e', tool: 'tool-39' } },
    { tool: 'mcp_res_ls', args: { server: 'e2e' } },
    { tool: 'mcp_res_ls', args: { server: 'e2e', selector: ['2-2'] } },
    {
      tool: 'mcp_tool_call',
      args: { server: 'e2e', tool: 'echo', arguments: { text: 'hi' }, timeout: 10000 },
    },
    { tool: 'mcp_tool_call', args: { server: 'e2e', tool: 'bulk', timeout: 10000 } },
    { tool: 'result_read', args: { id: '$JOB_ID', selector: ['-50'] } },
    { tool: 'mcp_res', args: { server: 'e2e', uri: 'memo://text' } },
    { tool: 'mcp_res', args: { server: 'e2e', uri: 'memo://text', selector: ['301-301'] } },
    { tool: 'mcp_res', args: { server: 'e2e', uri: 'memo://text', selector: ['2-3'] } },
    { tool: 'mcp_res', args: { server: 'e2e', uri: 'memo://third' } },
    { tool: 'mcp_res', args: { server: 'e2e', uri: 'memo://blob' } },
    { tool: 'mcp_reload', args: { server: 'e2e', timeout: 20000 } },
    { text: 'mcp complete' },
  ],
  check({ rows, traceDir }) {
    const [
      open,
      ,
      list,
      expand,
      next,
      describe,
      resources,
      resourcesPage,
      call,
      bulk,
      page,
      text,
      continued,
      ranged,
      third,
      blob,
      reload,
    ] = rows
    const checks: Check[] = []
    checks.push([
      open.result.includes('mcp [e2e]') && open.result.includes('e2e: running'),
      `ws_open starts and reports the configured MCP server: ${open.result.slice(0, 300)}`,
    ])
    checks.push([
      list.result.includes('e2e: tools [echo, bulk') &&
        list.result.includes('next: mcp_ls') &&
        list.result.includes('target: "ws:root"'),
      `mcp_ls names the first summary batch and its flat continuation: ${list.result.slice(0, 400)}`,
    ])
    checks.push([
      expand.result.includes('e2e: tools [echo, bulk'),
      `mcp_ls with a server names the tools: ${expand.result.slice(0, 300)}`,
    ])
    checks.push([
      next.result.includes('tool-39') && !next.result.includes('next: '),
      `mcp_ls continuation carries the remaining tools: ${next.result.slice(0, 300)}`,
    ])
    checks.push([
      describe.result.includes('type E2e_Tool39Args') &&
        describe.result.includes('mcp_tool_call({') &&
        describe.result.includes('```json') &&
        describe.result.includes('"properties"'),
      `mcp_tool_describe renders the SDK and raw schema: ${describe.result.slice(0, 300)}`,
    ])
    checks.push([
      resources.result.includes('memo://text') &&
        resources.result.includes('memo://blob') &&
        resources.result.includes('memo://third'),
      `mcp_res_ls lists all three resources: ${resources.result.slice(0, 300)}`,
    ])
    checks.push([
      resources.result.includes('memo://{name}'),
      `mcp_res_ls keeps the first-batch template: ${resources.result.slice(0, 300)}`,
    ])
    checks.push([
      resourcesPage.result.includes('memo://blob') &&
        !resourcesPage.result.includes('memo://text') &&
        !resourcesPage.result.includes('memo://third'),
      `mcp_res_ls range reads one item from the cached page: ${resourcesPage.result.slice(0, 300)}`,
    ])
    checks.push([
      call.result.includes('echo: hi'),
      `mcp_tool_call returns the text content: ${call.result}`,
    ])
    // The harness log truncates a long tool result, so the answer itself only
    // proves the call completed; the read below proves the id and the hint.
    checks.push([
      bulk.status === 'completed',
      `mcp_tool_call over the budget completed: ${bulk.result.slice(0, 200)}`,
    ])
    checks.push([
      !bulk.result.includes('bulk line 0000'),
      `the stored call inlines the tail, not the head: ${bulk.result.slice(0, 400)}`,
    ])
    checks.push([
      page.status === 'completed' &&
        page.result.includes('bulk line 1999') &&
        page.result.includes('bulk line 1950'),
      `result_read reads the stored MCP answer by the id it returned: ${page.result.slice(0, 400)}`,
    ])
    checks.push([
      !page.result.includes('bulk line 0000'),
      `a -50 page of the stored answer is its last lines: ${page.result.slice(0, 400)}`,
    ])
    checks.push([
      text.result.includes('memo line 300') &&
        text.result.includes(
          `next: mcp_res { target: "ws:root", server: "e2e", uri: "memo://text", selector: ["301-301"] }`,
        ),
      `mcp_res carries a callable flat continuation: ${text.result.slice(-400)}`,
    ])
    checks.push([
      continued.result === '301:memo line 301',
      `the emitted resource continuation replays through mcp_res: ${JSON.stringify(continued.result)}`,
    ])
    checks.push([
      ranged.result ===
        '2:memo line 002\n3:memo line 003\nnext: mcp_res { target: "ws:root", server: "e2e", uri: "memo://text", selector: ["4-5"] }',
      `mcp_res returns the explicit window and its next page: ${JSON.stringify(ranged.result)}`,
    ])
    checks.push([third.result.includes('memo 内容 ok'), `mcp third resource: ${third.result}`])
    checks.push([
      /\[Binary content: image\/png, \d+ base64 chars\]/u.test(blob.result),
      `mcp blob resource is summarised, not inlined: ${blob.result.slice(0, 300)}`,
    ])
    checks.push([
      reload.status === 'completed' && reload.result.includes('e2e: running'),
      `mcp_reload restarts the server it names: ${reload.result.slice(0, 200)}`,
    ])
    const trace = fs.existsSync(path.join(traceDir, 'mcp-trace.ndjson'))
      ? fs.readFileSync(path.join(traceDir, 'mcp-trace.ndjson'), 'utf8')
      : ''
    checks.push([
      trace.includes('"method":"initialize"') && trace.includes('"method":"tools/call"'),
      'node-side: the MCP child received initialize and tools/call',
    ])
    return checks
  },
}
