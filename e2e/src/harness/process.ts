// Every child process one run starts, and the two ways a run ends it.
//
// Importing this module installs the exit and SIGINT hooks, so a thrown scenario
// can never leave a `weaved`, a stub provider, or a `dsh` behind.
import type { ChildProcess, SpawnOptions } from 'node:child_process'
import { spawn } from 'node:child_process'

const children = new Set<ChildProcess>()

/** Spawn one child and remember it for the exit hook. */
export function start(
  command: string,
  args: readonly string[],
  options: SpawnOptions = {},
): ChildProcess {
  const child = spawn(command, [...args], { stdio: ['ignore', 'pipe', 'pipe'], ...options })
  children.add(child)
  child.on('exit', () => children.delete(child))
  return child
}

/** Kill every child this run started. Called on exit and on a thrown scenario. */
export function killAll(): void {
  for (const child of children) {
    try {
      child.kill('SIGKILL')
    } catch {
      // already gone
    }
  }
  children.clear()
}

process.on('exit', killAll)
process.on('SIGINT', () => {
  killAll()
  process.exit(130)
})

export interface RunResult {
  readonly code: number | null
  readonly stdout: string
  readonly stderr: string
}

/** Run one command to completion and return its result. */
export function runSync(
  command: string,
  args: readonly string[],
  options: SpawnOptions = {},
): Promise<RunResult> {
  const { promise, resolve, reject } = Promise.withResolvers<RunResult>()
  const child = start(command, args, options)
  let stdout = ''
  let stderr = ''
  child.stdout?.on('data', (chunk: Buffer) => {
    stdout += chunk.toString('utf8')
  })
  child.stderr?.on('data', (chunk: Buffer) => {
    stderr += chunk.toString('utf8')
  })
  child.on('error', reject)
  child.on('exit', (code) => resolve({ code, stdout, stderr }))
  return promise
}
