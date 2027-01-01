import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

import { PACKAGE_ROOT } from '../harness/context.ts'
import { readNdjson, valueOf } from '../harness/events.ts'
import { runSync } from '../harness/process.ts'
import { CONTEXT } from '../mode/config.ts'
import { inputOf } from '../net/assertions.ts'
import { networkCases } from '../net/cases.ts'
import { egressCases } from '../net/egress.ts'
import { assertStarts, script as networkScript, serve, workspaceConfig } from '../net/kit.ts'
import { lifecycleCases } from '../net/lifecycle.ts'
import { logRoot, nodeTarget, requests, scenario } from '../net/profile.ts'

import type { ToolRow } from '../harness/events.ts'
import type { Case } from '../net/profile.ts'

const timeout = 10000
const workspace = 'ws:proj'
const transports = ['json', 'stream', 'legacy'] as const
const shared = 'shared'

function script(test: Case) {
  const plan = networkScript(test)
  const { step } = plan
  function bulk(target: string, server: string, marker: string, seen?: string[]) {
    step(
      'mcp_tool_call',
      { target, server, tool: 'bulk', arguments: {}, timeout_ms: timeout },
      (row) => assert.equal(row.status, 'completed'),
    )
    step('read', { target: 'result', path: '$RESULT_PATH', selector: ['-2'] }, (row) => {
      assert.equal(row.status, 'completed')
      const input = inputOf(row)
      assert.equal(input.target, 'result')
      const resultPath = input.path
      assert(typeof resultPath === 'string' && /^[0-9a-f]{32}$/u.test(resultPath))
      seen?.push(resultPath)
      assert(
        row.result.includes(`${marker} last`) && !row.result.includes(`${marker} first`),
        `${target}: wrong result provider`,
      )
    })
  }
  async function verify() {
    await plan.verify()
    for (const peer of test.endpoints) {
      if (peer.marker.endsWith('_denied')) continue
      assert(
        peer.receipts.every((r) => r.valid && r.auth),
        `${peer.marker}: invalid session, protocol, endpoint or credentials`,
      )
    }
  }
  return { ...plan, bulk, verify }
}

async function matrix(test: Case, target: string) {
  const plan = script(test)
  const config: Record<string, object> = {}
  const owner = target === 'global' ? 'host' : target === nodeTarget ? 'node' : 'workspace'
  const trace = path.join(test.dir, 'stdio.ndjson')
  if (target === 'global') test.host = config
  else {
    test.node = target === nodeTarget ? config : {}
    config.local = {
      ...(target === nodeTarget ? { type: 'stdio' } : {}),
      command: process.execPath,
      args: [path.join(PACKAGE_ROOT, 'src', 'servers', 'mcp.ts'), trace],
    }
  }
  for (const name of transports) {
    // oxlint-disable-next-line no-await-in-loop -- Bind each transport fixture in declaration order.
    config[name] = (await serve(test, `${owner}_${name}`, name)).config
  }
  if (target === workspace) {
    workspaceConfig(test, 'proj', config)
    plan.open('proj')
  }
  for (const server of Object.keys(config)) {
    const args = { target, server }
    const stdio = server === 'local'
    const marker = stdio ? '' : `${owner}_${server} `
    const uri = stdio ? 'memo://text' : 'memo://two'
    const describeArgs = { ...args, tool: 'echo' }
    const typeName = `${server.charAt(0).toUpperCase()}${server.slice(1)}_EchoArgs`
    const description = stdio ? 'Echo the text back' : `${owner}_${server} echo`
    let coldDescribe: string | undefined
    const describe = (row: ToolRow) => {
      assert.equal(row.status, 'completed', `${target}/${server}: ${row.result.slice(0, 350)}`)
      for (const piece of [
        '## echo',
        description,
        `type ${typeName} = {`,
        '  text: string;',
        `server: "${server}"`,
        '  tool: "echo"',
        'mcp_tool_call({',
        '"properties"',
        '"text"',
      ])
        assert(
          row.result.includes(piece),
          `${target}/${server}: describe missing ${piece}: ${row.result.slice(0, 350)}`,
        )
      return row.result
    }
    // Cold: the server is running but has not been listed in this process yet.
    // Node and workspace describe lazily; the global runtime already discovers
    // on every call.
    plan.step('mcp_tool_describe', describeArgs, (row) => {
      coldDescribe = describe(row)
    })
    // Repeating describe on the current snapshot must not walk tools/list again
    // on node or workspace; the walk counts below prove it.
    plan.step('mcp_tool_describe', describeArgs, (row) => {
      assert.equal(describe(row), coldDescribe, `${target}/${server}: repeated describe changed`)
    })
    // A normal unselected list still refreshes the catalog.
    plan.step('mcp_ls', args, [`| ${server} | echo |`])
    plan.echo(target, server, marker)
    plan.step('mcp_res_ls', args, [
      `| ${server} | resource | ${uri} |`,
      stdio ? 'memo://third' : 'memo://one',
      'memo://{name}',
    ])
    plan.step(
      'mcp_res',
      { ...args, uri, selector: ['1-2'] },
      stdio ? ['memo line 001', 'memo line 002'] : [`${marker}resource`, 'second line'],
    )
    plan.reload(target, server)
    // Reload starts a fresh process with an empty catalog: describe must walk
    // without a preceding list and answer the same document.
    plan.step('mcp_tool_describe', describeArgs, (row) => {
      assert.equal(
        describe(row),
        coldDescribe,
        `${target}/${server}: describe changed after reload`,
      )
    })
    plan.echo(target, server, marker)
  }
  if (target === workspace) plan.close('proj')
  await plan.verify()
  for (const peer of test.endpoints) {
    assertStarts(peer, 2)
    const rows = peer.receipts
    assert(
      rows.some((r) => r.method === 'resources/list' && r.page),
      `${peer.marker}: missing second page`,
    )
    assert.equal(rows.filter((r) => r.tool === 'echo').length, 2)
    if (target !== 'global') {
      assert.equal(
        rows.filter((r) => r.method === 'tools/list').length,
        3,
        `${peer.marker}: expected one walk per cold describe and unselected list`,
      )
    }
    if (peer.transport === 'stream') {
      assert(
        rows.some((r) => r.verb === 'DELETE'),
        `${peer.marker}: no DELETE on reload`,
      )
      assert.equal(rows.filter((r) => r.method === 'notifications/initialized').length, 2)
    }
  }
  if (target !== 'global') {
    const rows = readNdjson<{ direction: string; message?: { method: string } }>(trace)
    const methods = rows.filter((row) => row.direction === 'in').map((row) => row.message?.method)
    fs.writeFileSync(path.join(logRoot, test.id, 'stdio-methods.json'), JSON.stringify(methods))
    assert.equal(methods.filter((method) => method === 'initialize').length, 2)
    assert.equal(methods.filter((method) => method === 'tools/list').length, 3)
    assert.equal(methods.filter((method) => method === 'tools/call').length, 2)
  }
}

