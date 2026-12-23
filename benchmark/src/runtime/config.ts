import type { Task } from '../tasks/catalog.ts'

export const RUN_PORT = 43856
export const PROVIDER_PORT = 43857
export const REVIEW_LIMIT = 8

export function solveLimit(task: Task) {
  return task === 'computer' ? 12 : 9
}

export interface BenchmarkConfig {
  readonly live: boolean
  readonly mode: 'live' | 'smoke'
  readonly model: string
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
  return {
    live,
    mode: live ? 'live' : 'smoke',
    model: live ? (env.GRIMOIRE_E2E_MODEL ?? 'deepseek-v4.1-flash') : 'grimoire-smoke',
    gateway: env.LITELLM_BASE_URL?.replace(/\/+$/u, '').replace(/\/v1$/u, ''),
    key: env.LITELLM_API_KEY,
  }
}
