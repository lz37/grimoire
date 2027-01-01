import { MemoryError } from '#legendlore/common/errors'
import { ProviderError } from '#legendlore/common/remote'
import { parseSourceDomain } from '#legendlore/common/source-domain'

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
  /** Trusted cross-client domain: all three identity fields or none at all. */
  namespace?: string
  writer?: string
  sourceKey?: string
  /** Only the explicit configured owner may provision per-space Banks in a shared domain. */
  provisionBanks?: boolean
  migrationCatalog?: string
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
  const {
    url,
    bank,
    bankMode,
    apiKey,
    timeoutMs,
    singleTagGuard,
    rawlessBankGuard,
    namespace,
    writer,
    sourceKey,
    provisionBanks,
    migrationCatalog,
    ...unknown
  } = options
  if (
    typeof url !== 'string' ||
    typeof bank !== 'string' ||
    (bankMode !== undefined && bankMode !== 'shared' && bankMode !== 'per-space') ||
    (apiKey !== undefined && typeof apiKey !== 'string') ||
    (timeoutMs !== undefined && typeof timeoutMs !== 'number') ||
    (singleTagGuard !== undefined && typeof singleTagGuard !== 'boolean') ||
    (rawlessBankGuard !== undefined && typeof rawlessBankGuard !== 'boolean') ||
    (namespace !== undefined && typeof namespace !== 'string') ||
    (writer !== undefined && typeof writer !== 'string') ||
    (sourceKey !== undefined && typeof sourceKey !== 'string') ||
    (provisionBanks !== undefined && typeof provisionBanks !== 'boolean') ||
    (migrationCatalog !== undefined &&
      (typeof migrationCatalog !== 'string' || !migrationCatalog.trim() || !namespace)) ||
    Object.keys(unknown).length
  ) {
    throw new MemoryError(
      'scope_invalid',
      'Invalid Hindsight options: expected url, bank and optional bankMode, apiKey, timeoutMs, singleTagGuard, rawlessBankGuard, namespace, writer, sourceKey, provisionBanks',
    )
  }
  try {
    parseSourceDomain({ namespace, writer, sourceKey, provisionBanks, apiKey })
  } catch (error) {
    if (error instanceof ProviderError) throw new MemoryError('scope_invalid', error.message)
    throw error
  }
  return {
    url,
    bank,
    bankMode,
    apiKey,
    timeoutMs,
    singleTagGuard,
    rawlessBankGuard,
    namespace,
    writer,
    sourceKey,
    provisionBanks,
    migrationCatalog,
  }
}
