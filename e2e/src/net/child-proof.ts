import fs from 'node:fs'
import path from 'node:path'

import { object } from '../harness/arguments.ts'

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
      if (!object(error) || error['code'] !== 'ESRCH') throw error
    }
  }
  return owned
}