async function reject(test: Case, kind: 'implicit' | 'explicit' | 'mixed') {
  const receipt = path.join(logRoot, test.id, 'stdio-receipt')
  const args = ['-e', 'require("node:fs").appendFileSync(process.argv[1], "started\\n")', receipt]
  const command = process.execPath
  const control = await runSync(command, args, { cwd: test.dir, env: { PATH: process.env.PATH } })
  assert.equal(control.code, 0)
  assert.equal(fs.readFileSync(receipt, 'utf8'), 'started\n')
  const field = kind === 'mixed' ? 'command' : 'type'
  const transport =
    kind === 'mixed'
      ? { type: 'http', url: 'http://127.0.0.1:1/forbidden-endpoint' }
      : kind === 'explicit'
        ? { type: 'stdio' }
        : {}
  test.host.forbidden = { ...transport, command, args }
  const plan = script(test)
  plan.step('mcp_ls', { target: 'global' }, [
    '[config changed] target=global',
    'invalid configuration',
  ])
  plan.step(
    'reload',
    { target: 'global', component: 'mcp', server: 'forbidden', timeout_ms: timeout },
    (row) => {
      for (const word of ['forbidden', field, 'node:', 'ws:'])
        assert(row.result.includes(word), `${kind}: missing ${word} in reload refusal`)
      assert(
        !row.result.includes('stdio-receipt') && !row.result.includes('/forbidden-endpoint'),
        `${kind}: configuration value leaked`,
      )
    },
  )
  await plan.verify()
  assert.equal(fs.readFileSync(receipt, 'utf8'), 'started\n', `${kind}: dsh launched the command`)
}

