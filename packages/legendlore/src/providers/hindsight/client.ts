import { sdk } from '@vectorize-io/hindsight-client'

import { MemoryError } from '#legendlore/common/errors'
import { ProviderError } from '#legendlore/common/remote'
import { configureBank } from '#legendlore/providers/hindsight/bank'
import { pathSegment } from '#legendlore/providers/hindsight/config'
import { synthesizeContext } from '#legendlore/providers/hindsight/context'
import {
  REVISION_KEY,
  UUID,
  count,
  exactTag,
  listedMemory,
  matchesRank,
  newer,
  page,
  rankedMemories,
  sameSource,
  sourceOf,
  sourceRevision,
  timestamp,
} from '#legendlore/providers/hindsight/provenance'

import type { ListDocumentsResponse, ListMemoryUnitsResponse } from '@vectorize-io/hindsight-client'

import type {
  RecallWithContext,
  RemoteContext,
  RemoteRecord,
  RemoteReference,
  RemoteScope,
  SourceVersion,
} from '#legendlore/common/remote'
import type { RemoteMemory } from '#legendlore/common/types'
import type { BankContinuity, BankSession, OpenBank } from '#legendlore/providers/hindsight/bank'
import type { HindsightConnection } from '#legendlore/providers/hindsight/config'
import type { ListedMemory, RankedMemory } from '#legendlore/providers/hindsight/provenance'

type Status = 'processing' | 'ready' | 'no_facts' | 'failed' | 'unknown'
const PAGE_SIZE = 100

function scopedQuery(call: BankSession, limit: number, offset: number) {
  return { tags: [call.tag], tags_match: 'exact' as const, limit, offset }
}

function materialize(
  row: ListedMemory,
  sources: SourceVersion[],
  proof?: RemoteRecord['proof'],
): RemoteRecord {
  const item: RemoteRecord = {
    id: row.id,
    revision: row.revision,
    kind: row.kind,
    text: row.text,
    time: row.time,
    sources,
  }
  if (proof !== undefined) item.proof = proof
  return item
}

function collect(
  ids: Iterable<string>,
  rows: ReadonlyMap<string, ListedMemory>,
  ranks: ReadonlyMap<string, RankedMemory> | undefined,
  limit: number,
  accept: ((record: RemoteRecord) => boolean) | undefined,
): { items: RemoteRecord[]; unresolved: boolean } {
  const items: RemoteRecord[] = []
  let unresolved = false
  for (const id of ids) {
    const row = rows.get(id)
    if (row === undefined) {
      unresolved = true
      continue
    }
    const rank = ranks?.get(id)
    if (rank !== undefined && !matchesRank(row, rank)) continue
    let item: RemoteRecord
    if (row.kind === 'fact') {
      item = materialize(row, [row.source])
    } else {
      const sources = new Map<string, SourceVersion>()
      const proof: NonNullable<RemoteRecord['proof']> = []
      let missing = false
      let unsafe = false
      for (const sourceId of row.proof) {
        const fact = rows.get(sourceId)
        if (fact === undefined) {
          missing = true
          continue
        }
        if (fact.kind !== 'fact' || newer(fact.revision, row.revision)) {
          unsafe = true
          break
        }
        const previous = sources.get(fact.source.id)
        if (previous !== undefined && !sameSource(previous, fact.source)) {
          unsafe = true
          break
        }
        sources.set(fact.source.id, fact.source)
        proof.push({ id: fact.id, revision: fact.revision })
      }
      if (unsafe) continue
      if (missing) {
        unresolved = true
        continue
      }
      item = materialize(row, [...sources.values()], proof)
    }
    if (accept !== undefined && !accept(item)) continue
    items.push(item)
    if (items.length === limit) break
  }
  return { items, unresolved }
}

function factSource(item: RemoteReference): SourceVersion {
  const source = item.sources[0]
  if (
    item.kind !== 'fact' ||
    item.sources.length !== 1 ||
    source === undefined ||
    !UUID.test(item.id)
  ) {
    throw new ProviderError('rejected', 'Select an editable Hindsight fact, not a derived memory')
  }
  return source
}

