import { createHmac } from 'node:crypto'

import { parseSourceDomain } from '#legendlore/common/source-domain'
import { FactProvider } from '#legendlore/facts/provider'
import { Ledger } from '#legendlore/ledger/ledger'
import { HindsightClient } from '#legendlore/providers/hindsight/client'
import { connection } from '#legendlore/providers/hindsight/config'

import type { MemoryOptions } from '#legendlore/common/config'
import type { HindsightConnection } from '#legendlore/providers/hindsight/config'

function openLedger(directory: string, options: HindsightConnection): Ledger {
  const domain = parseSourceDomain(options)
  // Changing the trust key must not claim or acknowledge the old writer's queue.
  const shared =
    domain === undefined
      ? ''
      : '\0shared\0' +
        createHmac('sha256', domain.sourceKey)
          .update(JSON.stringify(['ledger-domain-v1', domain.namespace, domain.writer]))
          .digest('hex')
  const ledger: Ledger = new Ledger(directory, {
    name: HindsightProvider.id,
    // Keep the standalone domain byte-for-byte; shared identity adds the trusted namespace and writer.
    namespace: `${options.url}\0${options.bank}${shared}`,
    client: new HindsightClient(options),
    ...(domain === undefined ? {} : { domain }),
  })
  return ledger
}

export class HindsightProvider extends FactProvider {
  static readonly id = 'hindsight'
  static readonly capabilities = { sourceDelete: true } as const
  readonly capabilities = HindsightProvider.capabilities
  readonly requestTimeoutMs?: number

  constructor(directory: string, settings: MemoryOptions['options']) {
    const options = connection(settings)
    super(openLedger(directory, options), options)
    if (options.timeoutMs !== undefined) this.requestTimeoutMs = options.timeoutMs
  }
}
