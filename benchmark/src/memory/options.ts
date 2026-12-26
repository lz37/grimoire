import { defaultArms, memoryArm } from './arms.ts'
import { MEMORY_CASE_IDS, memoryCase } from './cases.ts'

import type { MemoryArmId, RealHindsightConfig } from './arms.ts'
import type { MemoryCaseId } from './cases.ts'

export const LIVE_DEFAULT_CASES: readonly MemoryCaseId[] = [
  'explore',
  'conflict',
  'isolation',
  'forgotten',
]
export const LIVE_TASK_LIMIT_DEFAULT = 10

export interface MemorySelectionInput {
  readonly live: boolean
  readonly casesArg?: string
  readonly armsArg?: string
  readonly taskLimitArg?: string
  readonly hindsightArg?: string
  readonly bankArg?: string
  readonly singleTagGuard?: boolean
  readonly env?: Readonly<Record<string, string | undefined>>
}

export interface ResolvedMemoryOptions {
  readonly live: boolean
  readonly cases: readonly MemoryCaseId[]
  readonly arms: readonly MemoryArmId[]
  readonly taskLimit: number | undefined
  readonly real?: RealHindsightConfig
  readonly readyTimeoutMs: number
  readonly plannedDshTasks: number
  readonly notExecutedArms: readonly MemoryArmId[]
}

function list(value: string, label: string): string[] {
  const values = value
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0)
  if (values.length === 0) throw new Error(`${label} requires at least one value`)
  return [...new Set(values)]
}

function loopbackBase(value: string): string {
  const url = URL.parse(value)
  if (
    url === null ||
    (url.protocol !== 'http:' && url.protocol !== 'https:') ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new Error('Real Hindsight must be an explicit http(s) loopback URL without credentials')
  }
  const host = url.hostname.replace(/^\[|\]$/gu, '')
  if (host !== '127.0.0.1' && host !== 'localhost' && host !== '::1')
    throw new Error('Real Hindsight must point to an isolated loopback address')
  return `${url.origin}${url.pathname.replace(/\/+$/u, '')}`
}

export function resolveMemoryOptions(input: MemorySelectionInput): ResolvedMemoryOptions {
  const env = input.env ?? process.env
  const envUrl = env.BENCH_MEMORY_HINDSIGHT_URL
  const envBank = env.BENCH_MEMORY_HINDSIGHT_BANK
  const rawUrl = input.hindsightArg ?? envUrl
  const rawBank = input.bankArg ?? envBank
  if ((rawUrl === undefined) !== (rawBank === undefined))
    throw new Error('Real Hindsight requires both --hindsight/URL and --bank')
  if (rawBank !== undefined && (rawBank.trim().length === 0 || /[/\\?#*]/u.test(rawBank)))
    throw new Error('--bank must be a single non-empty path segment without wildcards')
  if (input.singleTagGuard === true && (rawUrl === undefined || rawBank === undefined))
    throw new Error(
      '--single-tag-guard requires explicit --hindsight and --bank for the guarded lab',
    )
  const apiKey = env.BENCH_MEMORY_HINDSIGHT_API_KEY
  const real: RealHindsightConfig | undefined =
    rawUrl === undefined || rawBank === undefined
      ? undefined
      : {
          url: loopbackBase(rawUrl),
          bank: rawBank,
          ...(apiKey === undefined || apiKey.length === 0 ? {} : { apiKey }),
          timeoutMs: (() => {
            const raw = env.BENCH_MEMORY_HINDSIGHT_TIMEOUT_MS
            if (raw === undefined) return 5000
            if (!/^[1-9]\d*$/u.test(raw) || Number(raw) > 2_147_483_647)
              throw new Error('BENCH_MEMORY_HINDSIGHT_TIMEOUT_MS must be a positive safe integer')
            return Number(raw)
          })(),
          singleTagGuard: input.singleTagGuard === true,
        }

  const cases: readonly MemoryCaseId[] =
    input.casesArg === undefined
      ? input.live
        ? LIVE_DEFAULT_CASES
        : MEMORY_CASE_IDS
      : (() => {
          const values = list(input.casesArg, '--cases')
          for (const value of values) memoryCase(value)
          return values as MemoryCaseId[]
        })()

  const arms: readonly MemoryArmId[] =
    input.armsArg === undefined
      ? defaultArms(input.live, real !== undefined)
      : list(input.armsArg, '--arms').map((value) => memoryArm(value))

  let taskLimit: number | undefined
  if (input.taskLimitArg !== undefined) {
    if (!/^[1-9]\d*$/u.test(input.taskLimitArg))
      throw new Error('--task-limit must be a positive integer counting independent dsh tasks')
    taskLimit = Number(input.taskLimitArg)
  } else if (input.live) {
    taskLimit = LIVE_TASK_LIMIT_DEFAULT
  }

  const runnable = arms.filter((arm) => arm !== 'hindsight-real' || real !== undefined)
  const notExecutedArms = arms.filter((arm) => arm === 'hindsight-real' && real === undefined)
  const plannedDshTasks = cases.length * runnable.length
  if (taskLimit !== undefined && plannedDshTasks > taskLimit)
    throw new Error(
      `Planned independent dsh tasks (${cases.length} cases × ${runnable.length} arms = ${plannedDshTasks}) ` +
        `exceed --task-limit=${taskLimit}; select fewer --cases/--arms or raise the budget explicitly`,
    )
  const readyRaw = env.BENCH_MEMORY_READY_TIMEOUT_MS
  if (readyRaw !== undefined && (!/^[1-9]\d*$/u.test(readyRaw) || Number(readyRaw) > 2_147_483_647))
    throw new Error('BENCH_MEMORY_READY_TIMEOUT_MS must be a positive safe integer')
  const readyTimeoutMs = readyRaw === undefined ? 60_000 : Number(readyRaw)
  return {
    live: input.live,
    cases,
    arms,
    taskLimit,
    real,
    readyTimeoutMs,
    plannedDshTasks,
    notExecutedArms,
  }
}