// The SDK deliberately leaves the PATCH response untyped.
function isDetail(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** Only tagged bank operations and caller-owned operation receipts. */
export class HindsightClient implements RemoteMemory {
  readonly #open: OpenBank

  constructor(options: HindsightConnection, continuity?: BankContinuity) {
    this.#open = configureBank(options, continuity)
  }

  async retain(
    scope: RemoteScope,
    source: SourceVersion,
    text: string,
    operationId: string,
  ): Promise<{ operationId: string }> {
    if (!UUID.test(operationId))
      throw new ProviderError('rejected', 'Invalid Hindsight operation reference')
    const call = await this.#open(scope, true)
    const { data: receipt } = await sdk.retainMemories({
      ...call.write,
      path: call.path,
      body: {
        async: true,
        operation_id: operationId,
        items: [
          {
            content: text,
            document_id: source.id,
            tags: [scope.key],
            metadata: { [REVISION_KEY]: source.revision },
            observation_scopes: [[scope.key]],
          },
        ],
      },
    })
    if (
      !receipt?.success ||
      receipt.bank_id !== call.path.bank_id ||
      receipt.items_count !== 1 ||
      !receipt.async ||
      receipt.operation_id !== operationId
    ) {
      throw new ProviderError(
        'unknown',
        'Hindsight did not acknowledge the expected retain operation',
      )
    }
    return { operationId }
  }

  async status(scope: RemoteScope, source: SourceVersion, operationId?: string): Promise<Status> {
    if (operationId === undefined) {
      scope.signal.throwIfAborted()
      scope.check()
      return 'unknown'
    }
    if (!UUID.test(operationId))
      throw new ProviderError('rejected', 'Invalid Hindsight operation reference')
    const call = await this.#open(scope)
    if (!call.exists) return 'unknown'
    // This receipt is bound to the source in the local ledger. Do not include the task's raw payload.
    const { data: operation } = await sdk.getOperationStatus({
      ...call.read,
      path: { ...call.path, operation_id: operationId },
    })
    if (operation?.operation_id !== operationId) {
      throw new ProviderError('contract', 'Hindsight did not return the expected operation')
    }
    if (operation.status === 'not_found') return 'unknown'
    if (operation.operation_type !== 'retain' && operation.operation_type !== 'batch_retain') {
      throw new ProviderError('contract', 'Hindsight did not return a retain operation')
    }
    switch (operation.status) {
      case 'pending':
      case 'processing':
        return 'processing'
      case 'failed':
        return 'failed'
      case 'cancelled':
        return 'unknown' // A cancelled worker may still commit its current batch.
      case 'completed': {
        const facts = await this.#findDocument(call, source)
        if (facts === undefined) return 'unknown'
        if (facts === 0) return 'no_facts'
        // The document count is not filtered by fact tags or source revision.
        for await (const entries of this.#memoryPages(call, PAGE_SIZE, source.id)) {
          for (const entry of entries) {
            const row = listedMemory(entry, scope.key)
            if (row?.kind === 'fact' && sameSource(row.source, source)) return 'ready'
          }
        }
        return 'unknown'
      }
      default:
        throw new ProviderError('contract', 'Hindsight returned an invalid operation status')
    }
  }

  async recall(
    scope: RemoteScope,
    query: string | undefined,
    limit: number,
    accept?: (record: RemoteRecord) => boolean,
  ): Promise<RemoteRecord[]> {
    return this.#recall(await this.#open(scope), query, limit, accept)
  }

  async recallWithContext(
    scope: RemoteScope,
    request: RecallWithContext,
  ): Promise<{ records: RemoteRecord[]; context?: RemoteContext[] }> {
    const call = await this.#open(scope)
    const records = await this.#recall(call, request.query, request.limit, request.accept)
    if (!call.isolated || !call.exists) return { records }
    const signal =
      scope.enhancementSignal === undefined
        ? call.signal
        : AbortSignal.any([call.signal, scope.enhancementSignal])
    if (signal.aborted) return { records }
    const enhancement = {
      ...call,
      read: { ...call.read, signal },
      signal,
    }
    try {
      await scope.verify(signal)
      signal.throwIfAborted()
      scope.check()
      const context = await synthesizeContext(enhancement, request, {
        verify: () => scope.verify(signal),
        hasSource: async (source) => (await this.#findDocument(enhancement, source)) !== undefined,
      })
      signal.throwIfAborted()
      if (context.length > 0) return { records, context }
    } catch (error) {
      scope.signal.throwIfAborted()
      scope.check()
      const timedOut =
        signal.aborted &&
        (error === signal.reason || (error instanceof MemoryError && error.code === 'cancelled'))
      if (!(error instanceof ProviderError) && !timedOut) throw error
    }
    return { records }
  }

  async #recall(
    call: BankSession,
    query: string | undefined,
    limit: number,
    accept: ((record: RemoteRecord) => boolean) | undefined,
  ): Promise<RemoteRecord[]> {
    if (!call.exists) return []
    let ranks: Map<string, RankedMemory> | undefined
    if (query !== undefined) {
      const { data } = await sdk.recallMemories({
        ...call.read,
        path: call.path,
        body: {
          query,
          types: call.observations ? undefined : ['world', 'experience'],
          tags: [call.tag],
          tags_match: 'exact',
          prefer_observations: false,
          // 1.3.0 hydrates source_facts by bank/id. Prove them via the tagged list instead.
          include: { entities: null, chunks: null, source_facts: null },
        },
      })
      ranks = rankedMemories(data, call.tag, call.observations)
      if (ranks.size === 0) return []
    }
    let needsObservationProof = call.observations && ranks === undefined
    if (ranks !== undefined) {
      for (const rank of ranks.values()) {
        if (rank.type !== 'observation') continue
        needsObservationProof = true
        break
      }
    }
    const rows = new Map<string, ListedMemory>()
    const recent: string[] = []
    let items: RemoteRecord[] = []
    let needsProofs = false
    const pageLimit =
      ranks === undefined
        ? (offset: number) => (offset > 0 && needsProofs ? Math.max(limit, PAGE_SIZE) : limit)
        : PAGE_SIZE
    for await (const entries of this.#memoryPages(call, pageLimit)) {
      for (const entry of entries) {
        const row = listedMemory(entry, call.tag, call.observations)
        if (row === undefined || rows.has(row.id)) continue
        if (ranks === undefined) recent.push(row.id)
        else if (!ranks.has(row.id) && (row.kind === 'observation' || !needsObservationProof))
          continue
        rows.set(row.id, row)
      }
      const selected = collect(ranks?.keys() ?? recent, rows, ranks, limit, accept)
      items = selected.items
      needsProofs = selected.unresolved
      if (!selected.unresolved && (ranks !== undefined || items.length === limit)) break
    }
    return items
  }

  async edit(scope: RemoteScope, item: RemoteReference, text: string): Promise<void> {
    await this.#curate(scope, item, { text })
  }

  async forget(scope: RemoteScope, item: RemoteReference): Promise<void> {
    await this.#curate(scope, item, { state: 'invalidated' })
  }

  async isForgotten(scope: RemoteScope, item: RemoteReference): Promise<boolean> {
    const source = factSource(item)
    const call = await this.#open(scope)
    if ((await this.#findDocument(call, source)) === undefined) return false
    // Invalidation moves the live revision to the archive and stamps invalidated_at.
    for await (const entries of this.#memoryPages(call, PAGE_SIZE, source.id, 'invalidated')) {
      for (const row of entries) {
        if (row?.id !== item.id) continue
        const archivedSource = sourceOf(row)
        return (
          row.state === 'invalidated' &&
          (row.fact_type === 'world' || row.fact_type === 'experience') &&
          exactTag(row.tags, scope.key) &&
          archivedSource !== undefined &&
          sameSource(archivedSource, source) &&
          row.updated_at === item.revision &&
          timestamp(row.invalidated_at) &&
          newer(row.invalidated_at, item.revision)
        )
      }
    }
    return false
  }

  async deleteRecord(scope: RemoteScope, _item: RemoteReference): Promise<void> {
    scope.signal.throwIfAborted()
    scope.check()
    // The only hard-delete scopes in the public API are documents or the whole bank.
    throw new ProviderError(
      'rejected',
      'Hindsight 1.3.0 cannot delete one fact; the remote fact remains',
    )
  }

  async deleteSource(scope: RemoteScope, source: SourceVersion): Promise<void> {
    const call = await this.#open(scope)
    await this.#requireDocument(call, source)
    const { data: receipt } = await sdk.deleteDocument({
      ...call.write,
      path: { ...call.path, document_id: source.id },
    })
    if (
      !receipt?.success ||
      receipt.document_id !== source.id ||
      !count(receipt.memory_units_deleted)
    ) {
      throw new ProviderError(
        'unknown',
        'Hindsight did not acknowledge deletion of the expected source',
      )
    }
  }

  async #curate(
    scope: RemoteScope,
    item: RemoteReference,
    change: { text: string } | { state: 'invalidated' },
  ): Promise<void> {
    const source = factSource(item)
    const call = await this.#open(scope)
    await this.#requireDocument(call, source)
    let current: ListedMemory | undefined
    for await (const entries of this.#memoryPages(call, PAGE_SIZE, source.id)) {
      const match = entries.find((entry) => entry?.id === item.id)
      if (match === undefined) continue
      current = listedMemory(match, scope.key)
      break
    }
    if (current?.kind !== 'fact' || !sameSource(current.source, source)) {
      throw new ProviderError('not_found', 'Hindsight fact is not present in this memory scope')
    }
    if (current.revision !== item.revision) {
      throw new ProviderError('conflict', 'Hindsight fact changed; recall it before curating')
    }
    const { data: receipt } = await sdk.updateMemory({
      ...call.write,
      path: { ...call.path, memory_id: item.id },
      body: change,
    })
    const returnedSource = sourceOf(receipt)
    const edited = 'text' in change
    if (
      !isDetail(receipt) ||
      receipt.id !== item.id ||
      receipt.type !== current.type ||
      !exactTag(receipt.tags, scope.key) ||
      returnedSource === undefined ||
      !sameSource(returnedSource, source) ||
      (edited
        ? receipt.state !== 'valid' ||
          receipt.text !== change.text ||
          !timestamp(receipt.edited_at) ||
          !newer(receipt.edited_at, current.revision)
        : receipt.state !== 'invalidated')
    ) {
      throw new ProviderError(
        'unknown',
        'Hindsight did not acknowledge curation of the expected fact',
      )
    }
  }

  async *#memoryPages(
    call: BankSession,
    limit: number | ((offset: number) => number),
    documentId?: string,
    state: 'valid' | 'invalidated' = 'valid',
  ): AsyncGenerator<ListMemoryUnitsResponse['items']> {
    for (let offset = 0; ;) {
      const size = typeof limit === 'function' ? limit(offset) : limit
      // oxlint-disable-next-line no-await-in-loop -- The returned page length determines the next offset and budget.
      const { data } = await sdk.listMemories({
        ...call.read,
        path: call.path,
        query: {
          ...scopedQuery(call, size, offset),
          state,
          time_field: 'created_at',
          document_id: documentId,
        },
      })
      const { items, total } = page(data, size, offset)
      yield items
      offset += items.length
      if (items.length === 0 || offset >= total) return
    }
  }

  async #requireDocument(call: BankSession, source: SourceVersion): Promise<void> {
    if ((await this.#findDocument(call, source)) === undefined) {
      throw new ProviderError('not_found', 'Hindsight source is not present in this memory scope')
    }
  }

  async #findDocument(call: BankSession, source: SourceVersion): Promise<number | undefined> {
    if (!call.exists) return undefined
    if (!pathSegment(source.id))
      throw new ProviderError('rejected', 'Invalid Hindsight document reference')
    const match = (items: ListDocumentsResponse['items']): number | undefined => {
      for (const row of items) {
        if (
          row?.id !== source.id ||
          row.bank_id !== call.path.bank_id ||
          !exactTag(row.tags, call.tag) ||
          sourceRevision(row.document_metadata) !== source.revision
        )
          continue
        if (!count(row.memory_unit_count))
          throw new ProviderError('contract', 'Hindsight returned an invalid document count')
        return row.memory_unit_count
      }
      return undefined
    }
    // The by-id document route returns its original text and cannot be tag-filtered.
    let estimated = false
    for (let offset = 0; ;) {
      // oxlint-disable-next-line no-await-in-loop -- Stop on a match; advance by the number of documents returned.
      const { data } = await sdk.listDocuments({
        ...call.read,
        path: call.path,
        query: { ...scopedQuery(call, PAGE_SIZE, offset), q: source.id },
      })
      const { items, total } = page(data, PAGE_SIZE, offset)
      const found = match(items)
      if (found !== undefined) return found
      estimated ||= data.total_is_estimate === true
      offset += items.length
      if (items.length === 0 || offset >= total) break
    }
    if (!estimated) return undefined
    // `q` also searches text and is capped, so an estimated search cannot prove absence.
    for (let offset = 0; ;) {
      // oxlint-disable-next-line no-await-in-loop -- The uncapped scan also advances by the actual page length.
      const { data } = await sdk.listDocuments({
        ...call.read,
        path: call.path,
        query: scopedQuery(call, PAGE_SIZE, offset),
      })
      const { items, total } = page(data, PAGE_SIZE, offset)
      const found = match(items)
      if (found !== undefined) return found
      offset += items.length
      if (items.length === 0 || offset >= total) return undefined
    }
  }
}
