import assert from 'node:assert/strict'
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'

import { object } from '../harness/arguments.ts'
import { PACKAGE_ROOT } from '../harness/context.ts'
import { finalText, readNdjson, terminalFinal, toolOutcomes } from '../harness/events.ts'
import { isListening, waitPort } from '../harness/ports.ts'
import { start } from '../harness/process.ts'
import { configOf, ensureIdentity, homeOf, stateOf, writeProfile } from '../harness/profile.ts'
import { correlatedResults } from '../harness/scripted.ts'
import { auditProviderSurface, lastMessages, providerToolText } from '../harness/surface.ts'
import { waitLog } from '../harness/wait.ts'
import { CONTEXT, PROVIDER_PORT, SIGIL_PORT, STANDARD_PATCH } from '../mode/config.ts'
import { headlessPatchBody, writeStandardPatch } from '../mode/patch.ts'

import { logCount } from './egress-isolated.ts'
import { logRoot } from './profile.ts'

import type { ChildProcess } from 'node:child_process'

import type { DshEvent, ToolRow } from '../harness/events.ts'
import type { Node } from '../harness/profile.ts'

import type { Case } from './profile.ts'

const provider = path.join(PACKAGE_ROOT, 'src', 'servers', 'provider.ts')
const LINK_PORT = 43910
const NODE_ALIAS = 'lifecycle-a'
const TARGET = `node:${NODE_ALIAS}`
const WORKSPACE = 'ws:proj'
const task = 'Record lifecycle facts.'
const childTask = 'Child lease probe lifecycle-child-only'
const DISCONNECT_PROBE = 'lifecycle-offline-probe'
const FOREGROUND_TIMEOUT_MS = 2000

