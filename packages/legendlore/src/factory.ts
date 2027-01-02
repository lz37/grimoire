import { MemoryError } from '#legendlore/common/errors'
import { recordCapabilities } from '#legendlore/common/memory'
import { ProviderError } from '#legendlore/common/remote'
import { Ledger } from '#legendlore/ledger/ledger'
import { HindsightProvider } from '#legendlore/providers/hindsight/provider'
import { LocalProvider } from '#legendlore/providers/local/provider'
import { LegendLore } from '#legendlore/store'

import type { MemoryOptions } from '#legendlore/common/config'
import type { MemoryDelivery } from '#legendlore/common/delivery'
import type { MemoryCapabilities, MemoryService } from '#legendlore/common/memory'
import type { MemoryProvider } from '#legendlore/common/provider'

interface ProviderConstructor {
  readonly id: string
  readonly capabilities: MemoryCapabilities
  new (directory: string, options: MemoryOptions['options']): MemoryProvider
}

const providers: readonly ProviderConstructor[] = [HindsightProvider]

/** Catalog assembly must not open a ledger or establish a service connection. */
export function memoryCapabilities({ provider }: MemoryOptions = {}): MemoryCapabilities {
  // A provider grants only its declared extensions. Opening it still validates the config.
  return providers.find((entry) => entry.id === provider)?.capabilities ?? recordCapabilities
}

export function compose(primary: MemoryProvider, delivery?: MemoryDelivery): MemoryService {
  return new LegendLore(primary, delivery)
}

export function createMemoryService(
  directory: string,
  config: MemoryOptions = {},
  delivery?: MemoryDelivery,
): MemoryService {
  if ('fallback' in config) {
    throw new MemoryError('scope_invalid', 'memory.fallback was removed.')
  }
  const { provider = 'local', options, ...unknown } = config
  if (
    Object.keys(unknown).length ||
    (options !== undefined &&
      (options === null || typeof options !== 'object' || Array.isArray(options)))
  ) {
    throw new MemoryError('scope_invalid', 'Expected memory provider and options')
  }
  if (provider === 'local') {
    if (delivery || (options && Object.keys(options).length)) {
      throw new MemoryError(
        'scope_invalid',
        'Local memory does not accept delivery or provider options',
      )
    }
    return compose(new LocalProvider(new Ledger(directory)))
  }
  const Provider = providers.find((entry) => entry.id === provider)
  if (!Provider) throw new MemoryError('scope_invalid', 'Unknown memory provider')
  try {
    return compose(new Provider(directory, options), delivery)
  } catch (error) {
    if (error instanceof ProviderError) throw new MemoryError('scope_invalid', error.message)
    throw error
  }
}
