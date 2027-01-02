import { ProviderError } from '#legendlore/common/remote'
import { ReadCache } from '#legendlore/facts/read-cache'
import { acceptRemoteRecall, remoteRecordEligible } from '#legendlore/facts/recall'
import { observedFacts } from '#legendlore/ledger/fact-claims'
import { findSource, isSourceInvalid } from '#legendlore/ledger/sqlite'

import type { Action, ProviderRecall } from '#legendlore/common/provider'
import type { RemoteContext, RemoteRecord, RemoteScope } from '#legendlore/common/remote'
import type { LegendContext } from '#legendlore/common/types'
import type { Ledger } from '#legendlore/ledger/ledger'

/** Only store dependency metadata. A suppressed sibling may invalidate another hit on this page. */
async function loadRecords(
  ledger: Ledger,
  scope: RemoteScope,
  query: string | undefined,
  limit: number,
  accept: (record: RemoteRecord) => boolean,
): Promise<RemoteRecord[]> {
  const facts = new Map<string, { revision: string; space: string; source: string }>()
  const suppressed = new Set<string>()
  scope.observe = (row) => {
    const source = row.sources[0]?.id ?? row.externalDocument
    if (row.kind !== 'fact' || (!source && !row.revision)) return
    const space = row.space ?? scope.key
    if (source && isSourceInvalid(ledger.db, space, source)) suppressed.add(row.id)
    if (row.revision || !facts.has(row.id))
      facts.set(row.id, { revision: row.revision ?? '', space, source: source ?? row.id })
  }
  const records = await ledger
    .remote()
    .recall(
      scope,
      query,
      limit,
      (row) => !row.unresolvedFactIds?.some((id) => suppressed.has(id)) && accept(row),
    )
  await scope.verify()
  scope.check()
  if (facts.size)
    ledger.write((db) => {
      const observe = observedFacts(db)
      for (const [id, fact] of facts) observe.run(id, fact.revision, fact.space, fact.source)
    })
  return records
}

/** One storage domain. A write fences all intersecting selections, including reads still in flight. */
export class FactReads {
  readonly #ledger: Ledger
  readonly #queries: ReadCache<RemoteRecord[]>
  readonly #models: ReadCache<RemoteContext[]>
  readonly #shutdown = new AbortController()

  constructor(ledger: Ledger, recallMs: number, modelsMs: number) {
    this.#ledger = ledger
    this.#queries = new ReadCache(recallMs)
    this.#models = new ReadCache(modelsMs)
  }

  close(): void {
    this.#queries.close()
    this.#models.close()
    this.#shutdown.abort()
  }

  async recall(
    ctx: LegendContext,
    query: string | undefined,
    limit: number,
    options: Action<'recall'>,
  ): Promise<ProviderRecall> {
    const ledger = this.#ledger
    const remote = ledger.remote()
    const scope = ledger.remoteScope(ctx)
    scope.automatic = options.automatic === true
    scope.manage = ctx.canWrite && !scope.automatic
    if (scope.manage) {
      scope.owns = (source) => {
        if (source.externalDocument !== undefined || source.space !== ctx.space) return false
        if (ledger.domain) return source.origin === scope.origin && source.writer === scope.writer
        return findSource(ledger.db, ctx.space, source.id)?.revision === source.revision
      }
    }
    const enhance = scope.automatic ? options.enhance : undefined
    const snapshot = ledger.snapshotKey
    const epoch = ledger.mutation
    const selection = [
      epoch,
      ctx.space,
      scope.match,
      ctx.binding,
      ctx.nodeId,
      scope.harness,
      scope.manage,
      scope.automatic,
      enhance,
      limit,
    ]
    const accept = (record: RemoteRecord) =>
      remoteRecordEligible(ledger, ctx.space, record, ctx.match)
    const fresh = () => !ledger.closed && ledger.mutation === epoch
    const refresh = options.refresh === true
    const key = JSON.stringify([...selection, query])
    const records = await this.#queries.read(
      key,
      scope,
      refresh,
      (shared) => loadRecords(ledger, shared, query, limit, accept),
      (rows) => fresh() && rows.every((row) => !row.managementIncomplete && accept(row)),
    )
    let background: RemoteContext[] | undefined
    let disproved: Set<string> | undefined
    if (enhance && remote.enhance && !ctx.enhancementSignal?.aborted && fresh()) {
      const synthesize = remote.enhance.bind(remote)
      const signals = [ctx.signal, this.#shutdown.signal]
      if (ctx.enhancementSignal) signals.push(ctx.enhancementSignal)
      const signal = AbortSignal.any(signals)
      const extra: RemoteScope = {
        ...scope,
        signal,
        review: {
          records,
          disprove: (ids) => {
            // Negative evidence survives a subsequent optional timeout or fault.
            disproved ??= new Set()
            for (const id of ids) disproved.add(id)
            this.#queries.remove(key)
          },
        },
      }
      const load = (shared: RemoteScope, readers: Iterable<RemoteScope>) =>
        synthesize(shared, { query, limit, enhance, readers, accept })
      try {
        background =
          enhance === 'mental_models'
            ? await this.#models.read(
                JSON.stringify(selection),
                extra,
                refresh,
                load,
                (models) =>
                  fresh() &&
                  models.length > 0 &&
                  models.every((model) =>
                    model.proof.every((fact) =>
                      remoteRecordEligible(ledger, ctx.space, fact, ctx.match),
                    ),
                  ),
              )
            : await load(extra, [extra])
      } catch (error) {
        // Authorization failures are not provider availability faults. The ordinary
        // result survives an optional deadline, but not cancellation of the call.
        if (!(error instanceof ProviderError) && !signal.aborted) throw error
      }
    }
    await ctx.verify()
    ctx.check()
    ctx.signal.throwIfAborted()
    const items = acceptRemoteRecall(
      ledger,
      ctx,
      records,
      query,
      limit,
      snapshot,
      scope.manage,
      disproved,
    )
    const result: ProviderRecall = { source: ledger.remoteName, items }
    if (background && !ctx.enhancementSignal?.aborted && fresh()) result.grounding = background
    if (records.some((row) => row.managementIncomplete)) {
      result.note =
        'Some matches are read-only because current management references were unavailable.'
    }
    return result
  }
}