/** Quote one path or word as a single POSIX shell word. */
export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`
}

export interface ChildProof {
  readonly ready: boolean
  readonly pid: number | undefined
  readonly dead: boolean
  readonly absent: boolean
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
}

function proofLine(output: string, label: string, suffix: string): boolean {
  return new RegExp(`(?:^|\\n)${escapeRegExp(label)}${suffix}(?:\\n|$)`, 'u').test(output)
}

/** Parse the structured proof printed by the child termination check. */
export function parseChildProof(output: string, label: string): ChildProof {
  const match = new RegExp(`(?:^|\\n)${escapeRegExp(label)}-pid=(\\d+)(?:\\n|$)`, 'u').exec(output)
  const pid = match?.[1] === undefined ? undefined : Number(match[1])
  return {
    ready: proofLine(output, label, '-ready=yes'),
    pid: pid !== undefined && Number.isSafeInteger(pid) && pid > 1 ? pid : undefined,
    dead: proofLine(output, label, '-dead=yes'),
    absent: proofLine(output, label, '-absent'),
  }
}

export function childProofProven(output: string, label: string): boolean {
  const proof = parseChildProof(output, label)
  return (
    proof.pid !== undefined &&
    proof.ready &&
    proof.dead &&
    proof.absent &&
    !proofLine(output, label, '-present')
  )
}

export function parseReadyPid(output: string, label: string): number | undefined {
  const match = new RegExp(`(?:^|\\n)${escapeRegExp(label)} pid=(\\d+)(?:\\n|$)`, 'u').exec(output)
  const pid = match?.[1] === undefined ? undefined : Number(match[1])
  return pid !== undefined && Number.isSafeInteger(pid) && pid > 1 ? pid : undefined
}

/** Wait for child-originated readiness and a live PID, bounded in attempts. */
export function childReadyCheckShell(options: {
  readonly label: string
  readonly missing: string
  readonly readyFile: string
  readonly pidFile: string
  readonly attempts?: number
  readonly interval?: string
}): string {
  const { label, missing, readyFile, pidFile, attempts = 200, interval = '0.05' } = options
  return [
    `for i in $(seq 1 ${attempts}); do`,
    `  if test -s ${readyFile} && test -s ${pidFile}; then`,
    `    pid=$(cat ${pidFile} 2>/dev/null || true)`,
    `    case "$pid" in`,
    `      ''|*[!0-9]*) ;;`,
    `      *)`,
    `        state=$(awk '{print $3}' "/proc/$pid/stat" 2>/dev/null || true)`,
    `        case "$state" in`,
    `          ""|Z) ;;`,
    `          *) printf '${label} pid=%s\\n' "$pid"; exit 0 ;;`,
    `        esac`,
    `        ;;`,
    `    esac`,
    `  fi`,
    `  sleep ${interval}`,
    `done`,
    `echo '${missing}'`,
  ].join('\n')
}

/** Release the gate, then prove the child PID died without writing its marker. */
export function childTerminationShell(options: {
  readonly label: string
  readonly trigger: string
  readonly pidFile: string
  readonly readyFile: string
  readonly markerFile: string
  readonly attempts?: number
  readonly interval?: string
}): string {
  const {
    label,
    trigger,
    pidFile,
    readyFile,
    markerFile,
    attempts = 100,
    interval = '0.05',
  } = options
  return [
    `printf 'observed\\n' > ${trigger}`,
    `pid=$(cat ${pidFile} 2>/dev/null || true)`,
    `ready=no; test -s ${readyFile} && ready=yes`,
    `case "$pid" in ''|*[!0-9]*) echo '${label}-no-pid'; printf '${label}-ready=%s\\n' "$ready"; exit 0;; esac`,
    `dead=no`,
    `for i in $(seq 1 ${attempts}); do`,
    `  test -e ${markerFile} && break`,
    `  state=$(awk '{print $3}' "/proc/$pid/stat" 2>/dev/null || true)`,
    `  case "$state" in ""|Z) dead=yes; break;; esac`,
    `  sleep ${interval}`,
    `done`,
    `if test "$dead" != yes && ! test -e ${markerFile}; then`,
    `  state=$(awk '{print $3}' "/proc/$pid/stat" 2>/dev/null || true)`,
    `  case "$state" in ""|Z) dead=yes;; esac`,
    `fi`,
    `printf '${label}-pid=%s\\n' "$pid"`,
    `printf '${label}-ready=%s\\n' "$ready"`,
    `printf '${label}-dead=%s\\n' "$dead"`,
    `if test -e ${markerFile}; then echo '${label}-present'; else echo '${label}-absent'; fi`,
  ].join('\n')
}

function readPidFile(file: string): number | undefined {
  try {
    const text = fs.readFileSync(file, 'utf8').trim()
    if (!/^\d+$/u.test(text)) return undefined
    const pid = Number(text)
    return Number.isSafeInteger(pid) && pid > 1 ? pid : undefined
  } catch {
    return undefined
  }
}

export function processAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 1) return false
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8')
    const state = stat[stat.lastIndexOf(')') + 2]
    return state !== undefined && state !== 'Z' && state !== 'X'
  } catch {
    return false
  }
}

// Every lifecycle shell and waiter stays inside this private root. Never signal
// a process or group based on a PID left in a file by an earlier process.
export function stopScratchProcesses(root: string): number[] {
  const owned: number[] = []
  const realRoot = fs.realpathSync(root)
  for (const entry of fs.readdirSync('/proc')) {
    const pid = Number(entry)
    if (!Number.isSafeInteger(pid) || pid <= 1 || pid === process.pid) continue
    let cwd: string
    try {
      cwd = fs.readlinkSync(`/proc/${entry}/cwd`)
    } catch {
      continue
    }
    if (cwd !== realRoot && !cwd.startsWith(realRoot + path.sep)) continue
    try {
      process.kill(pid, 'SIGKILL')
      owned.push(pid)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error
    }
  }
  return owned
}

interface Check {
  readonly name: string
  readonly ok: boolean
  readonly detail: string
  readonly evidence?: Record<string, unknown>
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

function finishChecks(checks: Check[], dir: string): void {
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'checks.json'), `${JSON.stringify(checks, null, 2)}\n`)
  const failed = checks.filter((entry) => !entry.ok)
  assert.equal(failed.length, 0, failed.map((entry) => `${entry.name}: ${entry.detail}`).join('\n'))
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
    return start(command, args, { cwd, env, stdio: ['ignore', fd, fd] })
  } finally {
    fs.closeSync(fd)
  }
}

function writeNodeConfig(node: Node, url: string, direnvBin: string): void {
  const toml = [
    `name = "${node.alias}"`,
    `sigil = "${url}"`,
    'description = "lifecycle facts"',
    'machine = "lifecycle-lab"',
    'global_shell = true',
    '',
    '[environment]',
    'direnv = true',
    `direnv_bin = ${JSON.stringify(direnvBin)}`,
    'direnv_timeout_ms = 5000',
    '',
    '[shells]',
    `bash = ${JSON.stringify(fs.realpathSync('/bin/bash'))}`,
    `sh = ${JSON.stringify(fs.realpathSync('/bin/sh'))}`,
    '',
  ].join('\n')
  fs.writeFileSync(configOf(node), toml)
}

function inputValue(row: ToolRow, key: string): unknown {
  return object(row.input) ? row.input[key] : undefined
}

interface LinkRelay {
  block(): void
  allow(): void
  dropped(): number
  close(): Promise<void>
}

async function relayLink(listenPort: number, targetPort: number): Promise<LinkRelay> {
  const pairs = new Set<{ source: net.Socket; dest: net.Socket }>()
  let blocked = false
  let dropped = 0
  const server = net.createServer((source) => {
    if (blocked) {
      source.destroy()
      return
    }
    const dest = net.connect(targetPort, '127.0.0.1')
    const pair = { source, dest }
    pairs.add(pair)
    const close = () => {
      source.destroy()
      dest.destroy()
    }
    source.on('error', close).on('close', () => {
      pairs.delete(pair)
      dest.destroy()
    })
    dest.on('error', close).on('close', () => {
      pairs.delete(pair)
      source.destroy()
    })
    source.pipe(dest).pipe(source)
  })
  const ready = Promise.withResolvers<void>()
  server.once('error', ready.reject)
  server.listen(listenPort, '127.0.0.1', ready.resolve)
  await ready.promise
  return {
    block() {
      blocked = true
      for (const pair of pairs) {
        dropped += 1
        pair.source.destroy()
        pair.dest.destroy()
      }
      pairs.clear()
    },
    allow() {
      blocked = false
    },
    dropped: () => dropped,
    async close() {
      for (const pair of pairs) {
        pair.source.destroy()
        pair.dest.destroy()
      }
      pairs.clear()
      const closed = Promise.withResolvers<void>()
      server.close(() => closed.resolve())
      await closed.promise
    },
  }
}

async function waitToolResult(
  file: string,
  needle: string,
  timeoutMs: number,
  stopped: () => boolean,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (stopped()) throw new Error('tool result wait cancelled')
    if (fs.existsSync(file)) {
      const events = readNdjson<DshEvent>(file)
      const call = events.find(
        (event) =>
          event.type === 'tool_call' &&
          object(event.input) &&
          typeof event.input.command === 'string' &&
          event.input.command.includes(needle),
      )
      if (call?.callId !== undefined) {
        const result = events.find(
          (event) => event.type === 'tool_result' && event.callId === call.callId,
        )
        if (result !== undefined) return
      }
    }
    const pause = Promise.withResolvers<void>()
    setTimeout(pause.resolve, 50)
    await pause.promise
  }
  throw new Error(`tool result for ${needle} missing within ${timeoutMs} ms`)
}

async function waitCondition(
  check: () => boolean,
  label: string,
  timeoutMs: number,
  stopped: () => boolean,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (stopped()) throw new Error(`${label} wait cancelled`)
    if (check()) return
    const pause = Promise.withResolvers<void>()
    setTimeout(pause.resolve, 50)
    await pause.promise
  }
  throw new Error(`${label} missing within ${timeoutMs} ms`)
}

export type DisconnectPhase =
  | 'blocked'
  | 'disconnected'
  | 'terminated'
  | 'observed'
  | 'probe'
  | 'reconnects-failed'
  | 'allowed'
  | 'authenticated'
  | 'ready'

export interface DisconnectWatchOptions {
  readonly readyFile: string
  readonly observedFile: string
  readonly reconnectFile: string
  readonly fgPidFile: string
  readonly shellPidFile?: string
  readonly nodeLog: string
  readonly dshOut: string
  readonly probe: string
  readonly link: Pick<LinkRelay, 'block' | 'allow'>
  readonly stopped: () => boolean
  readonly timeoutMs?: number
  readonly readyTimeoutMs?: number
  readonly onPhase?: (phase: DisconnectPhase) => void
}

/**
 * Sequence one disconnect: drop the link, wait for weaved to notice and the
 * foreground descendant to die, release the detached children, keep the link
 * blocked through two failed reconnects, then publish the reconnected gate
 * only after fresh authentication.
 */
export async function watchDisconnect(options: DisconnectWatchOptions): Promise<void> {
  const timeout = options.timeoutMs ?? 15_000
  await waitCondition(
    () => {
      if (!fs.existsSync(options.readyFile)) return false
      const text = fs.readFileSync(options.readyFile, 'utf8').trim()
      if (text === 'ready') return true
      if (text.length > 0) throw new Error(`disconnect foreground child not ready: ${text}`)
      return false
    },
    'disconnect ready',
    options.readyTimeoutMs ?? 30_000,
    options.stopped,
  )
  if (options.stopped()) return
  const pid = readPidFile(options.fgPidFile)
  if (pid === undefined) throw new Error('disconnect foreground child pid missing or invalid')
  if (!processAlive(pid))
    throw new Error(`disconnect foreground child ${pid} is not running before disconnect`)
  const shellPid =
    options.shellPidFile === undefined ? undefined : readPidFile(options.shellPidFile)
  if (options.shellPidFile !== undefined && shellPid === undefined)
    throw new Error('disconnect foreground shell pid missing or invalid')
  if (shellPid !== undefined && !processAlive(shellPid))
    throw new Error(`disconnect foreground shell ${shellPid} is not running before disconnect`)
  options.link.block()
  options.onPhase?.('blocked')
  await waitCondition(
    () => logCount(options.nodeLog, 'weaved: reconnecting in') >= 1,
    'weaved observed disconnect',
    timeout,
    options.stopped,
  )
  options.onPhase?.('disconnected')
  await waitToolResult(options.dshOut, 'fg-disconnect-start', timeout, options.stopped)
  await waitCondition(
    () => !processAlive(pid) && (shellPid === undefined || !processAlive(shellPid)),
    'foreground child termination',
    timeout,
    options.stopped,
  )
  options.onPhase?.('terminated')
  if (options.stopped()) return
  fs.writeFileSync(options.observedFile, 'observed\n')
  options.onPhase?.('observed')
  await waitToolResult(options.dshOut, options.probe, timeout, options.stopped)
  options.onPhase?.('probe')
  await waitCondition(
    () => logCount(options.nodeLog, 'weaved: cannot connect') >= 2,
    'two failed reconnects',
    timeout,
    options.stopped,
  )
  options.onPhase?.('reconnects-failed')
  if (options.stopped()) return
  options.link.allow()
  options.onPhase?.('allowed')
  await waitCondition(
    () => logCount(options.nodeLog, 'weaved: authenticated') >= 2,
    'fresh authentication',
    timeout,
    options.stopped,
  )
  options.onPhase?.('authenticated')
  if (options.stopped()) return
  fs.writeFileSync(options.reconnectFile, 'ready\n')
  options.onPhase?.('ready')
}

const LIFECYCLE_TRANSFORMS = `import fs from 'node:fs'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

