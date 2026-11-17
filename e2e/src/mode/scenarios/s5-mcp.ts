import fs from 'node:fs'
import path from 'node:path'

import { NODES, ROOT_A } from '../config.ts'

import type { Check, Scenario } from '../scenario.ts'

export const s5Mcp: Scenario = {
  id: 's5-mcp',
  task: 'mcp server',
  nodes: ['a'],
  steps: [
    { tool: 'workspace', args: { action: 'open', node: NODES.a.alias, path: ROOT_A } },
    { tool: 'anchor', args: { node: NODES.a.alias, workspace: 'root' } },
    { tool: 'mcp', args: { action: 'start' } },
    { tool: 'mcp', args: { action: 'list' } },
    { tool: 'mcp', args: { action: 'list', server: 'e2e' } },
    { tool: 'mcp', args: { action: 'list', server: 'e2e', selector: ['33-64'] } },
    { tool: 'mcp', args: { action: 'describe', server: 'e2e', tool: 'tool-39' } },
    { tool: 'mcp', args: { action: 'resources', server: 'e2e' } },
    { tool: 'mcp', args: { action: 'resources', server: 'e2e', selector: ['2-2'] } },
    {
      tool: 'mcp',
      args: { action: 'call', server: 'e2e', tool: 'echo', arguments: { text: 'hi' } },
    },
    {
      tool: 'mcp',
      args: { action: 'call', server: 'e2e', tool: 'bulk', max_bytes: 4096 },
    },
    { tool: 'result', args: { node: NODES.a.alias, id: '$JOB_ID', selector: ['-50'] } },
    { tool: 'mcp', args: { action: 'resource', server: 'e2e', uri: 'memo://text' } },
    {
      tool: 'mcp',
      args: { action: 'resource', server: 'e2e', uri: 'memo://text', selector: ['301-301'] },
    },
    {
      tool: 'mcp',
      args: { action: 'resource', server: 'e2e', uri: 'memo://text', selector: ['2-3'] },
    },
    { tool: 'mcp', args: { action: 'resource', server: 'e2e', uri: 'memo://third' } },
    { tool: 'mcp', args: { action: 'resource', server: 'e2e', uri: 'memo://blob' } },
    { tool: 'mcp', args: { action: 'stop' } },
    { text: 'mcp complete' },
  ],
  check({ rows, traceDir }) {
    const [
      open,
      ,
      start,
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
      stop,
    ] = rows
    const checks: Check[] = []
    checks.push([
      open.result.includes('mcp [e2e]'),
      `workspace open reports the configured MCP server: ${open.result.slice(0, 300)}`,
    ])
    checks.push([start.status === 'completed', `mcp start: ${start.result.slice(0, 300)}`])
    checks.push([
      list.result.includes('e2e: tools [echo, bulk') && list.result.includes('next: mcp'),
      `mcp list names the first summary batch: ${list.result.slice(0, 300)}`,
    ])
    checks.push([
      expand.result.includes('e2e: tools [echo, bulk'),
      `mcp list with a server names the tools: ${expand.result.slice(0, 300)}`,
    ])
    checks.push([
      next.result.includes('tool-39') && !next.result.includes('next: mcp'),
      `mcp list continuation carries the remaining tools: ${next.result.slice(0, 300)}`,
    ])
    checks.push([
      describe.result.includes('type E2e_Tool39Args') &&
        describe.result.includes('mcp_tool_call({') &&
        describe.result.includes('```json') &&
        describe.result.includes('"properties"'),
      `mcp describe renders the SDK and raw schema: ${describe.result.slice(0, 300)}`,
    ])
    checks.push([
      resources.result.includes('memo://text') &&
        resources.result.includes('memo://blob') &&
        resources.result.includes('memo://third'),
      `mcp resources lists all three resources: ${resources.result.slice(0, 300)}`,
    ])
    checks.push([
      resources.result.includes('memo://{name}'),
      `mcp resources keeps the first-batch template: ${resources.result.slice(0, 300)}`,
    ])
    checks.push([
      resourcesPage.result.includes('memo://blob') &&
        !resourcesPage.result.includes('memo://text') &&
        !resourcesPage.result.includes('memo://third'),
      `mcp resources range reads one item from the cached page: ${resourcesPage.result.slice(0, 300)}`,
    ])
    checks.push([
      call.result.includes('echo: hi'),
      `mcp call returns the text content: ${call.result}`,
    ])
    // The harness log truncates a long tool result, so the answer itself only
    // proves the call completed; the read below proves the id and the hint.
    checks.push([
      bulk.status === 'completed',
      `mcp call over the budget completed: ${bulk.result.slice(0, 200)}`,
    ])
    checks.push([
      !bulk.result.includes('bulk line 0000'),
      `the stored call inlines the tail, not the head: ${bulk.result.slice(0, 400)}`,
    ])
    checks.push([
      page.status === 'completed' &&
        page.result.includes('bulk line 1999') &&
        page.result.includes('bulk line 1950'),
      `result reads the stored MCP answer by the id it returned: ${page.result.slice(0, 400)}`,
    ])
    checks.push([
      !page.result.includes('bulk line 0000'),
      `a -50 page of the stored answer is its last lines: ${page.result.slice(0, 400)}`,
    ])
    checks.push([
      text.result.includes('memo line 300') &&
        text.result.includes(
          `next: mcp { action: "resource", node: ${JSON.stringify(NODES.a.alias)}, workspace: "root", server: "e2e", uri: "memo://text", selector: ["301-301"] }`,
        ),
      `mcp text resource carries a callable grouped continuation: ${text.result.slice(-400)}`,
    ])
    checks.push([
      continued.result === '301:memo line 301',
      `the emitted resource continuation replays through grouped mcp: ${JSON.stringify(continued.result)}`,
    ])
    checks.push([
      ranged.result === '2:memo line 002\n3:memo line 003',
      `mcp text resource honours an explicit window: ${JSON.stringify(ranged.result)}`,
    ])
    checks.push([third.result.includes('memo 内容 ok'), `mcp third resource: ${third.result}`])
    checks.push([
      /\[Binary content: image\/png, \d+ base64 chars\]/u.test(blob.result),
      `mcp blob resource is summarised, not inlined: ${blob.result.slice(0, 300)}`,
    ])
    checks.push([stop.status === 'completed', `mcp stop: ${stop.result.slice(0, 200)}`])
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
