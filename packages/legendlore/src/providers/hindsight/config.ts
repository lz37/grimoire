import { MemoryError } from '#legendlore/common/errors'

export interface HindsightConnection {
  url: string
  bank: string
  apiKey?: string
  timeoutMs?: number
  /** Operator attests database-enforced singleton tags and same-tag observation proof. */
  singleTagGuard?: boolean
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
  const { url, bank, apiKey, timeoutMs, singleTagGuard, ...unknown } = options
  if (
    typeof url !== 'string' ||
    typeof bank !== 'string' ||
    (apiKey !== undefined && typeof apiKey !== 'string') ||
    (timeoutMs !== undefined && typeof timeoutMs !== 'number') ||
    (singleTagGuard !== undefined && typeof singleTagGuard !== 'boolean') ||
    Object.keys(unknown).length
  ) {
    throw new MemoryError(
      'scope_invalid',
      'Invalid Hindsight options: expected url, bank and optional apiKey, timeoutMs, singleTagGuard',
    )
  }
  return { url, bank, apiKey, timeoutMs, singleTagGuard }
}
