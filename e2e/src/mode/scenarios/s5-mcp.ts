import path from 'node:path'

import { readNdjson } from '../../harness/events.ts'
import { isResultPath, parseResultReadHint } from '../../harness/result-hints.ts'
import { providerToolText } from '../../harness/surface.ts'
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
    { tool: 'mcp_ls', args: { server: 'e2e', selector: ['folded:1-12'] } },
    { tool: 'mcp_ls', args: { server: 'e2e', selector: ['folded:13-24'] } },
    { tool: 'mcp_tool_describe', args: { server: 'e2e', tool: 'tool-39' } },
    { tool: 'mcp_res_ls', args: { server: 'e2e' } },
    { tool: 'mcp_res_ls', args: { server: 'e2e', selector: ['4-4'] } },
    {
      tool: 'mcp_tool_call',
      args: { server: 'e2e', tool: 'echo', arguments: { text: 'hi' }, timeout_ms: 10000 },
    },
    { tool: 'mcp_tool_call', args: { server: 'e2e', tool: 'bulk', timeout_ms: 10000 } },
    { tool: 'read', args: { target: 'result', path: '$RESULT_PATH', selector: ['-50'] } },
    { tool: 'mcp_res', args: { server: 'e2e', uri: 'memo://text' } },
    { tool: 'mcp_res', args: { server: 'e2e', uri: 'memo://text', selector: ['folded:1-200'] } },
    {
      tool: 'mcp_res',
      args: { server: 'e2e', uri: 'memo://text', selector: ['folded:201-301'] },
    },
    { tool: 'mcp_res', args: { server: 'e2e', uri: 'memo://text', selector: ['301-301'] } },
    { tool: 'mcp_res', args: { server: 'e2e', uri: 'memo://text', selector: ['2-3'] } },
    { tool: 'mcp_res', args: { server: 'e2e', uri: 'memo://third' } },
    { tool: 'mcp_res', args: { server: 'e2e', uri: 'memo://blob' } },
    { tool: 'reload', args: { component: 'mcp', server: 'e2e', timeout_ms: 20000 } },
    {
      tool: 'mcp_tool_call',
      args: { server: 'e2e', tool: 'echo', arguments: { text: 'after-reload' }, timeout_ms: 10000 },
    },
    { text: 'mcp complete' },
  ],
  check({ rows, traceDir, logDir }) {
    const [
      open,
      ,
      list,
      expand,
      first,
      firstNext,
      describe,
      resources,
      resourcesPage,
      call,
      bulk,
      page,
      whole,
      head,
      tail,
      last,
      ranged,
      third,
      blob,
      reload,
      afterReload,
    ] = rows
    const checks: Check[] = []
    checks.push([
      open.result.includes(`node=${NODES.a.alias} workspace=root`) &&
        open.result.includes(`path=${ROOT_A} (running) lifecycle=open`) &&
        open.result.includes('mcp [e2e]'),
      `ws_open reports the observation taken after the start: ${open.result.slice(0, 300)}`,
    ])
    checks.push([
      /\n\ne2e: running/u.test(open.result) && !open.result.includes(']e2e: running'),
      `the MCP advisory is its own block, not glued to the body: ${JSON.stringify(open.result.slice(-200))}`,
    ])
    checks.push([
      list.result.includes('1:| Server | Tool | Description |') &&
        list.result.includes('| e2e | bulk | Return more text than one inline budget holds |') &&
        list.result.includes('| e2e | tool-39 | Synthetic tool 39 |') &&
        !list.result.includes('next: mcp_ls'),
      `mcp_ls reads through the final tool of the stdio MCP fixture: ${list.result.slice(0, 400)}`,
    ])
    checks.push([
      expand.result === list.result,
      `mcp_ls with a server narrows the same whole page: ${expand.result.slice(0, 300)}`,
    ])
    checks.push([
      first.result.includes('1:| Server | Tool | Description |') &&
        first.result.includes('2:| --- | --- | --- |') &&
        first.result.includes('| e2e | tool-02 | Synthetic tool 2 |') &&
        first.result.includes(
          'next: mcp_ls { target: "ws:root", server: "e2e", selector: ["folded:13-24"] }',
        ),
      `mcp_ls first folded window names the next page: ${first.result.slice(-400)}`,
    ])
    checks.push([
      firstNext.result.includes('| e2e | tool-10 | Synthetic tool 10 |') &&
        firstNext.result.includes('| e2e | tool-21 | Synthetic tool 21 |') &&
        firstNext.result.includes(
          'next: mcp_ls { target: "ws:root", server: "e2e", selector: ["folded:25-36"] }',
        ),
      `the copied mcp_ls continuation reads the next window: ${firstNext.result.slice(0, 300)}`,
    ])
    checks.push([
      describe.result.includes('1:## tool-39') &&
        describe.result.includes('type E2e_Tool39Args') &&
        describe.result.includes('mcp_tool_call({') &&
        describe.result.includes('```json') &&
        describe.result.includes('"properties"'),
      `mcp_tool_describe renders the SDK and raw schema: ${describe.result.slice(0, 300)}`,
    ])
    checks.push([
      resources.result.includes('| e2e | resource | memo://blob |') &&
        resources.result.includes('| e2e | resource | memo://text |') &&
        resources.result.includes('| e2e | resource | memo://third |'),
      `mcp_res_ls lists all three resources: ${resources.result.slice(0, 300)}`,
    ])
    checks.push([
      resources.result.includes('| e2e | template | memo://{name} |'),
      `mcp_res_ls keeps the first-batch template: ${resources.result.slice(0, 300)}`,
    ])
    checks.push([
      resourcesPage.result.includes('| e2e | resource | memo://text |') &&
        !resourcesPage.result.includes('memo://blob') &&
        !resourcesPage.result.includes('memo://third') &&
        resourcesPage.result.includes(
          'next: mcp_res_ls { target: "ws:root", server: "e2e", selector: ["5-5"] }',
        ),
      `mcp_res_ls range reads one logical row and continues: ${resourcesPage.result.slice(0, 300)}`,
    ])
    checks.push([
      call.result.includes('echo: hi'),
      `mcp_tool_call returns the text content: ${call.result}`,
    ])
    // The harness log truncates a long tool result, so the answer itself only
    // proves the call completed; the read below proves the path and the hint.
    checks.push([
      bulk.status === 'completed',
      `mcp_tool_call over the budget completed: ${bulk.result.slice(0, 200)}`,
    ])
    checks.push([
      !bulk.result.includes('bulk line 0000'),
      `the stored call inlines the tail, not the head: ${bulk.result.slice(0, 400)}`,
    ])
    const storedHint = parseResultReadHint(providerToolText(logDir, 's5-mcp', bulk.callId))
    const pageInput = typeof page.input === 'object' && page.input !== null ? page.input : undefined
    checks.push([
      page.status === 'completed' &&
        page.tool === 'read' &&
        storedHint !== undefined &&
        isResultPath(storedHint.path) &&
        pageInput !== undefined &&
        'target' in pageInput &&
        pageInput.target === 'result' &&
        'path' in pageInput &&
        pageInput.path === storedHint.path &&
        page.result.includes('bulk line 1999') &&
        page.result.includes('bulk line 1950'),
      `read reads the stored MCP answer by the path from its hint: ${page.result.slice(0, 400)}`,
    ])
    checks.push([
      !page.result.includes('bulk line 0000'),
      `a -50 page of the stored answer is its last lines: ${page.result.slice(0, 400)}`,
    ])
    checks.push([
      whole.result.includes('1:memo line 001') &&
        whole.result.includes('301:memo line 301') &&
        !whole.result.includes('next: mcp_res'),
      `mcp_res reads the whole 301-line default page: ${whole.result.slice(0, 300)}`,
    ])
    checks.push([
      head.result.includes('1:memo line 001') &&
        head.result.includes('200:memo line 200') &&
        head.result.includes(
          'next: mcp_res { target: "ws:root", server: "e2e", uri: "memo://text", selector: ["folded:201-301"] }',
        ),
      `mcp_res folded first window names the exact next page: ${head.result.slice(-400)}`,
    ])
    checks.push([
      tail.result.includes('201:memo line 201') &&
        tail.result.includes('301:memo line 301') &&
        !tail.result.includes('next: mcp_res'),
      `the copied mcp_res continuation reads the rest: ${tail.result.slice(0, 300)}`,
    ])
    checks.push([
      last.result === '301:memo line 301',
      `mcp_res logical line reads one numbered line: ${JSON.stringify(last.result)}`,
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
      reload.status === 'completed' && /^e2e: running\r?$/mu.test(reload.result),
      `reload restarts the MCP server it names: ${reload.result.slice(0, 200)}`,
    ])
    checks.push([
      afterReload.status === 'completed' && afterReload.result.includes('echo: after-reload'),
      `the restarted MCP server answers a call: ${afterReload.result.slice(0, 200)}`,
    ])
    const wire = readNdjson<{
      message?: { method?: string; params?: { arguments?: { text?: string } } }
    }>(path.join(traceDir, 'mcp-trace.ndjson'))
    const starts: number[] = []
    wire.forEach((entry, index) => {
      if (entry.message?.method === 'initialize') starts.push(index)
    })
    const firstCall = wire.findIndex((entry) => entry.message?.method === 'tools/call')
    const newCall = wire.findIndex(
      (entry) =>
        entry.message?.method === 'tools/call' &&
        entry.message.params?.arguments?.text === 'after-reload',
    )
    checks.push([
      starts.length === 2 && starts[0] < firstCall && firstCall < starts[1] && starts[1] < newCall,
      'node-side: the MCP service reinitialized once before the post-reload call',
    ])
    return checks
  },
}
