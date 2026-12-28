import { MemoryError } from '#legendlore/common/errors'

export interface HindsightConnection {
  url: string
  bank: string
  bankMode?: 'shared' | 'per-space'
  apiKey?: string
  timeoutMs?: number
  /** Operator attests database-enforced singleton tags and same-tag observation proof. */
  singleTagGuard?: boolean
  /** Operator attests raw document and chunk storage was prohibited since Bank creation. */
  rawlessBankGuard?: boolean
}

// Neither a path delimiter nor a dot segment can be literal in a Hindsight route.
export function pathSegment(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.trim() !== '' &&
    value !== '.' &&
    value !== '..' &&
    !/[\\/\0]/u.test(value)
  )
}

export function connection(options: Record<string, unknown> = {}): HindsightConnection {
  const { url, bank, bankMode, apiKey, timeoutMs, singleTagGuard, rawlessBankGuard, ...unknown } =
    options
  if (
    typeof url !== 'string' ||
    typeof bank !== 'string' ||
    (bankMode !== undefined && bankMode !== 'shared' && bankMode !== 'per-space') ||
    (apiKey !== undefined && typeof apiKey !== 'string') ||
    (timeoutMs !== undefined && typeof timeoutMs !== 'number') ||
    (singleTagGuard !== undefined && typeof singleTagGuard !== 'boolean') ||
    (rawlessBankGuard !== undefined && typeof rawlessBankGuard !== 'boolean') ||
    Object.keys(unknown).length
  ) {
    throw new MemoryError(
      'scope_invalid',
      'Invalid Hindsight options: expected url, bank and optional bankMode, apiKey, timeoutMs, singleTagGuard, rawlessBankGuard',
    )
  }
  return { url, bank, bankMode, apiKey, timeoutMs, singleTagGuard, rawlessBankGuard }
}
