import { FactProvider } from '#legendlore/facts/provider'
import { Ledger } from '#legendlore/ledger/ledger'
import { HindsightClient } from '#legendlore/providers/hindsight/client'
import { connection } from '#legendlore/providers/hindsight/config'

import type { MemoryOptions } from '#legendlore/common/config'
import type { BankContinuity } from '#legendlore/providers/hindsight/bank'
import type { HindsightConnection } from '#legendlore/providers/hindsight/config'

function openLedger(directory: string, options: HindsightConnection, fallback: boolean): Ledger {
  const isolated = options.bankMode === 'per-space'
  const observed = isolated ? new Set<string>() : undefined
  const continuity: BankContinuity | undefined =
    observed === undefined
      ? undefined
      : {
          fenced(bankId) {
            return (
              observed.has(bankId) ||
              ledger.db.prepare('SELECT 1 FROM meta WHERE key = ?').get(bankId) !== undefined
            )
          },
          reserve(bankId) {
            // The durable fence also covers other processes and a lost creation reply.
            return ledger.write(
              (db) =>
                Number(
                  db
                    .prepare("INSERT OR IGNORE INTO meta (key, value) VALUES (?, 'provisioning')")
                    .run(bankId).changes,
                ) === 1,
            )
          },
          releaseUnsent(bankId) {
            ledger.write((db) =>
              db.prepare("DELETE FROM meta WHERE key = ? AND value = 'provisioning'").run(bankId),
            )
          },
          remember(bankId) {
            if (observed.has(bankId)) return
            ledger.write((db) =>
              db
                .prepare(
                  "INSERT INTO meta (key, value) VALUES (?, 'owned') ON CONFLICT(key) DO UPDATE SET value = 'owned'",
                )
                .run(bankId),
            )
            observed.add(bankId)
          },
        }
  const ledger: Ledger = new Ledger(directory, {
    name: HindsightProvider.id,
    // Keep the legacy domain byte-for-byte; independent banks never see its work queue.
    namespace: isolated
      ? `${options.url}\0${options.bank}\0per-space`
      : `${options.url}\0${options.bank}`,
    fallback,
    client: new HindsightClient(options, continuity),
  })
  return ledger
}

export class HindsightProvider extends FactProvider {
  static readonly id = 'hindsight'
  readonly requestTimeoutMs?: number
  readonly recoverDuringRecall: boolean

  constructor(directory: string, settings: MemoryOptions['options'], fallback: boolean) {
    const options = connection(settings)
    super(openLedger(directory, options, fallback))
    if (options.timeoutMs !== undefined) this.requestTimeoutMs = options.timeoutMs
    // A read in an independent space must not create its bank via queued work.
    this.recoverDuringRecall = options.bankMode !== 'per-space'
  }
}
