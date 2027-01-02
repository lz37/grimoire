import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

import { object } from '../../harness/arguments.ts'
import { PACKAGE_ROOT } from '../../harness/context.ts'
import { readNdjson, terminalFinal } from '../../harness/events.ts'
import { homeOf } from '../../harness/profile.ts'
import { isResultPath, parseResultReadHint } from '../../harness/result-hints.ts'
import { correlatedResults, parseJsonObject } from '../../harness/scripted.ts'
import { lastMessages } from '../../harness/surface.ts'
import { waitLog } from '../../harness/wait.ts'
import { CONTEXT, NODES, ROOT_A, ROOT_B } from '../config.ts'
import { EDGE_CONTENT, put } from '../fixtures.ts'

import type { Scenario, Step } from '../scenario.ts'

const id = 's16-code-mode'
const childTask = 'Reconcile the inventories on two workspaces without node or global access.'
const left = 'ws:code-left'
const right = 'ws:code-right'
const hidden = 'ws:code-hidden'
const nodeA = `node:${NODES.a.alias}`
const nodeB = `node:${NODES.b.alias}`
const replacement = path.join(ROOT_A, 'replacement')
const hiddenRoot = path.join(ROOT_A, 'private')
const sharedResult = path.join(CONTEXT.runRoot, 'code-aggregate-result')
const server = 'inventory-lab'
const inventory = 'code-inventory/component.txt'
const aText = EDGE_CONTENT
const bText = 'node-b component\n'
const report = 'cross-node:277:node-b component'
const mcpArgs = {
  target: 'business-target',
  selector: ['raw', { zero: 0, flag: false }],
  text: 'inventory lookup',
}
const faultParser = `async (action) => {
  try { await action(); return 'unexpected success'; }
  catch (error) { return error.code ?? String(error); }
}`
const identityAndInventory = `printf 'home=%s\\n' "$HOME"; pwd; cat ${inventory}`
// The probe's exit status is local to the probe, not a request to end the resident Bash.
const aCommand = [
  '(',
  "printf 'ready\\n' > code-a-started",
  'for ((i=0;i<240;i++)); do',
  `  if test -f code-a-release; then ${identityAndInventory}; exit 0; fi`,
  '  sleep 0.05',
  'done',
  'exit 71',
  ')',
].join('\n')
const code = (source: string): Step => ({ tool: 'code_mode', args: { code: source } })

