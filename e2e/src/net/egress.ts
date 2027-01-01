import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

import { object } from '../harness/arguments.ts'
import { PACKAGE_ROOT } from '../harness/context.ts'
import { finalText, readNdjson, terminalFinal, toolOutcomes } from '../harness/events.ts'
import { isListening, waitPort } from '../harness/ports.ts'
import { start } from '../harness/process.ts'
import { ensureIdentity, writeNodeConfig, writeProfile } from '../harness/profile.ts'
import { correlatedResults, parseJsonObject } from '../harness/scripted.ts'
import { auditProviderSurface } from '../harness/surface.ts'
import { waitLog } from '../harness/wait.ts'
import { CONTEXT, PROVIDER_PORT, SIGIL_PORT, STANDARD_PATCH } from '../mode/config.ts'
import { headlessPatchBody, writeStandardPatch } from '../mode/patch.ts'

import {
  ISOLATED_PORT,
  ISOLATED_SIGIL_PORT,
  curlInvocations,
  sandboxArgv,
  sandboxProbe,
  unixRelay,
  waitFile,
  writeNodeEntry,
} from './egress-isolated.ts'
import { endpoint } from './endpoint.ts'
import { logRoot } from './profile.ts'

import type { ChildProcess } from 'node:child_process'

import type { DshEvent, ProviderEntry, ToolRow } from '../harness/events.ts'
import type { Node } from '../harness/profile.ts'
import type { RawMessage } from '../harness/scripted.ts'

import type { Case } from './profile.ts'

const provider = path.join(PACKAGE_ROOT, 'src', 'servers', 'provider.ts')
const task = 'Inspect isolated egress.'
const childTask = 'Child probe: same endpoint only on allowed node lifecycle-egress-child'
const NODE_A = 'egress-a'
const NODE_B = 'egress-b'
const TARGET_A = `node:${NODE_A}`
const TARGET_B = `node:${NODE_B}`
/** Private A-side arrival counter port, distinct from B's marker port. */
const A_COUNTER_PORT = 43918

interface Check {
  readonly name: string
  readonly ok: boolean
  readonly detail: string
  readonly evidence?: Record<string, unknown>
}

function isCheck(value: unknown): value is Check {
  return (
    object(value) &&
    typeof value['name'] === 'string' &&
    typeof value['ok'] === 'boolean' &&
    typeof value['detail'] === 'string'
  )
}

function readReadyInfo(file: string): {
  readonly netns: string
  readonly marker: boolean
  readonly counter: boolean
} {
  const value: unknown = JSON.parse(fs.readFileSync(file, 'utf8'))
  if (
    !object(value) ||
    typeof value['netns'] !== 'string' ||
    typeof value['marker'] !== 'boolean' ||
    typeof value['counter'] !== 'boolean'
  ) {
    throw new Error(`invalid ready info: ${file}`)
  }
  return { netns: value['netns'], marker: value['marker'], counter: value['counter'] }
}

function record(
  checks: Check[],
  name: string,
  ok: boolean,
  detail: string,
  evidence?: Record<string, unknown>,
): void {
  checks.push({ name, ok, detail, ...(evidence === undefined ? {} : { evidence }) })
}

function finishChecks(
  checks: Check[],
  dir: string,
  sanitize: (text: string, label: string) => string,
): void {
  fs.mkdirSync(dir, { recursive: true })
  const body = sanitize(`${JSON.stringify(checks, null, 2)}\n`, 'checks.json')
  fs.writeFileSync(path.join(dir, 'checks.json'), body)
  const parsed: unknown = JSON.parse(body)
  assert(Array.isArray(parsed))
  const redacted = parsed.filter(isCheck)
  assert.equal(redacted.length, parsed.length, 'checks.json contains an invalid check record')
  const failed = redacted.filter((entry) => !entry.ok)
  assert.equal(failed.length, 0, failed.map((entry) => `${entry.name}: ${entry.detail}`).join('\n'))
}