export const transforms = {
  async awaitReady(context) {
    const input = context.input ?? {}
    const file = String(input.file ?? '')
    const deadline = Date.now() + Number(input.timeoutMs ?? 30000)
    while (!fs.existsSync(file)) {
      if (Date.now() >= deadline) throw new Error('awaitReady timeout: ' + file)
      await sleep(50)
    }
    return input.call
  },
  async awaitChildTerminal(context) {
    const input = context.input ?? {}
    const target = String(input.target ?? '')
    const marker = String(input.marker ?? '')
    const content = (context.latest ?? [])
      .map((result) => String(result.content ?? ''))
      .join('\\n')
    let id
    // Raw hides line numbers; any folded continuation still belongs to the same row.
    for (const line of content.replace(/\\n\\u21b3/gu, '').split('\\n')) {
      const cells = line.split('|').map((cell) => cell.trim())
      if (cells.length < 7 || cells[1] !== target) continue
      if (!cells.some((cell) => cell.includes(marker))) continue
      if (cells[2] && /^[0-9A-Za-z.:_-]+$/.test(cells[2])) id = cells[2]
    }
    if (id === undefined) throw new Error('awaitChildTerminal missing job row: ' + marker)
    return {
      tool: 'wait',
      args: {
        jobs: [{ target, id }],
        mode: 'all',
        timeout: Number(input.timeoutMs ?? 5000),
      },
    }
  },
}
`

function rowFor(rows: readonly ToolRow[], commandPart: string): ToolRow {
  const row = rows.find(
    (candidate) =>
      candidate.tool === 'shell' &&
      object(candidate.input) &&
      typeof candidate.input.command === 'string' &&
      candidate.input.command.includes(commandPart),
  )
  if (row === undefined)
    throw new Error(`missing shell row containing ${JSON.stringify(commandPart)}`)
  return row
}

function jobIdOf(row: ToolRow): string {
  const match = /started (\S+) \(/u.exec(row.result)
  if (match?.[1] === undefined) throw new Error(`no job id in ${row.result}`)
  return match[1]
}

const parentSteps = [
  { tool: 'ws_open', args: { target: TARGET, path: 'PROJECT_DIR', name: 'proj' } },
  {
    tool: 'shell',
    args: {
      target: WORKSPACE,
      workdir: '.',
      shell: 'bash',
      timeout: 10000,
      command:
        `printf 'fg-cwd=%s project=%s daemon=%s spoof=%s\\n' "$PWD" "\${LIFECYCLE_PROJECT_MARKER:-}" "\${LIFECYCLE_DAEMON_ONLY:-}" "\${GRIMOIRE_TARGET:-}"\n` +
        `cd sub\n` +
        `export LIFECYCLE_EXPORTED=shell-only\n` +
        `(\n` +
        `  for i in $(seq 1 200); do test -e ROOT_SH/fg-observed && break; sleep 0.05; done\n` +
        `  if test -e ROOT_SH/fg-observed; then printf 'child-cwd=%s project=%s daemon=%s exported=%s end\\n' "$PWD" "\${LIFECYCLE_PROJECT_MARKER:-}" "\${LIFECYCLE_DAEMON_ONLY:-}" "\${LIFECYCLE_EXPORTED:-}" > child-marker.txt; fi\n` +
        `) </dev/null >/dev/null 2>&1 &`,
    },
  },
  {
    tool: 'shell',
    args: {
      target: WORKSPACE,
      workdir: '.',
      shell: 'bash',
      timeout: 10000,
      command:
        `printf 'observed\\n' > ROOT_SH/fg-observed\n` +
        `for i in $(seq 1 160); do test -f sub/child-marker.txt && break; sleep 0.05; done\n` +
        `printf 'new-cwd=%s exported=%s daemon=%s end\\n' "$PWD" "\${LIFECYCLE_EXPORTED:-}" "\${LIFECYCLE_DAEMON_ONLY:-}"\n` +
        `cat sub/child-marker.txt 2>/dev/null || true`,
    },
  },
  {
    tool: 'shell',
    args: {
      target: TARGET,
      workdir: 'PROJECT_DIR',
      shell: 'bash',
      timeout: 15000,
      command:
        `seq 1 12000\n` +
        `printf 'node-abs-cwd=%s project=%s daemon=%s spoof=%s\\n' "$PWD" "\${LIFECYCLE_PROJECT_MARKER:-}" "\${LIFECYCLE_DAEMON_ONLY:-}" "\${GRIMOIRE_TARGET:-}"`,
    },
  },
  {
    tool: 'result_read',
    args: { target: '$RESULT_TARGET', id: '$RESULT_ID', selector: ['-20'] },
  },
  {
    tool: 'shell',
    args: {
      target: TARGET,
      workdir: 'OUTSIDE_DIR',
      shell: 'bash',
      timeout: 10000,
      command: `printf 'outside-cwd=%s project=%s daemon=%s spoof=%s end\\n' "$PWD" "\${LIFECYCLE_PROJECT_MARKER:-}" "\${LIFECYCLE_DAEMON_ONLY:-}" "\${GRIMOIRE_TARGET:-}"`,
    },
  },
  {
    tool: 'shell',
    args: {
      target: WORKSPACE,
      workdir: '.',
      shell: 'bash',
      timeout: 10000,
      run_in_background: true,
      command:
        `printf 'bg cwd=%s project=%s daemon=%s end\\n' "$PWD" "\${LIFECYCLE_PROJECT_MARKER:-}" "\${LIFECYCLE_DAEMON_ONLY:-}"\n` +
        `printf ready > ROOT_SH/close-job-output-ready\n` +
        `(\n` +
        `  for i in $(seq 1 200); do test -e ROOT_SH/close-observed && break; sleep 0.05; done\n` +
        `  if test -e ROOT_SH/close-observed; then printf 'bg-survived-close\\n' > bg-marker.txt; fi\n` +
        `) </dev/null >/dev/null 2>&1 &\n` +
        `sleep 30`,
    },
  },
  {
    transform: 'awaitReady',
    input: {
      file: 'ROOT_DIR/close-job-output-ready',
      timeoutMs: 5000,
      call: { tool: 'result_read', args: { target: WORKSPACE, id: '$JOB_ID', selector: ['-20'] } },
    },
  },
  { tool: 'ws_close', args: { target: WORKSPACE, timeout: 10000 } },
  {
    tool: 'shell',
    args: {
      target: TARGET,
      workdir: 'PROJECT_DIR',
      shell: 'bash',
      timeout: 10000,
      command:
        `printf 'observed\\n' > ROOT_SH/close-observed\n` +
        `for i in $(seq 1 160); do test -f bg-marker.txt && break; sleep 0.05; done\n` +
        `printf 'after-close-cwd=%s project=%s daemon=%s end\\n' "$PWD" "\${LIFECYCLE_PROJECT_MARKER:-}" "\${LIFECYCLE_DAEMON_ONLY:-}"\n` +
        `cat bg-marker.txt 2>/dev/null || true`,
    },
  },
  { tool: 'job_ls', args: { targets: [TARGET] } },
  { tool: 'job_kill', args: { target: TARGET, id: '$JOB_ID' } },
  { tool: 'job_ls', args: { targets: [TARGET] } },
  {
    tool: 'result_read',
    args: { target: WORKSPACE, id: '$JOB_ID', selector: ['-20'] },
  },
  {
    tool: 'shell',
    args: {
      target: TARGET,
      workdir: 'PROJECT_DIR',
      shell: 'bash',
      timeout: FOREGROUND_TIMEOUT_MS,
      command:
        `printf 'timeout-started\\n'\n` +
        `( printf '%s\\n' "$BASHPID" > timeout-child.pid\n` +
        `  printf ready > timeout-child.ready\n` +
        `  for i in $(seq 1 200); do test -e ROOT_SH/timeout-observed && break; sleep 0.05; done\n` +
        `  printf 'timeout-late-child\\n' > timeout-late.txt\n` +
        `) </dev/null >/dev/null 2>&1 &\n` +
        `for i in $(seq 1 30); do test -s timeout-child.ready && break; sleep 0.05; done\n` +
        `sleep 30`,
    },
  },
  {
    tool: 'shell',
    args: {
      target: TARGET,
      workdir: 'PROJECT_DIR',
      shell: 'bash',
      timeout: 10000,
      command: childTerminationShell({
        label: 'timeout-child',
        trigger: 'ROOT_SH/timeout-observed',
        pidFile: 'timeout-child.pid',
        readyFile: 'timeout-child.ready',
        markerFile: 'timeout-late.txt',
      }),
    },
  },
  {
    tool: 'shell',
    args: {
      target: TARGET,
      workdir: 'PROJECT_DIR',
      shell: 'bash',
      timeout: 10000,
      run_in_background: true,
      command:
        `printf 'job-cancel-started\\n'\n` +
        `( printf '%s\\n' "$BASHPID" > job-late.pid\n` +
        `  printf ready > job-ready.txt\n` +
        `  for i in $(seq 1 200); do test -e ROOT_SH/cancel-observed && break; sleep 0.05; done\n` +
        `  printf 'job-late-child\\n' > job-late.txt\n` +
        `) </dev/null >/dev/null 2>&1 &\n` +
        `sleep 30`,
    },
  },
  {
    tool: 'shell',
    args: {
      target: TARGET,
      workdir: 'PROJECT_DIR',
      shell: 'bash',
      timeout: 10000,
      command: childReadyCheckShell({
        label: 'job-ready',
        missing: 'job-not-ready',
        readyFile: 'job-ready.txt',
        pidFile: 'job-late.pid',
      }),
    },
  },
  { tool: 'job_kill', args: { target: TARGET, id: '$JOB_ID' } },
  {
    tool: 'shell',
    args: {
      target: TARGET,
      workdir: 'PROJECT_DIR',
      shell: 'bash',
      timeout: 10000,
      command: childTerminationShell({
        label: 'job-late',
        trigger: 'ROOT_SH/cancel-observed',
        pidFile: 'job-late.pid',
        readyFile: 'job-ready.txt',
        markerFile: 'job-late.txt',
      }),
    },
  },
  {
    tool: 'result_read',
    args: { target: TARGET, id: '$JOB_ID', selector: ['-20'] },
  },
  {
    tool: 'shell',
    args: {
      target: TARGET,
      workdir: 'PROJECT_DIR',
      shell: 'bash',
      timeout: 10000,
      run_in_background: true,
      command:
        `printf '%s\\n' "$BASHPID" > disconnect-bg-group.pid\n` +
        `printf 'bg-disconnect-start\\n'\n` +
        `printf ready > disconnect-bg-ready.txt\n` +
        `for i in $(seq 1 200); do test -e ROOT_SH/disconnect-observed && break; sleep 0.05; done\n` +
        `if test -e ROOT_SH/disconnect-observed; then\n` +
        `  printf 'bg-disconnect-child\\n'\n` +
        `  printf 'bg-disconnect-done\\n'\n` +
        `  printf 'bg-disconnect-done\\n' > disconnect-bg-done.txt\n` +
        `fi`,
    },
  },
  {
    tool: 'shell',
    args: {
      target: TARGET,
      workdir: 'PROJECT_DIR',
      shell: 'bash',
      timeout: 30000,
      command:
        `printf '%s\\n' "$BASHPID" > disconnect-fg-group.pid\n` +
        `for i in $(seq 1 200); do test -f disconnect-bg-ready.txt && break; sleep 0.05; done\n` +
        `printf 'fg-disconnect-start\\n'\n` +
        `( printf '%s\\n' "$BASHPID" > disconnect-fg.pid\n` +
        `  for i in $(seq 1 800); do test -e ROOT_SH/disconnect-observed && break; sleep 0.05; done\n` +
        `  printf 'fg-disconnect-late\\n' > disconnect-fg-late.txt\n` +
        `) </dev/null >/dev/null 2>&1 &\n` +
        `ready=no\n` +
        `for i in $(seq 1 200); do\n` +
        `  if test -s disconnect-fg.pid; then\n` +
        `    pid=$(cat disconnect-fg.pid 2>/dev/null || true)\n` +
        `    case "$pid" in\n` +
        `      ''|*[!0-9]*) ;;\n` +
        `      *) state=$(awk '{print $3}' "/proc/$pid/stat" 2>/dev/null || true)\n` +
        `         case "$state" in ""|Z) ;; *) ready=yes ;; esac ;;\n` +
        `    esac\n` +
        `  fi\n` +
        `  test "$ready" = yes && break\n` +
        `  sleep 0.05\n` +
        `done\n` +
        `if test "$ready" = yes; then printf 'ready\\n' > disconnect-ready.tmp; else printf 'missing-child\\n' > disconnect-ready.tmp; fi\n` +
        `mv disconnect-ready.tmp disconnect-ready.txt\n` +
        `sleep 30`,
    },
  },
  {
    tool: 'shell',
    args: {
      target: TARGET,
      workdir: 'PROJECT_DIR',
      shell: 'bash',
      timeout: 10000,
      command: `printf '${DISCONNECT_PROBE}\\n'`,
    },
  },
  {
    transform: 'awaitReady',
    input: {
      file: 'ROOT_DIR/reconnect-ready',
      timeoutMs: 30_000,
      call: {
        tool: 'shell',
        args: {
          target: TARGET,
          workdir: 'PROJECT_DIR',
          shell: 'bash',
          timeout: 15000,
          command:
            `for i in $(seq 1 100); do test -f disconnect-bg-done.txt && break; sleep 0.1; done\n` +
            `printf 'reconnect-cwd=%s\\n' "$PWD"\n` +
            `if test -e disconnect-fg-late.txt; then echo fg-child-present; else echo fg-child-absent; fi\n` +
            `cat disconnect-bg-done.txt 2>/dev/null || true`,
        },
      },
    },
  },
  {
    tool: 'wait',
    args: { jobs: [{ target: TARGET, id: '$JOB_ID' }], mode: 'all', timeout: 10000 },
  },
  { tool: 'job_ls', args: { targets: [TARGET] } },
  {
    tool: 'result_read',
    args: { target: TARGET, id: '$JOB_ID', selector: ['-20'] },
  },
  {
    tool: 'subagent',
    args: {
      description: 'Child lease probe',
      prompt: childTask,
      permissions: { allow: [TARGET] },
    },
  },
  { tool: 'wait', args: { subagents: ['$CHILD_ID'], timeout: 20000 } },
  {
    tool: 'shell',
    args: {
      target: TARGET,
      workdir: 'ROOT_DIR',
      shell: 'bash',
      timeout: 10000,
      command:
        `printf 'disposed\\n' > ROOT_SH/child-disposal-observed\n` +
        `for i in $(seq 1 160); do test -f childws/child-job.txt && break; sleep 0.05; done\n` +
        `cat childws/child-job.txt 2>/dev/null || true`,
    },
  },
  { tool: 'job_ls', args: { targets: [TARGET], selector: ['1-', 'raw'] } },
  {
    transform: 'awaitChildTerminal',
    input: { target: TARGET, marker: 'child-disposal-observed', timeoutMs: 5000 },
  },
  { tool: 'job_ls', args: { targets: [TARGET] } },
  { tool: 'ws_ls', args: { target: TARGET } },
  { tool: 'ws_open', args: { target: TARGET, path: 'CHILD_PROJECT_DIR', name: 'childws' } },
  { tool: 'ws_close', args: { target: 'ws:childws', timeout: 10000 } },
  { text: 'lifecycle complete' },
]

const childSteps = [
  { tool: 'ws_open', args: { target: TARGET, path: 'CHILD_PROJECT_DIR', name: 'childws' } },
  {
    tool: 'shell',
    args: {
      target: 'ws:childws',
      workdir: '.',
      shell: 'bash',
      timeout: 10000,
      command: `printf 'child-shell-cwd=%s project=%s daemon=%s end\\n' "$PWD" "\${LIFECYCLE_PROJECT_MARKER:-}" "\${LIFECYCLE_DAEMON_ONLY:-}"`,
    },
  },
  {
    tool: 'shell',
    args: {
      target: 'ws:childws',
      workdir: '.',
      shell: 'bash',
      timeout: 10000,
      run_in_background: true,
      command:
        `printf '%s\\n' "$BASHPID" > child-bg.pid\n` +
        `printf 'child-bg-start\\n'\n` +
        `for i in $(seq 1 160); do test -e ROOT_SH/child-disposal-observed && break; sleep 0.05; done\n` +
        `if test -e ROOT_SH/child-disposal-observed; then printf 'child-bg-cwd=%s project=%s daemon=%s end\\n' "$PWD" "\${LIFECYCLE_PROJECT_MARKER:-}" "\${LIFECYCLE_DAEMON_ONLY:-}" > child-job.txt; fi`,
    },
  },
  { text: 'child lease probe done' },
]

const lifecycleCase = async (test: Case): Promise<void> => {
  const id = test.id
  const dir = test.dir
  const logs = path.join(logRoot, id)
  fs.mkdirSync(logs, { recursive: true })
  const checks: Check[] = []
  const node: Node = { alias: NODE_ALIAS, dir: path.join(dir, 'node') }
  const root = path.join(node.dir, 'root')
  const proj = path.join(root, 'proj')
  const sub = path.join(proj, 'sub')
  const outside = path.join(root, 'outside')
  const childProj = path.join(root, 'childws')
  const direnv = path.join(dir, 'fake-direnv')
  for (const folder of [root, proj, sub, outside, childProj])
    fs.mkdirSync(folder, { recursive: true })
  fs.writeFileSync(
    direnv,
    `#!/bin/sh\nprintf '%s' '{"LIFECYCLE_PROJECT_MARKER":"from-direnv","GRIMOIRE_TARGET":"node:spoofed-by-direnv"}'\n`,
  )
  fs.chmodSync(direnv, 0o755)

  for (const port of [PROVIDER_PORT, SIGIL_PORT, LINK_PORT]) {
    assert(!(await isListening(port)), `busy port ${port}`)
  }

  const url = `ws://127.0.0.1:${LINK_PORT}/sigil`
  const key = await ensureIdentity(node, CONTEXT.weaved, url)
  writeNodeConfig(node, url, direnv)

  const dshHome = path.join(dir, 'dsh-home')
  const config = {
    trusted: [{ name: NODE_ALIAS, key }],
    lsp: { configHints: false },
  }
  writeProfile({
    dshHome,
    name: 'headless',
    bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-headless', 'dsh-grimoire'],
    generator: 'e2e/src/net/lifecycle.ts',
    linkPlugin: true,
    patchBody: `${headlessPatchBody()}\n- id: dsh-grimoire\n  config: ${JSON.stringify(config)}\n`,
  })
  writeStandardPatch()

  const fill = (value: unknown): unknown => {
    if (typeof value === 'string')
      return value
        .replaceAll('CHILD_PROJECT_DIR', childProj)
        .replaceAll('PROJECT_DIR', proj)
        .replaceAll('OUTSIDE_DIR', outside)
        .replaceAll('ROOT_SH', shellQuote(root))
        .replaceAll('ROOT_DIR', root)
    if (Array.isArray(value)) return value.map(fill)
    if (value !== null && typeof value === 'object')
      return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, fill(item)]))
    return value
  }
  const steps = fill(parentSteps) as typeof parentSteps
  const child = fill(childSteps) as typeof childSteps
  const gate = path.join(dir, 'go')
  const script = path.join(dir, 'steps.json')
  const dshOut = path.join(dir, 'dsh.stdout.log')
  const dshErr = path.join(dir, 'dsh.stderr.log')
  const transformsFile = path.join(dir, 'lifecycle-transforms.mjs')
  fs.writeFileSync(script, JSON.stringify({ steps, child: { task: childTask, steps: child } }))
  fs.writeFileSync(transformsFile, LIFECYCLE_TRANSFORMS)

  const env = { PATH: process.env.PATH, HOME: dir, DSH_TELEMETRY_DISABLED: '1' }
  const nodeLog = path.join(dir, 'weaved.log')
  let providerProc: ChildProcess | undefined
  let dshProc: ChildProcess | undefined
  let nodeProc: ChildProcess | undefined
  let link: LinkRelay | undefined
  let watcherError: unknown
  let disconnectWatcher: Promise<void> | undefined
  let cancelled = false
  const cleanup = () => stopScratchProcesses(root)
  process.once('exit', cleanup)
  try {
    providerProc = spawnLogged(
      CONTEXT.nodeBin,
      [provider, script, dir, id, String(PROVIDER_PORT), transformsFile],
      dir,
      { ...env, E2E_GATE: gate },
      path.join(dir, 'provider.log'),
    )
    await waitPort(PROVIDER_PORT, 'scripted provider')

    const outFd = fs.openSync(dshOut, 'w')
    const errFd = fs.openSync(dshErr, 'w')
    try {
      dshProc = start(
        CONTEXT.dsh,
        ['--profile', 'headless', '--patch', STANDARD_PATCH, '--json', task],
        {
          cwd: dir,
          timeout: 120_000,
          killSignal: 'SIGKILL',
          stdio: ['ignore', outFd, errFd],
          env: {
            ...env,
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

    link = await relayLink(LINK_PORT, SIGIL_PORT)
    nodeProc = spawnLogged(
      CONTEXT.weaved,
      ['--config', configOf(node), '--state-dir', stateOf(node)],
      dir,
      {
        PATH: process.env.PATH,
        HOME: homeOf(node),
        LIFECYCLE_DAEMON_ONLY: 'daemon-only-marker',
        GRIMOIRE_TARGET: 'daemon-spoof',
      },
      nodeLog,
    )
    await waitLog(nodeLog, 'authenticated', `${NODE_ALIAS} authenticated`)

    const activeLink = link
    disconnectWatcher = watchDisconnect({
      readyFile: path.join(proj, 'disconnect-ready.txt'),
      observedFile: path.join(root, 'disconnect-observed'),
      reconnectFile: path.join(root, 'reconnect-ready'),
      fgPidFile: path.join(proj, 'disconnect-fg.pid'),
      shellPidFile: path.join(proj, 'disconnect-fg-group.pid'),
      nodeLog,
      dshOut,
      probe: DISCONNECT_PROBE,
      link: activeLink,
      stopped: () => cancelled,
    })
    disconnectWatcher.catch((error: unknown) => {
      if (!cancelled) {
        watcherError = error
        dshProc?.kill('SIGKILL')
      }
    })

    fs.writeFileSync(gate, 'go')
    const code = await exited.promise
    await disconnectWatcher.catch(() => undefined)
    if (watcherError !== undefined) throw watcherError
    assert.notEqual(code, null, `${id}: dsh killed`)
    assert.equal(code, 0, `${id}: dsh failed`)
    const events = readNdjson<DshEvent>(dshOut)
    const rows = toolOutcomes(events)
    assert(terminalFinal(events), `${id}: no committed final`)
    assert.equal(finalText(events), 'lifecycle complete')
    auditProviderSurface(dir, id, false, steps.length, child.length)

    const wsOpen = rows[0]
    assert(wsOpen && wsOpen.tool === 'ws_open')
    record(
      checks,
      'workspace.open',
      wsOpen.status === 'completed' && wsOpen.result.includes('lifecycle=open'),
      wsOpen.result,
    )

    const foreground = rowFor(rows, 'fg-cwd=')
    record(
      checks,
      'foreground.cwd-env',
      foreground.status === 'completed' &&
        foreground.result.includes('[exit 0]') &&
        foreground.result.includes(
          `fg-cwd=${proj} project=from-direnv daemon= spoof=node:spoofed-by-direnv`,
        ),
      foreground.result,
    )

    const freshShell = rowFor(rows, 'new-cwd=')
    record(
      checks,
      'child.inherits-but-new-shell-is-fresh',
      freshShell.status === 'completed' &&
        freshShell.result.includes(`new-cwd=${proj} exported= daemon= end`) &&
        freshShell.result.includes(
          `child-cwd=${sub} project=from-direnv daemon= exported=shell-only end`,
        ),
      freshShell.result,
    )

    const nodeAbs = rowFor(rows, 'node-abs-cwd=')
    const nodePreview = providerToolText(dir, id, nodeAbs.callId)
    record(
      checks,
      'node-absolute-workdir.uses-project-env-keeps-node-auth',
      nodeAbs.status === 'completed' &&
        inputValue(nodeAbs, 'target') === TARGET &&
        nodePreview.includes(`read with result_read { target: "${TARGET}", id: `) &&
        nodePreview.includes(
          `node-abs-cwd=${proj} project=from-direnv daemon= spoof=node:spoofed-by-direnv`,
        ),
      nodePreview.slice(-500),
    )
    const nodeAbsRead = rows.find((row) => row.tool === 'result_read')
    record(
      checks,
      'node-absolute-workdir.result-read-under-node',
      nodeAbsRead !== undefined &&
        nodeAbsRead.status === 'completed' &&
        inputValue(nodeAbsRead, 'target') === TARGET &&
        nodeAbsRead.result.includes(
          `node-abs-cwd=${proj} project=from-direnv daemon= spoof=node:spoofed-by-direnv`,
        ),
      nodeAbsRead?.result ?? 'missing',
    )

    const outsideRow = rowFor(rows, 'outside-cwd=')
    record(
      checks,
      'outside-workspace.no-direnv-or-daemon-env',
      outsideRow.status === 'completed' &&
        outsideRow.result.includes(`outside-cwd=${outside} project= daemon= spoof= end`),
      outsideRow.result,
    )

    const closeStart = rowFor(rows, 'bg cwd=')
    const closeJob = jobIdOf(closeStart)
    const closeIndex = rows.findIndex(
      (row) => row.tool === 'ws_close' && inputValue(row, 'target') === WORKSPACE,
    )
    const bgRead = rows.find(
      (row, index) =>
        index < closeIndex &&
        row.tool === 'result_read' &&
        inputValue(row, 'target') === WORKSPACE &&
        inputValue(row, 'id') === closeJob,
    )
    record(
      checks,
      'workspace-job.readable-while-open',
      closeStart.result.includes(`started ${closeJob} (bash)`) &&
        bgRead !== undefined &&
        bgRead.result.includes(`bg cwd=${proj} project=from-direnv daemon= end`),
      bgRead?.result ?? closeStart.result,
    )

    const wsClose = rows.find(
      (row) => row.tool === 'ws_close' && inputValue(row, 'target') === WORKSPACE,
    )
    record(
      checks,
      'workspace.close-completes',
      wsClose !== undefined &&
        wsClose.status === 'completed' &&
        /clos|released/iu.test(wsClose.result),
      wsClose?.result ?? 'missing',
    )

    const afterClose = rowFor(rows, 'after-close-cwd=')
    record(
      checks,
      'workspace.close.drops-env-keeps-job-running',
      afterClose.status === 'completed' &&
        afterClose.result.includes(`after-close-cwd=${proj} project= daemon= end`) &&
        afterClose.result.includes('bg-survived-close'),
      afterClose.result,
    )

    const jobLists = rows.filter((row) => row.tool === 'job_ls')
    const killRows = rows.filter((row) => row.tool === 'job_kill')
    record(
      checks,
      'workspace.close.job-listed-and-killable-via-node',
      jobLists.length >= 2 &&
        
        jobLists[0]?.result.includes(`| ${TARGET} | ${closeJob} |`) &&
        
        killRows[0]?.result.startsWith(`cancellation requested for ${closeJob}`) &&
        
        jobLists[1]?.result.includes(`| ${closeJob} |`) &&
        !jobLists[1]?.result.includes(`| ${closeJob} | running |`),
      `lists=${jobLists.map((row) => row.result.slice(0, 200)).join(' | ')} kill=${killRows[0]?.result}`,
    )

    const closedRead = rows
      .filter(
        (row) =>
          row.tool === 'result_read' &&
          inputValue(row, 'target') === WORKSPACE &&
          inputValue(row, 'id') === closeJob,
      )
      .at(-1)
    record(
      checks,
      'workspace.close.result-boundary-recorded',
      closedRead !== undefined &&
        /^(?:target_invalid|ws_unknown):/u.test(closedRead.result) &&
        closedRead.result.includes('workspace_unknown'),
      closedRead?.result ?? 'missing',
      { result: closedRead?.result ?? null },
    )

    const timeoutRow = rowFor(rows, 'timeout-started')
    record(
      checks,
      'foreground.timeout-cancels',
      timeoutRow.result.startsWith('timeout:') &&
        timeoutRow.result.includes('"reason":"command_timeout"') &&
        timeoutRow.result.includes(`"timeout_ms":${FOREGROUND_TIMEOUT_MS}`) &&
        !timeoutRow.result.startsWith('[exit 0]'),
      timeoutRow.result,
    )
    const timeoutCheck = rowFor(rows, 'timeout-child-present')
    const timeoutProof = parseChildProof(timeoutCheck.result, 'timeout-child')
    record(
      checks,
      'foreground.timeout-kills-child-process',
      timeoutCheck.status === 'completed' &&
        childProofProven(timeoutCheck.result, 'timeout-child') &&
        timeoutProof.ready &&
        timeoutProof.pid !== undefined,
      timeoutCheck.result,
      { proof: timeoutProof },
    )

    const cancelStart = rowFor(rows, 'job-cancel-started')
    const cancelJob = jobIdOf(cancelStart)
    const readyRow = rowFor(rows, 'test -s job-ready.txt && test -s job-late.pid')
    const readyPid = parseReadyPid(readyRow.result, 'job-ready')
    const cancelKill = killRows.find((row) => inputValue(row, 'id') === cancelJob)
    const lateRow = rowFor(rows, 'job-late-present')
    const lateProof = parseChildProof(lateRow.result, 'job-late')
    const cancelRead = rows.find(
      (row) =>
        row.tool === 'result_read' &&
        inputValue(row, 'target') === TARGET &&
        inputValue(row, 'id') === cancelJob,
    )
    record(
      checks,
      'background.cancel-kills-child-and-keeps-result',
      readyRow.status === 'completed' &&
        readyRow.result.startsWith('[exit 0]') &&
        readyPid !== undefined &&
        readyRow.result.includes(`\njob-ready pid=${readyPid}`) &&
        !readyRow.result.includes('job-not-ready') &&
        cancelKill?.result.startsWith(`cancellation requested for ${cancelJob}`) === true &&
        childProofProven(lateRow.result, 'job-late') &&
        lateProof.pid === readyPid &&
        cancelRead !== undefined &&
        cancelRead.result.includes('job-cancel-started') &&
        !cancelRead.result.includes('job-late-child'),
      `ready=${readyRow.result} kill=${cancelKill?.result} late=${lateRow.result} read=${cancelRead?.result}`,
      { readyPid: readyPid ?? null, proof: lateProof },
    )

    const subagentRow = rows.find((row) => row.tool === 'subagent')
    const waitRow = rows.find(
      (row) => row.tool === 'wait' && Array.isArray(inputValue(row, 'subagents')),
    )
    record(
      checks,
      'subagent.started-and-settled',
      subagentRow?.status === 'completed' &&
        waitRow?.status === 'completed' &&
        /started subagent/u.test(subagentRow.result) &&
        /completed/u.test(waitRow.result),
      `${subagentRow?.result} | ${waitRow?.result}`,
    )

    const childResults = correlatedResults(lastMessages(dir, id, true))
    const childShell = childResults.find(
      (row) =>
        row.tool === 'shell' && row.args.target === 'ws:childws' && !row.args.run_in_background,
    )
    record(
      checks,
      'child.workspace-env',
      childShell?.content.includes(
        `child-shell-cwd=${childProj} project=from-direnv daemon= end`,
      ) === true,
      childShell?.content ?? 'missing',
    )
    const childJobCall = childResults.find(
      (result) =>
        result.tool === 'shell' &&
        result.args.run_in_background === true &&
        typeof result.args.command === 'string' &&
        result.args.command.includes('child-job.txt'),
    )
    const childJob =
      childJobCall === undefined
        ? undefined
        : /^started (\S+) \(bash\)/mu.exec(childJobCall.content)?.[1]
    const childMarker = rowFor(rows, 'childws/child-job.txt')
    record(
      checks,
      'agent-disposal.background-job-survives-with-env',
      childJob !== undefined &&
        childJobCall?.args.target === 'ws:childws' &&
        typeof childJobCall.args.command === 'string' &&
        childJobCall.args.command.includes('child-disposal-observed') &&
        childMarker.status === 'completed' &&
        childMarker.result.includes(`child-bg-cwd=${childProj} project=from-direnv daemon= end`),
      `${childMarker.result} job=${childJob ?? 'missing'}`,
    )
    const childJobList = rows.filter((row) => row.tool === 'job_ls').at(-1)
    const childRef = JSON.stringify({ target: TARGET, id: childJob })
    const waited = rows.find(
      (row) => row.tool === 'wait' && row.result.includes(`job ${childRef} (completed)`),
    )
    record(
      checks,
      'agent-disposal.child-job-recorded-under-node',
      childJob !== undefined &&
        waited !== undefined &&
        waited.status === 'completed' &&
        childJobList !== undefined &&
        childJobList.result.includes(`| ${TARGET} | ${childJob} | completed |`),
      `job=${childJob ?? 'missing'} list=${childJobList?.result ?? 'missing'}`,
    )

    const wsList = rows.find((row) => row.tool === 'ws_ls')
    const reopen = rows.filter((row) => row.tool === 'ws_open').at(-1)
    record(
      checks,
      'agent-disposal.releases-workspace-lease',
      wsList !== undefined &&
        !wsList.result.includes('childws') &&
        reopen !== undefined &&
        reopen.status === 'completed' &&
        reopen.result.includes('lifecycle=open') &&
        reopen.result.includes('holders=1'),
      `ws_ls=${wsList?.result ?? 'missing'} reopen=${reopen?.result ?? 'missing'}`,
    )

    const disconnectBg = rowFor(rows, 'bg-disconnect-start')
    const disconnectJob = jobIdOf(disconnectBg)
    const fgDisconnect = rowFor(rows, 'fg-disconnect-start')
    record(
      checks,
      'disconnect.foreground-reports-transport-loss',
      fgDisconnect.status === 'completed' &&
        fgDisconnect.result.startsWith('node_offline:') &&
        !fgDisconnect.result.startsWith('[exit'),
      fgDisconnect.result,
    )
    const offlineProbe = rowFor(rows, DISCONNECT_PROBE)
    record(
      checks,
      'disconnect.direct-call-while-offline',
      offlineProbe.status === 'completed' &&
        offlineProbe.result.startsWith('node_offline:') &&
        !offlineProbe.result.startsWith('[exit'),
      offlineProbe.result,
    )
    const reconnect = rowFor(rows, 'reconnect-cwd=')
    record(
      checks,
      'disconnect.reconnect-keeps-job-and-cancels-foreground-child',
      reconnect.status === 'completed' &&
        reconnect.result.includes(`reconnect-cwd=${proj}`) &&
        reconnect.result.includes('fg-child-absent') &&
        reconnect.result.includes('bg-disconnect-done'),
      reconnect.result,
    )
    const disconnectRef = JSON.stringify({ target: TARGET, id: disconnectJob })
    const disconnectWait = rows.find(
      (row) => row.tool === 'wait' && row.result.includes(`job ${disconnectRef} (completed)`),
    )
    record(
      checks,
      'disconnect.background-job-terminal-after-reconnect',
      disconnectWait !== undefined &&
        disconnectWait.status === 'completed' &&
        disconnectWait.result.includes(`job ${disconnectRef} (completed)`),
      disconnectWait?.result ?? 'missing',
    )
    const disconnectWaitIndex = disconnectWait === undefined ? -1 : rows.indexOf(disconnectWait)
    const disconnectList =
      disconnectWaitIndex === -1
        ? undefined
        : rows.slice(disconnectWaitIndex + 1).find((row) => row.tool === 'job_ls')
    record(
      checks,
      'disconnect.background-job-listed-completed',
      disconnectList !== undefined &&
        disconnectList.result.includes(`| ${TARGET} | ${disconnectJob} | completed |`),
      disconnectList?.result ?? 'missing',
    )
    const disconnectRead = rows.find(
      (row) =>
        row.tool === 'result_read' &&
        inputValue(row, 'target') === TARGET &&
        inputValue(row, 'id') === disconnectJob,
    )
    record(
      checks,
      'disconnect.background-job-result-readable-after-reconnect',
      disconnectRead !== undefined &&
        disconnectRead.status === 'completed' &&
        disconnectRead.result.includes('bg-disconnect-start') &&
        disconnectRead.result.includes('bg-disconnect-done'),
      disconnectRead?.result ?? 'missing',
    )
    const parentTranscript = lastMessages(dir, id, false)
      .filter((message) => message.role === 'user')
      .map((message) =>
        typeof message.content === 'string' ? message.content : JSON.stringify(message.content),
      )
      .join('\n')
    record(
      checks,
      'disconnect.completion-notice-bound-to-job',
      parentTranscript.split(`[job finished] job ${disconnectJob} finished (completed, exit 0`)
        .length === 2 &&
        parentTranscript.includes(
          `read: result_read { target: "${TARGET}", id: "${disconnectJob}", selector: ["-200"] }`,
        ) &&
        (childJob === undefined ||
          !parentTranscript.includes(`[job finished] job ${childJob} finished`)),
      parentTranscript.slice(-1200),
    )
    const alive = nodeProc.exitCode === null && nodeProc.signalCode === null
    record(
      checks,
      'disconnect.same-weaved-process-reconnected',
      alive && logCount(nodeLog, 'weaved: authenticated') >= 2 && link.dropped() >= 1,
      `alive=${alive} authLines=${logCount(nodeLog, 'weaved: authenticated')} dropped=${link.dropped()}`,
    )

    fs.writeFileSync(
      path.join(dir, 'tool-calls.jsonl'),
      rows.map((row) => JSON.stringify(row)).join('\n') + '\n',
    )
    fs.writeFileSync(
      logs + '/lifecycle-evidence.json',
      `${JSON.stringify(
        {
          closeJob,
          cancelJob,
          disconnectJob,
          ...(childJob === undefined ? {} : { childJob }),
          authLines: logCount(nodeLog, 'weaved: authenticated'),
          dropped: link.dropped(),
        },
        null,
        2,
      )}\n`,
    )
    finishChecks(checks, logs)
  } finally {
    cancelled = true
    try {
      await Promise.all([stop(dshProc), stop(nodeProc), stop(providerProc)])
      await disconnectWatcher?.catch(() => undefined)
      await link?.close()
    } finally {
      process.off('exit', cleanup)
      const stopped = cleanup()
      await waitCondition(
        () => stopped.every((pid) => !processAlive(pid)),
        'scratch cleanup',
        1000,
        () => false,
      )
    }
    for (const file of fs.readdirSync(dir)) {
      if (
        !file.endsWith('.log') &&
        !file.endsWith('.ndjson') &&
        !file.startsWith(`${id}-request`) &&
        !['surface.json', 'tool-calls.jsonl'].includes(file)
      )
        continue
      fs.copyFileSync(path.join(dir, file), path.join(logs, file))
    }
  }
}

/** R3 cases for the registered net CLI. */
export const lifecycleCases: Record<string, (test: Case) => Promise<void>> = {
  lifecycle: lifecycleCase,
}