async function faults(test: Case, target: string) {
  const owner = target === 'global' ? 'host' : target === nodeTarget ? 'node' : 'workspace'
  const good = await serve(test, `${owner}_good`, 'json')
  const rejected = await serve(test, `${owner}_denied`, 'json')
  const config = { good: good.config, denied: { ...rejected.config, headers: good.config.headers } }
  const plan = script(test)
  if (target === 'global') test.host = config
  else if (target === nodeTarget) test.node = config
  else {
    test.node = {}
    workspaceConfig(test, 'proj', config)
    plan.open('proj')
  }
  plan.step('reload', { target, component: 'mcp', server: 'denied', timeout_ms: timeout }, (row) =>
    assert.match(row.result, /unauthorized|denied access|auth_failed|authentication failed|401/iu),
  )
  plan.bulk(target, 'good', good.marker)
  plan.step(
    'mcp_tool_call',
    { target, server: 'good', tool: 'refuse', arguments: {}, timeout_ms: timeout },
    (row) => {
      assert.equal(row.status, 'completed')
      assert.deepEqual(valueOf(row), { isError: true, content: 'user input rejected' })
    },
  )
  plan.step(
    'mcp_tool_call',
    { target, server: 'good', tool: 'reject', arguments: {}, timeout_ms: timeout },
    (row) => assert.match(row.result, /upstream_error|rejected the request|32602/iu),
  )
  plan.step(
    'mcp_tool_call',
    { target, server: 'good', tool: 'stall', arguments: {}, timeout_ms: 500 },
    (row) => assert.match(row.result, /timeout|timed out/iu),
  )
  plan.echo(target, 'good', `${good.marker} `)
  plan.step(
    'mcp_tool_call',
    { target, server: 'good', tool: 'drop', arguments: {}, timeout_ms: timeout },
    (row) => assert.match(row.result, /mcp_unavailable|failed|disconn|closed|lost/iu),
  )
  plan.reload(target, 'good')
  plan.echo(target, 'good', `${good.marker} `)
  if (target === workspace) plan.close('proj')
  await plan.verify()
  assert(
    rejected.receipts.length > 0 && rejected.receipts.every((r) => !r.auth && r.verb === 'POST'),
  )
  assert.equal(good.receipts.filter((r) => r.tool === 'drop').length, 1, 'unknown outcome replayed')
  const stall = good.receipts.find((r) => r.tool === 'stall')
  assert(
    stall &&
      good.receipts.some(
        (r) =>
          r.id === stall.id && (r.event === 'aborted' || r.method === 'notifications/cancelled'),
      ),
    'no cancellation observed',
  )
}

async function isolation(test: Case) {
  const plan = script(test)
  let hostCalls = 0
  const host = await serve(test, 'host_shared', 'json', () => {
    if (++hostCalls === 2) test.disconnect?.()
  })
  const node = await serve(test, 'node_shared', 'legacy')
  const project = await serve(test, 'proj_shared', 'legacy')
  const other = await serve(test, 'other_shared', 'legacy')
  test.host[shared] = host.config
  test.node = { [shared]: node.config }
  workspaceConfig(test, 'proj', { [shared]: project.config })
  workspaceConfig(test, 'other', { [shared]: other.config })
  plan.open('proj')
  plan.open('other')
  plan.echo('global', shared, 'host_shared ')
  plan.echo(nodeTarget, shared, 'node_shared ')
  plan.echo(workspace, shared, 'proj_shared ')
  plan.echo('ws:other', shared, 'other_shared ')
  const seenResults: string[] = []
  plan.bulk(nodeTarget, shared, node.marker, seenResults)
  plan.bulk(workspace, shared, project.marker, seenResults)
  plan.step('read', { target: 'result', path: '.' }, (row) => {
    assert.equal(row.status, 'completed')
    for (const resultPath of seenResults) assert(row.result.includes(resultPath))
  })
  plan.reload(workspace, shared)
  plan.echo(workspace, shared, 'proj_shared ')
  plan.close('proj')
  plan.echo(nodeTarget, shared, 'node_shared ')
  plan.echo('ws:other', shared, 'other_shared ')
  plan.open('proj')
  plan.echo(workspace, shared, 'proj_shared ')
  plan.close('proj')
  plan.close('other')
  plan.echo('global', shared, 'host_shared ')
  plan.step(
    'mcp_tool_call',
    {
      target: nodeTarget,
      server: shared,
      tool: 'echo',
      arguments: { text: 'hi' },
      timeout_ms: timeout,
    },
    (row) => {
      assert.match(
        row.result,
        /offline|unavailable|not connected|disconnected|node.*not.found|no.*node/iu,
      )
      assert(!row.result.includes('host_shared'))
    },
    1200,
  )
  plan.echo('global', shared, 'host_shared ')
  await plan.verify()
  assert.equal(hostCalls, 3)
  assertStarts(host, 1)
  assertStarts(node, 1)
  assertStarts(project, 3)
  assertStarts(other, 1)
}

async function idle(test: Case) {
  const plan = script(test)
  const project = await serve(test, 'proj_idle', 'legacy')
  const fresh = await serve(test, 'proj_pending', 'json')
  const current = { [shared]: project.config }
  const resident = await serve(test, 'node_resident', 'legacy', () => {
    workspaceConfig(test, 'proj', { ...current, fresh: fresh.config })
  })
  test.node = { [shared]: resident.config }
  test.idleMs = 500
  workspaceConfig(test, 'proj', current)
  plan.open('proj')
  plan.echo(workspace, shared, 'proj_idle ')
  plan.echo(nodeTarget, shared, 'node_resident ', 1100)
  plan.step('ws_stat', { target: workspace }, ['mcp added: fresh'], 1600)
  plan.step(
    'mcp_tool_call',
    {
      target: workspace,
      server: shared,
      tool: 'echo',
      arguments: { text: 'hi' },
      timeout_ms: timeout,
    },
    (row) => {
      assert.match(row.result, /idle_stopped|stopped.*idle/iu)
      assert(!row.result.includes('proj_idle echo:'))
    },
  )
  plan.reload(workspace, shared)
  plan.echo(workspace, shared, 'proj_idle ')
  plan.close('proj')
  await plan.verify()
  assert(requests(test.id).some((notes) => notes.some((note) => note.includes('mcp added: fresh'))))
  assertStarts(project, 2)
  assertStarts(resident, 1)
  assert.equal(project.receipts.filter((r) => r.tool === 'echo').length, 2)
  assert.equal(fresh.receipts.length, 0)
}

