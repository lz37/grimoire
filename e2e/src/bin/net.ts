import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

import { PACKAGE_ROOT } from '../harness/context.ts'
import { readNdjson, valueOf } from '../harness/events.ts'
import { runSync } from '../harness/process.ts'
import { CONTEXT } from '../mode/config.ts'
import { endpoint } from '../net/endpoint.ts'
import { execute, logRoot, nodeTarget, requests, scenario } from '../net/profile.ts'

import type { ToolRow } from '../harness/events.ts'
import type { Endpoint, Transport } from '../net/endpoint.ts'
import type { Case } from '../net/profile.ts'

const timeout = 10000
const workspace = 'ws:proj'
const transports = ['json', 'stream', 'legacy'] as const
const shared = 'shared'

type Check = (row: ToolRow) => void
function script(test: Case) {
  const checks: Check[] = []
  function step(
    tool: string,
    args: Record<string, unknown>,
    check: Check | string[],
    delay_ms?: number,
  ) {
    test.steps.push({ tool, args, delay_ms })
    checks.push(
      typeof check === 'function'
        ? check
        : (row) => {
            assert.equal(
              row.status,
              'completed',
              `${tool} ${JSON.stringify(args)}: ${row.result.slice(0, 250)}`,
            )
            for (const piece of check)
              assert(
                row.result.includes(piece),
                `${tool} ${JSON.stringify(args)} missing ${piece}: ${row.result.slice(0, 250)}`,
              )
          },
    )
  }
  function echo(target: string, server: string, marker: string, delay?: number) {
    step(
      'mcp_tool_call',
      { target, server, tool: 'echo', arguments: { text: 'hi' }, timeout },
      [`${marker}echo: hi`],
      delay,
    )
  }
  function reload(target: string, server: string) {
    const state = target === 'global' ? 'restarted running' : 'running'
    step('mcp_reload', { target, server, timeout }, [`${server}: ${state}`])
  }
  function open(name: string) {
    step('ws_open', { target: nodeTarget, path: path.join(test.dir, name), name }, [
      `node=net-node workspace=${name}`,
      'lifecycle=open',
    ])
  }
  function close(name: string) {
    step('ws_close', { target: `ws:${name}`, timeout }, (row) => {
      assert.equal(row.status, 'completed')
      assert.match(row.result, /clos(?:e|ed)|released/iu)
    })
  }
  function bulk(target: string, server: string, marker: string, wrong?: string) {
    step('mcp_tool_call', { target, server, tool: 'bulk', arguments: {}, timeout }, (row) =>
      assert.equal(row.status, 'completed'),
    )
    const args = { id: '$RESULT_ID', selector: ['-2'] }
    step('result_read', { target: '$RESULT_TARGET', ...args }, (row) => {
      assert.equal(row.status, 'completed')
      assert(
        row.input &&
          typeof row.input === 'object' &&
          'target' in row.input &&
          row.input.target === target,
      )
      assert(
        row.result.includes(`${marker} last`) && !row.result.includes(`${marker} first`),
        `${target}: wrong result provider`,
      )
    })
    if (wrong)
      step('result_read', { target: wrong, ...args }, (row) => {
        assert(!row.result.includes(`${marker} last`))
        assert.match(
          row.result,
          /not.found|not.available|expired|unknown|not.exist|no.such|denied|invalid|not.owned|missing|unavailable|not.accessible/iu,
        )
      })
  }
  async function verify() {
    const rows = await execute(test)
    for (const [i, check] of checks.entries()) check(rows[i])
    for (const peer of test.endpoints) {
      if (peer.marker.endsWith('_denied')) continue
      assert(
        peer.receipts.every((r) => r.valid && r.auth),
        `${peer.marker}: invalid session, protocol, endpoint or credentials`,
      )
    }
  }
  return { step, echo, reload, open, close, bulk, verify }
}

async function serve(test: Case, marker: string, transport: Transport, onEcho?: () => void) {
  const peer = await endpoint(
    path.join(logRoot, test.id, 'requests.ndjson'),
    marker,
    transport,
    onEcho,
  )
  test.endpoints.push(peer)
  return peer
}

function workspaceConfig(test: Case, name: string, mcpServers: Record<string, unknown>) {
  const root = path.join(test.dir, name)
  fs.mkdirSync(root, { recursive: true })
  const file = path.join(root, '.mcp.json')
  fs.writeFileSync(`${file}.new`, JSON.stringify({ mcpServers }))
  fs.renameSync(`${file}.new`, file)
}