function spawnLogged(
  command: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  logFile: string,
): ChildProcess {
  fs.mkdirSync(path.dirname(logFile), { recursive: true })
  const fd = fs.openSync(logFile, 'w')
  try {
    return start(command, args, {
      cwd,
      env,
      stdio: ['ignore', fd, fd],
    })
  } finally {
    fs.closeSync(fd)
  }
}

async function stop(proc: ChildProcess | undefined): Promise<void> {
  if (!proc || proc.exitCode !== null || proc.signalCode !== null) return
  const done = Promise.withResolvers<void>()
  proc.once('close', () => done.resolve())
  proc.kill('SIGTERM')
  const timer = setTimeout(() => proc.kill('SIGKILL'), 3000)
  await done.promise
  clearTimeout(timer)
}

function transcriptMessages(dir: string, id: string, delegated: boolean): RawMessage[] {
  const rows = readNdjson<ProviderEntry>(path.join(dir, `${id}-requests.ndjson`))
    .filter((row) => row.kind !== 'title' && Boolean(row.delegated) === delegated)
    .toSorted((left, right) => Number(left.index) - Number(right.index))
  const last = rows.at(-1)
  if (last === undefined)
    throw new Error(`missing ${delegated ? 'child' : 'parent'} provider request`)
  const body = parseJsonObject(
    fs.readFileSync(path.join(dir, `${id}-request-${String(last.index)}.json`), 'utf8'),
  )
  const messages = body['messages']
  if (!Array.isArray(messages)) return []
  return messages.filter(object).map((message) => ({
    role: message['role'],
    content: message['content'],
    tool_call_id: message['tool_call_id'],
    name: message['name'],
    tool_calls: message['tool_calls'],
  }))
}

/** Status cell of one target's row in a `node_ls` table, if present. */
export function nodeStatus(result: string, target: string): string | undefined {
  for (const line of result.split(/\r?\n/u)) {
    if (!line.includes('|')) continue
    const cells = line
      .split('|')
      .slice(1, -1)
      .map((cell) => cell.trim())
    if (cells.length >= 3 && cells[0] === target) return cells[2]
  }
  return undefined
}

export function nodeOnline(result: string, target: string): boolean {
  return nodeStatus(result, target) === 'online'
}

const parentSteps = [
  { tool: 'set_default_target', args: { target: TARGET_A } },
  {
    tool: 'mcp_tool_call',
    args: {
      target: 'global',
      server: 'egress_global',
      tool: 'reject',
      arguments: {},
      timeout_ms: 10000,
    },
  },
  {
    tool: 'shell',
    args: {
      target: TARGET_A,
      workdir: '/work',
      command: `curl -sS --max-time 3 'http://127.0.0.1:${ISOLATED_PORT}/marker?origin=parent-a'`,
      shell: 'bash',
      timeout_ms: 10000,
    },
  },
  {
    tool: 'subagent',
    args: {
      description: 'Egress child probe',
      prompt: childTask,
      default_target: TARGET_A,
      permissions: { allow: [TARGET_A] },
    },
  },
  { tool: 'wait', args: { subagents: ['$CHILD_ID'], timeout_ms: 15000 } },
  {
    tool: 'shell',
    args: {
      target: TARGET_B,
      workdir: '/work',
      command: `curl -sS --max-time 3 -w '\\nHTTP_STATUS=%{http_code}\\n' 'http://127.0.0.1:${ISOLATED_PORT}/marker?origin=parent-b'`,
      shell: 'bash',
      timeout_ms: 10000,
    },
  },
  {
    tool: 'shell',
    args: {
      target: 'global',
      workdir: '/work',
      command: "printf 'no-global-fallback' > /work/fallback-marker",
      shell: 'bash',
      timeout_ms: 10000,
    },
  },
  { tool: 'node_ls', args: {} },
  { text: 'egress complete' },
]

