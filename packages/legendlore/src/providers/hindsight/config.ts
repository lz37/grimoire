import { MemoryError } from '#legendlore/common/errors'
import { ProviderError } from '#legendlore/common/remote'
import { parseSourceDomain } from '#legendlore/common/source-domain'

export interface HindsightConnection {
  url: string
  bank: string
  apiKey?: string
  timeoutMs?: number
  /** Trusted cross-client domain: all three identity fields or none at all. */
  namespace?: string
  writer?: string
  sourceKey?: string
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
  const removed = ['singleTagGuard', 'rawlessBankGuard', 'bankMode', 'provisionBanks'].filter(
    (key) => key in options,
  )
  if (removed.length > 0) {
    throw new MemoryError(
      'scope_invalid',
      `Remove ${removed.map((key) => `memory.options.${key}`).join(' and ')}; the options were removed.`,
    )
  }
  const { url, bank, apiKey, timeoutMs, namespace, writer, sourceKey, ...unknown } = options
  if (
    typeof url !== 'string' ||
    typeof bank !== 'string' ||
    (apiKey !== undefined && typeof apiKey !== 'string') ||
    (timeoutMs !== undefined && typeof timeoutMs !== 'number') ||
    (namespace !== undefined && typeof namespace !== 'string') ||
    (writer !== undefined && typeof writer !== 'string') ||
    (sourceKey !== undefined && typeof sourceKey !== 'string') ||
    Object.keys(unknown).length
  ) {
    throw new MemoryError(
      'scope_invalid',
      'Invalid Hindsight options: expected url, bank and optional apiKey, timeoutMs, namespace, writer, sourceKey',
    )
  }
  try {
    parseSourceDomain({ namespace, writer, sourceKey, apiKey })
  } catch (error) {
    if (error instanceof ProviderError) throw new MemoryError('scope_invalid', error.message)
    throw error
  }
  return {
    url,
    bank,
    apiKey,
    timeoutMs,
    namespace,
    writer,
    sourceKey,
  }
}
