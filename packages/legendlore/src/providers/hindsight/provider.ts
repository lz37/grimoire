import { FactProvider } from '#legendlore/facts/provider'
import { Ledger } from '#legendlore/ledger/ledger'
import { HindsightClient } from '#legendlore/providers/hindsight/client'
import { connection } from '#legendlore/providers/hindsight/config'

import type { MemoryOptions } from '#legendlore/common/config'

export class HindsightProvider extends FactProvider {
  static readonly id = 'hindsight'

  constructor(directory: string, settings: MemoryOptions['options'], fallback: boolean) {
    const options = connection(settings)
    super(
      new Ledger(directory, {
        name: HindsightProvider.id,
        // Existing deployments partition by endpoint, bank and mode; never by API key.
        namespace: `${options.url}\0${options.bank}`,
        fallback,
        client: new HindsightClient(options),
      }),
    )
  }
}