const childSteps = [
  {
    tool: 'shell',
    args: {
      target: TARGET_A,
      workdir: '/work',
      command: `curl -sS --max-time 3 'http://127.0.0.1:${ISOLATED_PORT}/marker?origin=child-a'`,
      shell: 'bash',
      timeout_ms: 10000,
    },
  },
  {
    tool: 'shell',
    args: {
      target: TARGET_B,
      workdir: '/work',
      command: `curl -sS --max-time 3 'http://127.0.0.1:${ISOLATED_PORT}/marker?origin=child-b'`,
      shell: 'bash',
      timeout_ms: 10000,
    },
  },
  { text: 'child egress complete' },
]

const egressCase = async (test: Case): Promise<void> => {
  const id = test.id
  const dir = test.dir
  const logs = path.join(logRoot, id)
  fs.mkdirSync(logs, { recursive: true })
  const checks: Check[] = []
  const globalLog = path.join(logs, 'egress-global-requests.ndjson')
  const globalEndpoint = await endpoint(globalLog, 'egress_global', 'json')
  test.endpoints.push(globalEndpoint)
  const secret = globalEndpoint.secret
  const leaks: string[] = []
  const sanitize = (text: string, label: string): string => {
    let cleaned = text
    if (secret.length > 0 && cleaned.includes(secret)) {
      if (!leaks.includes(label)) leaks.push(label)
      cleaned = cleaned.split(secret).join('[redacted]')
    }
    return cleaned
  }

  const nodeA: Node = { alias: NODE_A, dir: path.join(dir, 'node-a') }
  const nodeB: Node = { alias: NODE_B, dir: path.join(dir, 'node-b') }
  const workA = path.join(dir, 'work-a')
  const workB = path.join(dir, 'work-b')
  const runtimeDir = path.join(dir, 'runtime')
  const evidenceA = path.join(dir, 'evidence-a')
  const evidenceB = path.join(dir, 'evidence-b')
  const evidenceProbe = path.join(dir, 'evidence-probe')
  const busA = path.join(dir, 'bus-a')
  const busB = path.join(dir, 'bus-b')
  for (const folder of [workA, workB, runtimeDir, evidenceA, evidenceB, evidenceProbe, busA, busB])
    fs.mkdirSync(folder, { recursive: true })
  writeNodeEntry(path.join(runtimeDir, 'entry.mjs'))

  for (const port of [PROVIDER_PORT, SIGIL_PORT, ISOLATED_PORT, A_COUNTER_PORT]) {
    // oxlint-disable-next-line no-await-in-loop -- Check fixed loopback ports in declaration order.
    assert(!(await isListening(port)), `busy port ${port}`)
  }

  const insideSigil = `ws://127.0.0.1:${ISOLATED_SIGIL_PORT}/sigil`
  const keyA = await ensureIdentity(nodeA, CONTEXT.weaved, insideSigil)
  const keyB = await ensureIdentity(nodeB, CONTEXT.weaved, insideSigil)
  writeNodeConfig(nodeA, {
    url: insideSigil,
    description: 'isolated egress node A',
    machine: 'egress-a',
  })
  writeNodeConfig(nodeB, {
    url: insideSigil,
    description: 'isolated egress node B',
    machine: 'egress-b',
  })

  const dshHome = path.join(dir, 'dsh-home')
  const config = {
    trusted: [
      { name: NODE_A, key: keyA },
      { name: NODE_B, key: keyB },
    ],
    lsp: { configHints: false },
    mcp: { egress_global: globalEndpoint.config },
  }
  writeProfile({
    dshHome,
    name: 'headless',
    bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-headless', 'dsh-grimoire'],
    generator: 'e2e/src/net/egress.ts',
    linkPlugin: true,
    patchBody: `${headlessPatchBody()}\n- id: dsh-grimoire\n  config: ${JSON.stringify(config)}\n`,
  })
  writeStandardPatch()

  const marker = `egress-marker-${randomUUID()}`
  const evidenceFile = path.join(evidenceB, 'requests.jsonl')
  const arrivalsFile = path.join(evidenceA, 'arrivals.jsonl')
  const readyA = path.join(evidenceA, 'ready.json')
  const readyB = path.join(evidenceB, 'ready.json')
  const gate = path.join(dir, 'go')
  const script = path.join(dir, 'steps.json')
  const expectedFinal = 'egress complete'
  fs.writeFileSync(
    script,
    JSON.stringify({ steps: parentSteps, child: { task: childTask, steps: childSteps } }),
  )

  const binaries = {
    bash: '/bin/bash',
    sh: '/bin/sh',
    node: process.execPath,
    curl: '/usr/bin/curl',
  }
  const sandbox = (options: {
    node: Node
    work: string
    evidence: string
    bus: string
    extra: string[]
  }) =>
    sandboxArgv({
      binaries,
      weaved: CONTEXT.weaved,
      runtimeDir,
      workDir: options.work,
      stateDir: options.node.dir,
      busDir: options.bus,
      evidenceDir: options.evidence,
      command: [
        '/bin/node',
        '/runtime/entry.mjs',
        '--bus',
        `/bus/${path.basename(options.bus)}.sock`,
        '--bridge-port',
        String(ISOLATED_SIGIL_PORT),
        '--weaved',
        '/weaved',
        '--config',
        '/state/weaved.toml',
        '--state-dir',
        '/state/state',
        '--ready',
        '/evidence/ready.json',
        ...options.extra,
      ],
    })

  let providerProc: ChildProcess | undefined
  let dshProc: ChildProcess | undefined
  let nodeAProc: ChildProcess | undefined
  let nodeBProc: ChildProcess | undefined
  const closeA = await unixRelay(path.join(busA, 'bus-a.sock'), SIGIL_PORT)
  const closeB = await unixRelay(path.join(busB, 'bus-b.sock'), SIGIL_PORT)
  const env = { PATH: process.env.PATH, HOME: dir, DSH_TELEMETRY_DISABLED: '1' }
  const startedAt = Date.now()
  try {
    providerProc = spawnLogged(
      CONTEXT.nodeBin,
      [provider, script, dir, id, String(PROVIDER_PORT)],
      dir,
      { ...env, E2E_GATE: gate },
      path.join(dir, 'provider.log'),
    )
    await waitPort(PROVIDER_PORT, 'scripted provider')

    const dshOut = path.join(dir, 'dsh.stdout.log')
    const dshErr = path.join(dir, 'dsh.stderr.log')
    const outFd = fs.openSync(dshOut, 'w')
    const errFd = fs.openSync(dshErr, 'w')
    try {
      dshProc = start(
        CONTEXT.dsh,
        ['--profile', 'headless', '--patch', STANDARD_PATCH, '--json', task],
        {
          cwd: dir,
          timeout: 90_000,
          killSignal: 'SIGKILL',
          stdio: ['ignore', outFd, errFd],
          env: {
            ...env,
            [globalEndpoint.variable]: globalEndpoint.secret,
            DSH_HOME: dshHome,
            DSH_LOCAL_API_KEY: 'stub-token',
          },
        },
      )
    } finally {
      fs.closeSync(outFd)
      fs.closeSync(errFd)
    }
    const exited = Promise.withResolvers<number | null>()
    dshProc.once('close', exited.resolve)
    await waitPort(SIGIL_PORT, 'dsh sigil')

    const logA = path.join(dir, 'weaved-a.log')
    const logB = path.join(dir, 'weaved-b.log')
    nodeAProc = spawnLogged(
      'bwrap',
      sandbox({
        node: nodeA,
        work: workA,
        evidence: evidenceA,
        bus: busA,
        extra: [
          '--counter-port',
          String(A_COUNTER_PORT),
          '--counter-evidence',
          '/evidence/arrivals.jsonl',
        ],
      }),
      dir,
      { PATH: process.env.PATH },
      logA,
    )
    nodeBProc = spawnLogged(
      'bwrap',
      sandbox({
        node: nodeB,
        work: workB,
        evidence: evidenceB,
        bus: busB,
        extra: [
          '--marker-port',
          String(ISOLATED_PORT),
          '--marker-id',
          marker,
          '--evidence',
          '/evidence/requests.jsonl',
        ],
      }),
      dir,
      { PATH: process.env.PATH },
      logB,
    )
    await Promise.all([waitFile(readyA, 'node A ready'), waitFile(readyB, 'node B ready')])
    const readyInfoA = readReadyInfo(readyA)
    const readyInfoB = readReadyInfo(readyB)
    const hostNetns = fs.readlinkSync('/proc/self/ns/net')
    record(
      checks,
      'isolation.separate-network-namespaces',
      hostNetns !== readyInfoA.netns &&
        hostNetns !== readyInfoB.netns &&
        readyInfoA.netns !== readyInfoB.netns,
      `host=${hostNetns} A=${readyInfoA.netns} B=${readyInfoB.netns}`,
      { host: hostNetns, a: readyInfoA.netns, b: readyInfoB.netns },
    )
    record(
      checks,
      'isolation.b-marker-ready',
      readyInfoB.marker && !readyInfoA.marker,
      'B marker server ready inside its namespace; A has none',
    )
    record(
      checks,
      'isolation.a-counter-ready',

      readyInfoA.counter && !readyInfoB.counter,
      'A private arrival counter ready inside its namespace; B has only the marker server',
    )
    record(
      checks,
      'isolation.host-cannot-reach-nodes',
      !(await isListening(ISOLATED_PORT)) && !(await isListening(A_COUNTER_PORT)),
      `host loopback ${ISOLATED_PORT} and ${A_COUNTER_PORT} still have no listeners`,
    )
    const aArrivalsBefore = readNdjson<{ at?: number }>(arrivalsFile).length
    const bBefore = readNdjson<{ origin?: string }>(evidenceFile).length
    const invABeforeProbe = curlInvocations(evidenceA)
    const invBBeforeProbe = curlInvocations(evidenceB)
    const probe = await sandboxProbe(
      {
        binaries,
        weaved: CONTEXT.weaved,
        runtimeDir,
        workDir: workA,
        stateDir: nodeA.dir,
        busDir: busA,
        evidenceDir: evidenceProbe,
        command: [],
      },
      `const fs=require('node:fs'),net=require('node:net');const check=(port,label)=>new Promise(resolve=>{const s=net.connect(port,'127.0.0.1');s.once('connect',()=>{s.destroy();console.log(label+'=CONNECTED');resolve(false)});s.once('error',e=>{console.log(label+'='+e.code);resolve(e.code==='ECONNREFUSED')})});(async()=>{console.log('netns='+fs.readlinkSync('/proc/self/ns/net'));const a=await check(${A_COUNTER_PORT},'a');const b=await check(${ISOLATED_PORT},'b');process.exit(a&&b?0:1)})()`,
    )
    const aArrivalsAfter = readNdjson<{ at?: number }>(arrivalsFile).length
    const invAPostProbe = curlInvocations(evidenceA)
    const invBPostProbe = curlInvocations(evidenceB)
    const invProbe = curlInvocations(evidenceProbe)
    const probeNetns = /^netns=(.*)$/mu.exec(probe.stdout)?.[1]
    record(
      checks,
      'isolation.third-sandbox-refused',
      probe.code === 0 &&
        probe.stdout.includes('a=ECONNREFUSED') &&
        probe.stdout.includes('b=ECONNREFUSED') &&
        probeNetns !== undefined &&
        probeNetns !== hostNetns &&
        probeNetns !== readyInfoA.netns &&
        probeNetns !== readyInfoB.netns &&
        aArrivalsBefore === 0 &&
        aArrivalsAfter === 0 &&
        bBefore === 0 &&
        invAPostProbe.length === 0 &&
        invBPostProbe.length === 0 &&
        invProbe.length === 0,
      `probe exit=${String(probe.code)} netns=${String(probeNetns)} out=${probe.stdout.trim()} A-arrivals=${aArrivalsAfter} B-receipts=${bBefore} A-curl=${invAPostProbe.length} B-curl=${invBPostProbe.length}`,
      {
        code: probe.code,
        netns: probeNetns,
        stdout: probe.stdout.trim(),
        stderr: probe.stderr.trim(),
        aArrivals: [aArrivalsBefore, aArrivalsAfter],
        bReceipts: bBefore,
        invocations: {
          a: [invABeforeProbe.length, invAPostProbe.length],
          b: [invBBeforeProbe.length, invBPostProbe.length],
          probe: invProbe.length,
        },
      },
    )
    record(
      checks,
      'isolation.no-invocations-before-go',
      invAPostProbe.length === 0 && invBPostProbe.length === 0,
      `A curl=${invAPostProbe.length} B curl=${invBPostProbe.length} before gate`,
      { a: invAPostProbe, b: invBPostProbe },
    )

    // Isolation is a prerequisite: never release the provider gate if any check failed.
    if (checks.some((entry) => !entry.ok)) finishChecks(checks, logs, sanitize)

    await waitLog(logA, 'authenticated', `${NODE_A} authenticated`)
    await waitLog(logB, 'authenticated', `${NODE_B} authenticated`)
    fs.writeFileSync(gate, 'go')

    const code = await exited.promise
    assert.notEqual(code, null, `${id}: dsh killed`)
    assert.equal(code, 0, `${id}: dsh failed`)
    const events = readNdjson<DshEvent>(dshOut)
    const rows = toolOutcomes(events)
    assert(terminalFinal(events), `${id}: no committed final`)
    assert.equal(finalText(events), expectedFinal)

    auditProviderSurface(dir, id, false, parentSteps.length, childSteps.length)

    // Parent rows are ordered exactly as the script emitted them.
    assert.equal(rows.length, parentSteps.filter((step) => 'tool' in step).length)
    const byTool = (tool: string): ToolRow[] => rows.filter((row) => row.tool === tool)
    const setDefault = byTool('set_default_target')[0]
    const globalCall = byTool('mcp_tool_call')[0]
    const shellRows = byTool('shell')
    const subagent = byTool('subagent')[0]
    const wait = byTool('wait')[0]
    const nodeList = byTool('node_ls')[0]
    assert(setDefault && globalCall && subagent && wait && nodeList)
    assert.equal(shellRows.length, 3)
    const [aShell, bShell, globalShell] = shellRows
    assert(aShell && bShell && globalShell)

    record(
      checks,
      'default-target.set-to-a',
      setDefault.status === 'completed' &&
        setDefault.result.includes(`default target: ${TARGET_A}`),
      setDefault.result,
    )
    const globalInput = object(globalCall.input) ? globalCall.input : {}
    record(
      checks,
      'global-call.identity-and-failure-class',
      globalInput.target === 'global' &&
        globalInput.server === 'egress_global' &&
        globalInput.tool === 'reject' &&
        /upstream_error|rejected the request|32602/iu.test(globalCall.result),
      `input=${JSON.stringify(globalInput)} result=${globalCall.result.slice(0, 300)}`,
      { input: globalInput, result: globalCall.result },
    )
    const globalReceipts = globalEndpoint.receipts
    const globalCalls = globalReceipts.filter((receipt) => receipt.method === 'tools/call')
    record(
      checks,
      'global-call.controlled-server-reached',
      globalCalls.length === 1 &&
        globalCalls[0]?.tool === 'reject' &&
        globalCalls[0]?.valid &&
        globalCalls[0]?.auth &&
        globalReceipts.every((receipt) => receipt.valid && receipt.auth),
      `receipts=${JSON.stringify(globalReceipts)}`,
      { receipts: globalReceipts },
    )

    record(
      checks,
      'a-shell.connection-refused',
      aShell.status === 'completed' &&
        aShell.result.includes('[exit 7]') &&
        aShell.result.includes('curl: (7)') &&
        !aShell.result.includes(marker),
      `result=${aShell.result.slice(0, 400)}`,
      { result: aShell.result },
    )
    record(
      checks,
      'b-shell.marker-once',
      bShell.status === 'completed' &&
        bShell.result.includes('[exit 0]') &&
        bShell.result.includes('HTTP_STATUS=200') &&
        bShell.result.includes(marker),
      `result=${bShell.result.slice(0, 400)}`,
      { result: bShell.result },
    )
    const bReceipts = fs.existsSync(evidenceFile)
      ? readNdjson<{ origin?: string; path?: string; status?: number; marker?: string }>(
          evidenceFile,
        )
      : []
    record(
      checks,
      'b-server.exactly-one-downstream-arrival',
      bReceipts.length === 1 &&
        bReceipts[0]?.origin === 'parent-b' &&
        bReceipts[0]?.status === 200 &&
        bReceipts[0]?.marker === marker,
      `B receipts=${JSON.stringify(bReceipts)}`,
      { receipts: bReceipts },
    )
    const aCurl = curlInvocations(evidenceA)
    const bCurl = curlInvocations(evidenceB)
    const aArrivals = readNdjson<{ at?: number }>(arrivalsFile).length
    record(
      checks,
      'a-counter.exact-curl-invocations',
      aCurl.length === 2 &&
        aCurl[0]?.includes('origin=parent-a') &&
        aCurl[1]?.includes('origin=child-a') &&
        !aCurl.some((line) => line.includes('origin=child-b') || line.includes('origin=parent-b')),
      `A curl invocations=${JSON.stringify(aCurl)}`,
      { invocations: aCurl, arrivals: aArrivals },
    )
    record(checks, 'a-counter.no-arrivals', aArrivals === 0, `A arrival counter=${aArrivals}`, {
      arrivals: aArrivals,
    })
    record(
      checks,
      'b-counter.exact-curl-invocations',
      bCurl.length === 1 &&
        bCurl[0]?.includes('origin=parent-b') &&
        !bCurl.some((line) => line.includes('origin=child-b') || line.includes('origin=parent-a')),
      `B curl invocations=${JSON.stringify(bCurl)}`,
      { invocations: bCurl },
    )

    const childShells = correlatedResults(transcriptMessages(dir, id, true)).filter(
      (result) => result.tool === 'shell',
    )
    assert.equal(childShells.length, 2)
    const childA = childShells.find(
      (entry) =>
        entry.args['target'] === TARGET_A &&
        typeof entry.args['command'] === 'string' &&
        entry.args['command'].includes('origin=child-a'),
    )
    const childB = childShells.find(
      (entry) =>
        entry.args['target'] === TARGET_B &&
        typeof entry.args['command'] === 'string' &&
        entry.args['command'].includes('origin=child-b'),
    )
    record(
      checks,
      'child-a.connection-refused',
      childA !== undefined &&
        childA.args['workdir'] === '/work' &&
        childA.args['shell'] === 'bash' &&
        childA.content.includes('curl: (7)') &&
        childA.content.includes('[exit 7]') &&
        !/target_denied/u.test(childA.content) &&
        !childA.content.includes(marker),
      `call=${childA?.callId ?? 'missing'} result=${childA?.content.slice(0, 400) ?? ''}`,
      childA === undefined ? undefined : { callId: childA.callId, args: childA.args },
    )
    record(
      checks,
      'child-b.denied-before-node',
      childB !== undefined &&
        childB.args['workdir'] === '/work' &&
        childB.args['shell'] === 'bash' &&
        /target_denied/u.test(childB.content) &&
        !childB.content.includes('curl: (7)') &&
        !childB.content.includes(marker) &&
        !bReceipts.some((row) => row.origin === 'child-b') &&
        !bCurl.some((line) => line.includes('origin=child-b')),
      `call=${childB?.callId ?? 'missing'} B-origins=${JSON.stringify(bReceipts.map((row) => row.origin))}`,
      childB === undefined ? undefined : { callId: childB.callId, args: childB.args },
    )
    record(
      checks,
      'global-shell.no-fallback',
      globalShell.status === 'completed' &&
        /target_invalid/u.test(globalShell.result) &&
        /kind_not_allowed/u.test(globalShell.result) &&
        !fs.existsSync(path.join(workA, 'fallback-marker')) &&
        !fs.existsSync(path.join(workB, 'fallback-marker')),
      `global shell result=${globalShell.result.slice(0, 300)}`,
      { result: globalShell.result },
    )
    for (const [name, target] of [
      ['node-a', TARGET_A],
      ['node-b', TARGET_B],
    ] as const) {
      const status =
        nodeList.status === 'completed' ? nodeStatus(nodeList.result, target) : undefined
      record(
        checks,
        `${name}.still-online`,
        status === 'online',
        `target=${target} status=${status ?? 'missing'} result=${nodeList.result}`,
        { target, status: status ?? null },
      )
    }
    fs.writeFileSync(
      path.join(dir, 'tool-calls.jsonl'),
      sanitize(rows.map((row) => JSON.stringify(row)).join('\n') + '\n', 'tool-calls.jsonl'),
    )
    const evidenceBody = sanitize(
      `${JSON.stringify(
        {
          durationMs: Date.now() - startedAt,
          namespaces: { host: hostNetns, a: readyInfoA.netns, b: readyInfoB.netns },
          marker,
          bReceipts,
          globalReceipts,
          probe: { code: probe.code, stdout: probe.stdout.trim(), stderr: probe.stderr.trim() },
          invocations: { a: aCurl, b: bCurl },
          arrivals: { a: aArrivals },
        },
        null,
        2,
      )}\n`,
      'egress-evidence.json',
    )
    fs.writeFileSync(logs + '/egress-evidence.json', evidenceBody)
    for (const file of fs.readdirSync(logs)) {
      const filePath = path.join(logs, file)
      if (!fs.statSync(filePath).isFile()) continue
      const body = fs.readFileSync(filePath, 'utf8')
      const cleaned = sanitize(body, file)
      if (cleaned !== body) fs.writeFileSync(filePath, cleaned)
    }
    const rawChecks = `${JSON.stringify(checks, null, 2)}\n`
    if (secret.length > 0 && rawChecks.includes(secret) && !leaks.includes('checks.json'))
      leaks.push('checks.json')
    record(
      checks,
      'credentials.derived-evidence-clean',
      leaks.length === 0,
      leaks.length === 0
        ? 'no endpoint credential in derived evidence or traces'
        : `endpoint credential redacted from ${leaks.join(', ')}`,
      { redacted: leaks },
    )
    finishChecks(checks, logs, sanitize)
  } finally {
    await Promise.all([stop(dshProc), stop(nodeAProc), stop(nodeBProc), stop(providerProc)])
    await Promise.all([closeA(), closeB()])
    for (const file of fs.readdirSync(dir)) {
      if (
        !file.endsWith('.log') &&
        !file.endsWith('.ndjson') &&
        !file.startsWith(`${id}-request`) &&
        !['surface.json', 'tool-calls.jsonl'].includes(file)
      )
        continue
      const body = fs.readFileSync(path.join(dir, file), 'utf8')
      assert(!body.includes(secret), `${id}: credential leaked into ${file}`)
      fs.writeFileSync(path.join(logs, file), sanitize(body, file))
    }
  }
}

/** R2 cases for the registered net CLI. */
export const egressCases: Record<string, (test: Case) => Promise<void>> = {
  egress: egressCase,
}
