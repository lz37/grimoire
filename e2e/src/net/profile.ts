import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { object } from '../harness/arguments.ts'
import { PACKAGE_ROOT } from '../harness/context.ts'
import { finalText, readNdjson, terminalFinal, toolOutcomes } from '../harness/events.ts'
import { isListening, waitPort } from '../harness/ports.ts'
import { start } from '../harness/process.ts'
import {
  configOf,
  ensureIdentity,
  homeOf,
  sigilUrl,
  stateOf,
  writeNodeConfig,
  writeProfile,
} from '../harness/profile.ts'
import { auditProviderSurface } from '../harness/surface.ts'
import { waitLog } from '../harness/wait.ts'
import { CONTEXT, PROVIDER_PORT, SIGIL_PORT, STANDARD_PATCH } from '../mode/config.ts'
import { headlessPatchBody, writeStandardPatch } from '../mode/patch.ts'

import type { ChildProcess } from 'node:child_process'

import type { DshEvent, ProviderEntry, ToolRow } from '../harness/events.ts'
import type { RawMessage } from '../harness/scripted.ts'
import type { Step } from '../mode/scenario.ts'

import type { Endpoint } from './endpoint.ts'

export const logRoot = path.join(CONTEXT.logRoot, 'net')
export const nodeTarget = 'node:net-node'
const { dsh, weaved, nodeBin, runRoot } = CONTEXT
const provider = path.join(PACKAGE_ROOT, 'src', 'servers', 'provider.ts')
const netTransforms = fileURLToPath(new URL('./result-transforms.ts', import.meta.url))
const task = 'Inspect the available services.'

export interface Case {
  id: string
  dir: string
  steps: Step[]
  child?: { task: string; steps: Step[] }
  host: Record<string, unknown>
  task?: string
  memory?: { enabled?: boolean; provider?: string; options?: object }
  endpoints: Endpoint[]
  node?: Record<string, object>
  idleMs?: number
  /** Stop the node without waiting; kept for the existing isolation case. */
  disconnect?: () => void
  /** Wait until the node process is gone. */
  stopNode?: () => Promise<void>
  /** Stop the node if needed and start it again under the same identity. */
  reconnect?: () => Promise<void>
  /** Rewrite the node's trusted config atomically, keeping the same identity. */
  updateNode?: (servers: Record<string, object>) => void
  /** Load the net-local trusted transform module for scripted steps. */
  transforms?: boolean
  /** Kill the spawned processes when an in-process orchestration aborts. */
  abort?: () => void
}

export function scenario(id: string): Case {
  const dir = path.join(runRoot, id)
  fs.mkdirSync(dir)
  fs.mkdirSync(path.join(logRoot, id))
  return { id, dir, steps: [], host: {}, endpoints: [] }
}

/** Only the process that owns the endpoint has its credential. */
function credentials(test: Case, host: boolean) {
  return Object.fromEntries(
    test.endpoints
      .filter(({ marker }) => marker.startsWith('host_') === host)
      .map(({ variable, secret }) => [variable, secret]),
  )
}

function writeServers(file: string, servers: Record<string, object>) {
  for (const [server, entry] of Object.entries(servers)) {
    fs.appendFileSync(file, `\n[mcp.servers.${server}]\n`)
    for (const [name, value] of Object.entries(entry)) {
      const toml =
        name === 'headers'
          ? `{ Authorization = ${JSON.stringify(entryHeader(value))} }`
          : JSON.stringify(value)
      fs.appendFileSync(file, `${name} = ${toml}\n`)
    }
  }
}

function entryHeader(headers: unknown) {
  assert(headers && typeof headers === 'object' && 'Authorization' in headers)
  return headers.Authorization
}

function child(command: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, file: string) {
  const fd = fs.openSync(file, 'w')
  try {
    return start(command, args, { cwd, env, stdio: ['ignore', fd, fd] })
  } finally {
    fs.closeSync(fd)
  }
}