function assertStarts(peer: Endpoint, expected: number) {
  const method = peer.transport === 'json' ? 'server/discover' : 'initialize'
  assert.equal(
    peer.receipts.filter((r) => r.method === method).length,
    expected,
    `${peer.marker}: ${method}`,
  )
  if (peer.transport === 'legacy') {
    assert.equal(
      peer.receipts.filter((r) => r.event === 'endpoint').length,
      expected,
      `${peer.marker}: SSE opened`,
    )
    assert.equal(
      peer.receipts.filter((r) => r.event === 'closed').length,
      expected,
      `${peer.marker}: SSE released`,
    )
  }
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
  for (const name of transports) config[name] = (await serve(test, `${owner}_${name}`, name)).config
  if (target === workspace) {
    workspaceConfig(test, 'proj', config)
    plan.open('proj')
  }
  for (const server of Object.keys(config)) {
    const args = { target, server }
    const stdio = server === 'local'
    const marker = stdio ? '' : `${owner}_${server} `
    const uri = stdio ? 'memo://text' : 'memo://two'
    plan.step('mcp_ls', args, [`| ${server} | echo |`])
    plan.step('mcp_tool_describe', { ...args, tool: 'echo' }, ['## echo', '"properties"', '"text"'])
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
  plan.step('mcp_reload', { target: 'global', server: 'forbidden', timeout }, (row) => {
    for (const word of ['forbidden', field, 'node:', 'ws:'])
      assert(row.result.includes(word), `${kind}: missing ${word} in reload refusal`)
    assert(
      !row.result.includes('stdio-receipt') && !row.result.includes('/forbidden-endpoint'),
      `${kind}: configuration value leaked`,
    )
  })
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
  plan.step('mcp_reload', { target, server: 'denied', timeout }, (row) =>
    assert.match(row.result, /unauthorized|denied access|auth_failed|authentication failed|401/iu),
  )
  plan.bulk(target, 'good', good.marker)
  plan.step(
    'mcp_tool_call',
    { target, server: 'good', tool: 'refuse', arguments: {}, timeout },
    (row) => {
      assert.equal(row.status, 'completed')
      assert.deepEqual(valueOf(row), { isError: true, content: 'user input rejected' })
    },
  )
  plan.step(
    'mcp_tool_call',
    { target, server: 'good', tool: 'reject', arguments: {}, timeout },
    (row) => assert.match(row.result, /upstream_error|rejected the request|32602/iu),
  )
  plan.step(
    'mcp_tool_call',
    { target, server: 'good', tool: 'stall', arguments: {}, timeout: 500 },
    (row) => assert.match(row.result, /timeout|timed out/iu),
  )
  plan.echo(target, 'good', `${good.marker} `)
  plan.step(
    'mcp_tool_call',
    { target, server: 'good', tool: 'drop', arguments: {}, timeout },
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
  plan.bulk(nodeTarget, shared, node.marker, 'global')
  plan.bulk(workspace, shared, project.marker, 'ws:other')
  plan.step('result_ls', { target: 'ws:other' }, (row) => {
    assert.match(row.result, /no results|no stored results|0 results/iu)
  })
  plan.step('result_ls', { target: workspace }, (row) => {
    assert.match(row.result, /\b[0-9a-z]+-[0-9a-z]+\b/u)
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
    { target: nodeTarget, server: shared, tool: 'echo', arguments: { text: 'hi' }, timeout },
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
    { target: workspace, server: shared, tool: 'echo', arguments: { text: 'hi' }, timeout },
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
  const hint = ['[config changed] target=ws:proj', 'mcp added: fresh', 'mcp_reload']
  plan.step('ws_stat', { target: workspace }, hint)
  plan.step('mcp_ls', { target: workspace }, (row) => {
    assert.equal(row.status, 'completed')
    assert([...hint, '| base | echo |'].every((piece) => row.result.includes(piece)))
    assert(!row.result.includes('| fresh | echo |'))
  })
  plan.step(
    'mcp_tool_call',
    { target: workspace, server: 'fresh', tool: 'echo', arguments: { text: 'hi' }, timeout },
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
}
const selected = process.argv.length > 2 ? process.argv.slice(2) : Object.keys(cases)
console.log(`MCP transport evidence: ${logRoot}`)
try {
  fs.mkdirSync(logRoot, { recursive: true })
  for (const id of selected) {
    assert(Object.hasOwn(cases, id), `choose: ${Object.keys(cases).join(', ')}`)
    const test = scenario(id)
    try {
      await cases[id](test)
      console.log(`${id}: passed`)
    } finally {
      for (const peer of test.endpoints) peer.close()
    }
  }
} finally {
  fs.rmSync(CONTEXT.runRoot, { recursive: true, force: true })
}