const aggregate = `
const a = target(${JSON.stringify(left)});
const b = target(${JSON.stringify(right)});
const fault = ${faultParser};
const order: string[] = [];
const aRun = a.shell({command: ${JSON.stringify(aCommand)}, shell: 'bash', timeout_ms: 15000})
  .then(out => { order.push('a'); return out; });
const bRun = b.shell({command: ${JSON.stringify(identityAndInventory)}})
  .then(async out => {
    order.push('b');
    await b.fs.writeFile({path: 'code-b-settled', content: 'settled\\n'});
    return out;
  });
const [aShell, bShell] = await Promise.all([aRun, bRun]);
const [aFile, bFile] = await Promise.all([
  a.fs.readFile({path: '${inventory}'}), b.fs.readFile({path: '${inventory}'}),
]);
const callArgs = ${JSON.stringify(mcpArgs)};
const [aMcp, bMcp] = await Promise.all([
  a.mcp['${server}']['code_mode'](callArgs),
  b.mcp_tool_call({server: '${server}', tool: 'code_mode', arguments: callArgs}),
]);
const combined = 'cross-node:' + aFile.length + ':' + bFile.trim();
await a.fs.writeFile({path: 'combined.txt', content: combined + '\\n'});
const files = await a.fs.readdir({path: 'code-inventory'});
const matches = await a.fs.glob({path: '.', pattern: 'combined.txt'});
const hits = await a.fs.grep({path: '.', pattern: '^' + combined + '$'});
await b.fs.writeFile({path: 'temporary.txt', content: 'temporary\\n'});
await b.fs.readFile({path: 'temporary.txt'});
await b.fs.rm({path: 'temporary.txt'});
const outside = [
  await fault(() => target('global').fs.readdir({path: '.'})),
  await fault(() => target('${nodeA}').shell({workdir: ${JSON.stringify(ROOT_A)}, command: 'touch code-forbidden'})),
  await fault(() => target('${nodeB}').shell({workdir: ${JSON.stringify(ROOT_B)}, command: 'touch code-forbidden'})),
  await fault(() => target('${hidden}').shell({command: 'touch code-forbidden'})),
];
const reenter = await fault(() => a.code_mode({code: 'return 0'}));
const routedRead = await fault(() => a.fs.readFile({path: '${inventory}', target: '${nodeA}'}));
const pagedRead = await fault(() => a.fs.readFile({path: '${inventory}', selector: ['1-1']}));
const tools = await a.tools();
const builtins = tools.builtin.map(entry => entry.name);
const catalog = tools.mcp.find(entry => entry.server === '${server}').tools.map(tool => tool.name);
const describedRead = await a.describe({name: 'fs.readFile'});
const describedMcp = await a.describe({name: '${server}/code_mode'});
const businessError = await a.mcp['${server}']['code_mode']({refused: true});
const external = await a.shell({command: 'printf external-v2 > ${inventory}; exit 17'});
const conflict = await fault(() => a.fs.writeFile({path: '${inventory}', content: 'stale-write'}));
return {
  order, aShell, bShell, aFile, bFile, combined, outside, reenter, routedRead, pagedRead, conflict,
  filesystem: [files.entries.map(entry => entry.name), matches.matches.map(match => match.path),
    hits.matches.map(hit => [hit.path, hit.line]), await a.fs.readFile({path: '${inventory}'})],
  endpoints: [aMcp.content[0].text, bMcp.content[0].text], exit: external.exit_code,
  discovery: {
    shell: builtins.includes('shell'),
    fs: builtins.includes('fs.readFile'),
    session: builtins.includes('get_default_target') || builtins.includes('code_mode'),
    memory: builtins.filter(name => ['recall','retain','memory_edit','forget','memory_delete'].includes(name)),
    catalog: catalog.includes('code_mode') && catalog.includes('tool-39'),
    fileParameters: Object.keys(describedRead.parameters.properties).sort(),
    mcpName: describedMcp.tool.name,
    mcpExtra: describedMcp.tool.inputSchema.additionalProperties,
    mcpSdk: describedMcp.sdk,
    mcpExample: describedMcp.example,
  },
  businessError: [businessError.isError, businessError.content[0].text],
  globals: [typeof process, typeof require, typeof fetch, typeof parentOnly],
};`

function workspaceMcp(root: string, trace: string, marker: string): void {
  put(
    path.join(root, '.mcp.json'),
    JSON.stringify({
      mcpServers: {
        [server]: {
          command: CONTEXT.nodeBin,
          args: [path.join(PACKAGE_ROOT, 'src', 'servers', 'mcp.ts'), trace, marker],
        },
      },
    }),
  )
}

