import { MemoryError } from '#legendlore/common/errors'
import { ProviderError } from '#legendlore/common/remote'
import { Ledger } from '#legendlore/ledger/ledger'
import { HindsightProvider } from '#legendlore/providers/hindsight/provider'
import { LocalProvider } from '#legendlore/providers/local/provider'
import { LegendLore } from '#legendlore/store'

import type { MemoryOptions } from '#legendlore/common/config'
import type { MemoryService } from '#legendlore/common/memory'
import type { MemoryProvider } from '#legendlore/common/provider'

interface ProviderConstructor {
  readonly id: string
  new (directory: string, options: MemoryOptions['options'], fallback: boolean): MemoryProvider
}

const providers: readonly ProviderConstructor[] = [HindsightProvider]

export function compose(primary: MemoryProvider): MemoryService {
  const fallback = primary.ledger.mode === 'dual' ? new LocalProvider(primary.ledger) : undefined
  return new LegendLore(primary, fallback)
}

export function createMemoryService(directory: string, config: MemoryOptions = {}): MemoryService {
  const { provider = 'local', options, fallback, ...unknown } = config
  if (
    Object.keys(unknown).length ||
    (fallback !== undefined && typeof fallback !== 'boolean') ||
    (options !== undefined &&
      (options === null || typeof options !== 'object' || Array.isArray(options)))
  ) {
    throw new MemoryError(
      'scope_invalid',
      'Expected memory provider, options and optional fallback',
    )
  }
  if (provider === 'local') {
    if (options && Object.keys(options).length) {
      throw new MemoryError('scope_invalid', 'Local memory does not accept provider options')
    }
    return compose(new LocalProvider(new Ledger(directory)))
  }
  const Provider = providers.find((entry) => entry.id === provider)
  if (!Provider) throw new MemoryError('scope_invalid', 'Unknown memory provider')
  try {
    return compose(new Provider(directory, options, fallback ?? true))
  } catch (error) {
    if (error instanceof ProviderError) throw new MemoryError('scope_invalid', error.message)
    throw error
  }
}
