import { tasks } from '../tasks/catalog.ts'

import type { Task } from '../tasks/catalog.ts'

export type BenchmarkEntry = 'baseline' | 'paired' | 'memory'
export type PairedArm = 'direct' | 'code-mode' | 'bridge'

export const RUN_PORT = 43856
export const PROVIDER_PORT = 43857
export const REVIEW_LIMIT = 8
export const DELEGATED_SOLVE_LIMIT = 16

export function solveLimit(task: Task) {
  if (task === 'memory') return 24
  return task === 'computer' || task === 'drift' || task === 'impact' ? 12 : 9
}

export function pairedArms(task: Task): readonly PairedArm[] | undefined {
  if (task === 'drift' || task === 'impact') return ['direct', 'code-mode']
  if (task === 'cli') return ['direct', 'bridge']
  return undefined
}

export interface BenchmarkConfig {
  readonly live: boolean
  readonly mode: 'live' | 'smoke'
  readonly model: string
  readonly maxTokens: Readonly<Record<Task, number>>
  readonly gateway: string | undefined
  readonly key: string | undefined
}

// Pure reader: importing a module never starts work, mutates the environment or
// creates artifacts. The CLI removes gateway credentials after capturing them.
export function benchmarkConfig(
  env: Readonly<Record<string, string | undefined>> = process.env,
  argv: readonly string[] = process.argv,
): BenchmarkConfig {
  const live = argv.includes('--live')
  const maxTokens: Record<Task, number> = {
    code: 2048,
    cli: 2048,
    computer: 1536,
    repair: 4096,
    drift: 4096,
    impact: 4096,
    memory: 4096,
  }
  if (live) {
    for (const task of tasks) {
      const name = `BENCH_MAX_TOKENS_${task.toUpperCase()}`
      const value = env[name]
      if (value === undefined) continue
      const limit = Number(value)
      if (!/^[1-9]\d*$/u.test(value) || limit > 8192)
        throw new Error(`${name} must be an integer from 1 to 8192`)
      maxTokens[task] = limit
    }
  }
  return {
    live,
    maxTokens,
    mode: live ? 'live' : 'smoke',
    model: live ? (env.GRIMOIRE_E2E_MODEL ?? 'deepseek-v4.1-flash') : 'grimoire-smoke',
    gateway: env.LITELLM_BASE_URL?.replace(/\/+$/u, '').replace(/\/v1$/u, ''),
    key: env.LITELLM_API_KEY,
  }
}