async function stop(proc: ChildProcess | undefined) {
  if (!proc || proc.exitCode !== null || proc.signalCode !== null) return
  const done = Promise.withResolvers<void>()
  proc.once('close', () => done.resolve())
  proc.kill('SIGTERM')
  const timer = setTimeout(() => proc.kill('SIGKILL'), 3000)
  await done.promise
  clearTimeout(timer)
}

function requestMessages(body: string): readonly RawMessage[] {
  const parsed: unknown = JSON.parse(body)
  if (!object(parsed)) throw new Error('provider request carries no message array')
  const messages = parsed['messages']
  if (!Array.isArray(messages)) throw new Error('provider request carries no message array')
  return messages.filter((message): message is RawMessage => object(message))
}

export function requests(id: string) {
  const dir = path.join(logRoot, id)
  return readNdjson<ProviderEntry>(path.join(dir, `${id}-requests.ndjson`))
    .filter((row) => row.kind !== 'title')
    .map(({ index }) => {
      const body = fs.readFileSync(path.join(dir, `${id}-request-${String(index)}.json`), 'utf8')
      const messages = requestMessages(body)
      return messages.filter((m) => m.role === 'user').map((m) => JSON.stringify(m.content))
    })
}

/** Every message of one parent or child provider request, in request order. */
export function providerRequests(id: string, delegated: boolean) {
  const dir = path.join(logRoot, id)
  return readNdjson<ProviderEntry>(path.join(dir, `${id}-requests.ndjson`))
    .filter((row) => row.kind !== 'title' && Boolean(row.delegated) === delegated)
    .map(({ index }) => {
      const body = fs.readFileSync(path.join(dir, `${id}-request-${String(index)}.json`), 'utf8')
      return { index, messages: requestMessages(body) }
    })
}