export const s16CodeMode: Scenario = {
  id,
  task: 'Run and audit a scoped cross-node inventory reconciliation.',
  nodes: ['a', 'b'],
  transforms: path.join(PACKAGE_ROOT, 'src', 'mode', 'code-mode-transforms.ts'),
  prepare(logDir) {
    workspaceMcp(ROOT_A, path.join(logDir, 'mcp-left.ndjson'), 'left-endpoint')
    workspaceMcp(ROOT_B, path.join(logDir, 'mcp-right.ndjson'), 'right-endpoint')
    put(path.join(ROOT_A, inventory), aText)
    put(path.join(ROOT_B, inventory), bText)
    put(path.join(replacement, inventory), 'replacement component\n')
    put(path.join(hiddenRoot, 'hello.txt'), 'private workspace\n')
  },
  async during() {
    await waitLog(path.join(ROOT_A, 'code-a-started'), 'ready', 'left shell started', 15000)
    await waitLog(path.join(ROOT_B, 'code-b-settled'), 'settled', 'right result consumed', 10000)
    put(path.join(ROOT_A, 'code-a-release'), 'release\n')
    return {}
  },
  steps: [
    { tool: 'ws_open', args: { target: nodeA, path: ROOT_A, name: 'code-left' } },
    { tool: 'ws_open', args: { target: nodeB, path: ROOT_B, name: 'code-right' } },
    { tool: 'ws_open', args: { target: nodeA, path: hiddenRoot, name: 'code-hidden' } },
    code(
      `const parentOnly = target('${left}'); return await parentOnly.fs.readFile({path: '${inventory}'});`,
    ),
    {
      tool: 'subagent',
      args: {
        description: 'Reconcile across the permitted workspaces',
        prompt: childTask,
        default_target: left,
        permissions: { allow: [left, right] },
      },
    },
    { tool: 'wait', args: { subagents: ['$CHILD_ID'], timeout_ms: 30000 } },
    { tool: 'read', transform: 'readChildResult', input: sharedResult },
    { tool: 'read', args: { target: 'result', path: '.' } },
    { tool: 'ws_close', args: { target: left, timeout_ms: 10000 } },
    code(
      `const staleFault = ${faultParser}; return await staleFault(() => parentOnly.fs.readFile({path: '${inventory}'}));`,
    ),
    { tool: 'ws_open', args: { target: nodeA, path: replacement, name: 'code-left' } },
    code(`return {
      stale: await staleFault(() => parentOnly.fs.readFile({path: '${inventory}'})),
      fresh: await target('${left}').fs.readFile({path: '${inventory}'}),
    };`),
    { text: 'Scoped reconciliation audited.' },
  ],
  child: {
    task: childTask,
    steps: [
      code(aggregate),
      // Exercise runtime module loading, not the separate static-import parser rule.
      code("await import('node:fs');"),
      code(
        `return combined + ' first\\n' + 'kept aggregate line\\n'.repeat(4000) + combined + ' last';`,
      ),
      { tool: 'code_mode', transform: 'publishAggregateAndReadFirst', input: sharedResult },
      { tool: 'read', args: { target: 'result', path: '$RESULT_PATH', selector: ['-1'] } },
      { tool: 'read', args: { target: 'result', path: '.' } },
      { text: 'Reconciliation worker completed.' },
    ],
  },
  check({ logDir, events }) {
    assert(terminalFinal(events), 'missing committed terminal turn')
    const child = correlatedResults(lastMessages(logDir, id, true))
    const parent = correlatedResults(lastMessages(logDir, id, false))
    const [summary, importAttempt, large, first, tail, listed] = child
    const hint = parseResultReadHint(large.content)
    assert(hint && isResultPath(hint.path), 'aggregate overflow must have a durable result address')
    const payload = parseJsonObject(summary.content)
    const [pinned, closed, reopened] = parent.filter(({ tool }) => tool === 'code_mode')
    const [foreign, foreignList] = parent.filter(({ tool }) => tool === 'read')
    const deny = /target_denied|outside this agent's permissions/iu
    assert.deepEqual(payload.order, ['b', 'a'])
    assert.deepEqual([payload.aFile, payload.bFile], [aText, bText])
    assert.deepEqual(payload.filesystem, [
      ['component.txt'],
      ['combined.txt'],
      [['combined.txt', 1]],
      'external-v2',
    ])
    assert.deepEqual(payload.endpoints, ['left-endpoint code_mode', 'right-endpoint code_mode'])
    assert.deepEqual(payload.globals, ['undefined', 'undefined', 'undefined', 'undefined'])
    const { outside, reenter, routedRead, pagedRead, conflict, discovery: catalog } = payload
    assert(Array.isArray(outside), 'missing out-of-scope call results')
    assert.equal(outside.length, 4)
    for (const rejection of outside) {
      assert(typeof rejection === 'string', 'invalid out-of-scope call result')
      assert.match(rejection, deny)
    }
    assert(typeof reenter === 'string' && typeof routedRead === 'string')
    assert(typeof pagedRead === 'string' && typeof conflict === 'string')
    assert.match(
      reenter,
      /not a function|recurs|not (?:available|exposed|allowed)|unknown|unsupported/iu,
    )
    assert.match(routedRead, /target|bad_frame|invalid/iu)
    assert.match(pagedRead, /selector|bad_frame|invalid/iu)
    assert.match(conflict, /stale|precondition|changed/iu)
    assert.equal(payload.exit, 17)
    assert(object(catalog), 'missing Code Mode discovery evidence')
    const { mcpSdk, mcpExample, ...discovery } = catalog
    assert.deepEqual(discovery, {
      shell: true,
      fs: true,
      session: false,
      memory: ['recall'],
      catalog: true,
      fileParameters: ['path'],
      mcpName: 'code_mode',
      mcpExtra: true,
    })
    assert(typeof mcpSdk === 'string', 'MCP description omitted the Familiar SDK declaration')
    assert(mcpSdk.includes('type McpCatalogTarget'))
    assert(mcpSdk.includes(`${JSON.stringify(server)}: {`))
    assert(mcpSdk.includes('"code_mode"(input:'))
    assert.equal(
      mcpExample,
      `target(${JSON.stringify(left)}).mcp[${JSON.stringify(server)}]["code_mode"](args)`,
    )
    assert.deepEqual(payload.businessError, [true, 'inventory request refused'])
    for (const [node, root, tag, text, output] of [
      [NODES.a, ROOT_A, 'left', aText, payload.aShell],
      [NODES.b, ROOT_B, 'right', bText, payload.bShell],
    ] as const) {
      assert(object(output), `missing ${tag} shell receipt`)
      assert.equal(output.exit_code, 0)
      assert.equal(output.stdout, `home=${homeOf(node)}\n${root}\n${text}`)
      const calls = readNdjson<{
        message?: { method?: string; params?: { name?: unknown; arguments?: unknown } }
      }>(path.join(logDir, `mcp-${tag}.ndjson`)).filter(
        ({ message }) => message?.method === 'tools/call',
      )
      assert.deepEqual(
        calls.map(({ message }) => [message?.params?.name, message?.params?.arguments]),
        tag === 'left'
          ? [
              ['code_mode', mcpArgs],
              ['code_mode', { refused: true }],
            ]
          : [['code_mode', mcpArgs]],
      )
    }
    assert.deepEqual(parent.find(({ tool }) => tool === 'subagent')?.args.permissions, {
      allow: [left, right],
    })
    assert.match(importAttempt.content, /import|module/iu)
    assert.equal(payload.combined, report)
    assert.equal(fs.readFileSync(path.join(ROOT_A, 'combined.txt'), 'utf8'), `${report}\n`)
    assert(!fs.existsSync(path.join(ROOT_B, 'temporary.txt')), 'workspace rm had no effect')
    for (const root of [ROOT_A, ROOT_B, hiddenRoot])
      assert(!fs.existsSync(path.join(root, 'code-forbidden')))
    assert.deepEqual(foreign.args, { target: 'result', path: hint.path, selector: ['-1'] })
    assert.match(foreign.content, /result.unavailable|gone/iu)
    assert(!foreignList.content.includes(hint.path))
    assert(pinned.content.includes('first-crlf'))
    assert.equal(closed.content, 'target_invalid')
    const reopenedResult = parseJsonObject(reopened.content)
    assert.equal(reopenedResult.stale, 'precondition_failed')
    assert.equal(reopenedResult.fresh, 'replacement component\n')
    return [
      [
        first.args.code ===
          `return (await target('result').read({path:${JSON.stringify(hint.path)},selector:['1-1']})).text;` &&
          first.content.includes(`${report} first`) &&
          !first.content.includes(`${report} last`),
        'Code Mode reads the first stored aggregate page using its issued address',
      ],
      [
        tail.args.path === hint.path &&
          tail.content.includes(`${report} last`) &&
          !tail.content.includes(`${report} first`) &&
          listed.content.includes(hint.path),
        'the workspace-only owner can list and read the aggregate tail without global access',
      ],
    ]
  },
}
