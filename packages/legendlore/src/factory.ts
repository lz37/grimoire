import { existsSync, readdirSync } from 'node:fs'

import { MemoryError } from '#legendlore/common/errors'
import { ProviderError } from '#legendlore/common/remote'
import { Ledger } from '#legendlore/ledger/ledger'
import { HindsightProvider } from '#legendlore/providers/hindsight/provider'
import { LocalProvider } from '#legendlore/providers/local/provider'
import { LegendLore } from '#legendlore/store'

import type { MemoryOptions } from '#legendlore/common/config'
import type { MemoryDelivery } from '#legendlore/common/delivery'
import type { MemoryService } from '#legendlore/common/memory'
import type { MemoryProvider } from '#legendlore/common/provider'

interface ProviderConstructor {
  readonly id: string
  new (directory: string, options: MemoryOptions['options']): MemoryProvider
}

const providers: readonly ProviderConstructor[] = [HindsightProvider]

export function compose(primary: MemoryProvider, delivery?: MemoryDelivery): MemoryService {
  return new LegendLore(primary, delivery)
}

export function createMemoryService(
  directory: string,
  config: MemoryOptions = {},
  delivery?: MemoryDelivery,
): MemoryService {
  if ('fallback' in config) {
    throw new MemoryError(
      'scope_invalid',
      'memory.fallback was removed. Back up the ledger and preview migration before selecting direct or durable delivery.',
    )
  }
  if (
    existsSync(directory) &&
    readdirSync(directory).some((name) => /^legend-dual-[a-f0-9]{16}\.sqlite$/u.test(name))
  ) {
    process.emitWarning(
      'Legacy memory ledger detected; no pending tasks or original text imported. Stop old writers, back up and inspect with legendlore-migrate. See docs/memory-upgrade.md.',
      { code: 'LEGENDLORE_MIGRATION' },
    )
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