export async function execute(test: Case): Promise<ToolRow[]> {
  const { id, dir, host, steps } = test
  const logs = path.join(logRoot, id)
  assert(!(await isListening(PROVIDER_PORT)), `busy port ${PROVIDER_PORT}`)
  assert(!(await isListening(SIGIL_PORT)), `busy port ${SIGIL_PORT}`)
  const node = { alias: 'net-node', dir: path.join(dir, 'node') }
  const url = sigilUrl(SIGIL_PORT)
  const trusted = []
  const writeNode = (servers: Record<string, object>) => {
    // Stage beside the target so the node config watcher only ever sees a
    // complete file, including during mid-scenario updates.
    const staging = { alias: node.alias, dir: path.join(dir, 'node-config-staging') }
    fs.mkdirSync(staging.dir, { recursive: true })
    writeNodeConfig(staging, { url, machine: 'loopback', description: 'isolated transport tests' })
    if (test.idleMs !== undefined) {
      fs.appendFileSync(configOf(staging), `\n[mcp]\nidle_ms = ${test.idleMs}\n`)
    }
    writeServers(configOf(staging), servers)
    fs.renameSync(configOf(staging), configOf(node))
    fs.rmSync(staging.dir, { recursive: true, force: true })
  }
  if (test.node) {
    trusted.push({ name: node.alias, key: await ensureIdentity(node, weaved, url) })
    writeNode(test.node)
    test.updateNode = (servers) => {
      writeNode(servers)
    }
  }
  const dshHome = path.join(dir, 'dsh-home')
  const config = { trusted, lsp: { configHints: false }, mcp: host, memory: test.memory }
  writeProfile({
    dshHome,
    name: 'headless',
    bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-headless', 'dsh-grimoire'],
    generator: 'e2e/src/net/profile.ts',
    linkPlugin: true,
    patchBody: `${headlessPatchBody()}\n- id: dsh-grimoire\n  config: ${JSON.stringify(config)}\n`,
  })
  writeStandardPatch()
  const gate = path.join(dir, 'go')
  const script = path.join(dir, 'steps.json')
  const text = `complete ${id}`
  fs.writeFileSync(
    script,
    JSON.stringify({
      steps: [...steps, { text }],
      ...(test.child === undefined ? {} : { child: test.child }),
    }),
  )
  const env = { PATH: process.env.PATH, HOME: dir, DSH_TELEMETRY_DISABLED: '1' }
  const stub = child(
    nodeBin,
    [
      provider,
      script,
      dir,
      id,
      String(PROVIDER_PORT),
      ...(test.transforms === true ? [netTransforms] : []),
    ],
    dir,
    { ...env, E2E_GATE: gate },
    path.join(dir, 'provider.log'),
  )
  let daemon: ChildProcess | undefined
  let hostProcess: ChildProcess | undefined
  let nodeRuns = 0
  const startNode = async () => {
    nodeRuns += 1
    const log = path.join(dir, nodeRuns === 1 ? 'weaved.log' : `weaved-${nodeRuns}.log`)
    daemon = child(
      weaved,
      ['--config', configOf(node), '--state-dir', stateOf(node)],
      dir,
      { ...env, HOME: homeOf(node), ...credentials(test, false) },
      log,
    )
    await waitLog(log, 'authenticated', node.alias)
  }
  const out = path.join(dir, 'dsh.stdout.log')
  const err = path.join(dir, 'dsh.stderr.log')
  try {
    await waitPort(PROVIDER_PORT, 'scripted provider')
    const stdout = fs.openSync(out, 'w')
    const stderr = fs.openSync(err, 'w')
    try {
      hostProcess = start(
        dsh,
        ['--profile', 'headless', '--patch', STANDARD_PATCH, '--json', test.task ?? task],
        {
          cwd: dir,
          timeout: 90_000,
          killSignal: 'SIGKILL',
          stdio: ['ignore', stdout, stderr],
          env: {
            ...env,
            ...credentials(test, true),
            DSH_HOME: dshHome,
            TMPDIR: dir,
            DSH_LOCAL_API_KEY: 'stub-token',
          },
        },
      )
    } finally {
      fs.closeSync(stdout)
      fs.closeSync(stderr)
    }
    test.abort = () => {
      hostProcess?.kill('SIGKILL')
      daemon?.kill('SIGKILL')
      stub.kill('SIGKILL')
    }
    const exited = Promise.withResolvers<number | null>()
    hostProcess.once('close', exited.resolve)
    if (test.node) {
      await waitPort(SIGIL_PORT, 'dsh')
      await startNode()
      test.disconnect = () => {
        daemon?.kill('SIGTERM')
      }
      test.stopNode = async () => {
        await stop(daemon)
        daemon = undefined
      }
      test.reconnect = async () => {
        await stop(daemon)
        daemon = undefined
        await startNode()
      }
    }
    fs.writeFileSync(gate, 'go')
    const code = await exited.promise
    assert.notEqual(code, null, `${id}: dsh killed`)
    assert.equal(code, 0, `${id}: dsh failed`)
    const events = readNdjson<DshEvent>(out)
    const rows = toolOutcomes(events)
    assert(terminalFinal(events), `${id}: no committed final`)
    assert.equal(finalText(events), text)
    assert.deepEqual(
      rows.map((row) => row.tool),
      steps.map((step) => step.tool),
    )
    auditProviderSurface(
      dir,
      id,
      false,
      steps.length + 1,
      test.child === undefined ? 0 : test.child.steps.length,
      {
        memoryEnabled: test.memory?.enabled !== false,
        sourceDelete: test.memory?.provider === 'hindsight',
      },
    )
    fs.writeFileSync(
      path.join(dir, 'tool-calls.jsonl'),
      rows.map((row) => JSON.stringify(row)).join('\n') + '\n',
    )
    return rows
  } finally {
    await Promise.all([stop(hostProcess), stop(daemon), stop(stub)])
    // Never publish raw credentials, even if a regression prints one in a tool failure.
    for (const file of fs.readdirSync(dir)) {
      if (
        !file.endsWith('.log') &&
        !file.endsWith('.ndjson') &&
        !file.startsWith(`${id}-request`) &&
        !['surface.json', 'tool-calls.jsonl'].includes(file)
      )
        continue
      const body = fs.readFileSync(path.join(dir, file), 'utf8')
      assert(
        test.endpoints.every((e) => !body.includes(e.secret)),
        `${id}: credential leaked into ${file}`,
      )
      fs.writeFileSync(path.join(logs, file), body)
    }
  }
}
