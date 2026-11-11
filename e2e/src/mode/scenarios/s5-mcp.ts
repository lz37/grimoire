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
    { tool: 'mcp', args: { action: 'describe', server: 'e2e', tool: 'echo' } },
    { tool: 'mcp', args: { action: 'resources', server: 'e2e' } },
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
    { tool: 'mcp', args: { action: 'resource', server: 'e2e', uri: 'memo://blob' } },
    { tool: 'mcp', args: { action: 'stop' } },
    { text: 'mcp complete' },
  ],
  check({ rows, traceDir }) {
    const [open, , start, list, expand, describe, resources, call, bulk, page, text, blob, stop] =
      rows
    const checks: Check[] = []
    checks.push([
      open.result.includes('mcp [e2e]'),
      `workspace open reports the configured MCP server: ${open.result.slice(0, 300)}`,
    ])
    checks.push([start.status === 'completed', `mcp start: ${start.result.slice(0, 300)}`])
    checks.push([
      list.result.includes('e2e: tools [echo, bulk]'),
      `mcp list names the tools: ${list.result.slice(0, 300)}`,
    ])
    checks.push([
      expand.result.includes('e2e: tools [echo, bulk]'),
      `mcp list with a server names the tools: ${expand.result.slice(0, 300)}`,
    ])
    checks.push([
      describe.result.includes('"inputSchema"') && describe.result.includes('"name": "echo"'),
      `mcp describe returns the full tool: ${describe.result.slice(0, 300)}`,
    ])
    checks.push([
      resources.result.includes('memo://text') && resources.result.includes('memo://blob'),
      `mcp resources lists both resources: ${resources.result.slice(0, 300)}`,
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
    checks.push([text.result.includes('memo 内容 ok'), `mcp text resource: ${text.result}`])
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