async function discover(test: Case) {
  test.node = {}
  const fresh = await serve(test, 'fresh_project', 'json')
  let probes = 0
  let beforeReload: number | undefined
  const base = await serve(test, 'existing_project', 'legacy', () => {
    probes++
    if (probes === 1) workspaceConfig(test, 'proj', { base: base.config, fresh: fresh.config })
    if (probes === 3) beforeReload = fresh.receipts.length
  })
  workspaceConfig(test, 'proj', { base: base.config })
  const plan = script(test)
  plan.open('proj')
  plan.echo(workspace, 'base', 'existing_project ')
  plan.echo(workspace, 'base', 'existing_project ', 1200)
  const hint = ['[config changed] target=ws:proj', 'mcp added: fresh', 'To apply: reload ']
  plan.step('ws_stat', { target: workspace }, hint)
  plan.step('mcp_ls', { target: workspace }, (row) => {
    assert.equal(row.status, 'completed')
    assert([...hint, '| base | echo |'].every((piece) => row.result.includes(piece)))
    assert(!row.result.includes('| fresh | echo |'))
  })
  plan.step(
    'mcp_tool_call',
    {
      target: workspace,
      server: 'fresh',
      tool: 'echo',
      arguments: { text: 'hi' },
      timeout_ms: timeout,
    },
    (row) => {
      assert.match(
        row.result,
        /not running|not configured|not found|unknown|mcp_stopped|mcp_unavailable/iu,
      )
      assert(!row.result.includes('fresh_project'))
    },
  )
  plan.echo(workspace, 'base', 'existing_project ')
  plan.reload(workspace, 'fresh')
  plan.echo(workspace, 'fresh', 'fresh_project ')
  plan.echo(workspace, 'base', 'existing_project ')
  for (const tool of ['ws_stat', 'mcp_ls'])
    plan.step(tool, { target: workspace }, (row) => {
      assert.equal(row.status, 'completed')
      assert(row.result.includes('fresh') && !row.result.includes('[config changed]'))
    })
  plan.close('proj')
  await plan.verify()
  assert.equal(beforeReload, 0, 'unapplied server received traffic')
  assertStarts(base, 1)
  assertStarts(fresh, 1)
  const user = requests(test.id)
  assert(!user[0].join('').includes('fresh'))
  const ambient = user[3].filter((s) => s.includes('[config changed]'))
  assert.equal(ambient.length, 1, 'missing or duplicate change in provider input before status')
  assert(hint.every((s) => ambient[0].includes(s)))
  assert(!ambient[0].includes(fresh.config.url) && !ambient[0].includes(fresh.variable))
}

const cases: Record<string, (test: Case) => Promise<void>> = {
  global: (test) => matrix(test, 'global'),
  node: (test) => matrix(test, nodeTarget),
  workspace: (test) => matrix(test, workspace),
  discovery: discover,
  isolation,
  idle,
  faults: (test) => faults(test, 'global'),
  'node-faults': (test) => faults(test, nodeTarget),
  'workspace-faults': (test) => faults(test, workspace),
  implicit: (test) => reject(test, 'implicit'),
  explicit: (test) => reject(test, 'explicit'),
  mixed: (test) => reject(test, 'mixed'),
  ...networkCases,
  ...egressCases,
  ...lifecycleCases,
}
const selected = process.argv.length > 2 ? process.argv.slice(2) : Object.keys(cases)
console.log(`MCP transport evidence: ${logRoot}`)
try {
  fs.mkdirSync(logRoot, { recursive: true })
  for (const id of selected) {
    assert(Object.hasOwn(cases, id), `choose: ${Object.keys(cases).join(', ')}`)
    const test = scenario(id)
    try {
      // oxlint-disable-next-line no-await-in-loop -- Cases share fixed loopback ports and fixture files; run one at a time.
      await cases[id](test)
      console.log(`${id}: passed`)
    } finally {
      for (const peer of test.endpoints) peer.close()
    }
  }
} finally {
  fs.rmSync(CONTEXT.runRoot, { recursive: true, force: true })
}
