import { sdk } from '@vectorize-io/hindsight-client'

import { MemoryError } from '#legendlore/common/errors'
import { ProviderError, newer } from '#legendlore/common/remote'
import {
  parseSourceDomain,
  sourceMetadata,
  verifySourceVersion,
} from '#legendlore/common/source-domain'
import { matchesSpace, memoryTags, protocolTag } from '#legendlore/common/spaces'
import { configureBank } from '#legendlore/providers/hindsight/bank'
import { pathSegment } from '#legendlore/providers/hindsight/config'
import { synthesizeContext } from '#legendlore/providers/hindsight/context'
import {
  HindsightAuthorizationError,
  matchesTags,
  tagScope,
} from '#legendlore/providers/hindsight/policy'
import {
  REVISION_KEY,
  UUID,
  count,
  listedMemory,
  matchesRank,
  page,
  rankedMemories,
  sameProvenance,
  sameSource,
  sourceOf,
  taggedSpace,
  timestamp,
} from '#legendlore/providers/hindsight/provenance'

import type { ListDocumentsResponse, ListMemoryUnitsResponse } from '@vectorize-io/hindsight-client'

import type {
  RecallWithContext,
  RemoteContext,
  RemoteRecord,
  RemoteReference,
  RemoteScope,
  SourceProvenance,
  SourceVersion,
} from '#legendlore/common/remote'
import type { SourceDomain } from '#legendlore/common/source-domain'
import type { RemoteMemory } from '#legendlore/common/types'
import type { BankSession, OpenBank } from '#legendlore/providers/hindsight/bank'
import type { HindsightConnection } from '#legendlore/providers/hindsight/config'
import type { TagScope } from '#legendlore/providers/hindsight/policy'
import type { ListedMemory, RankedMemory } from '#legendlore/providers/hindsight/provenance'

type Status = 'processing' | 'ready' | 'no_facts' | 'failed' | 'unknown'
type VerifiedDocument = {
  rows: ListedMemory[]
  provenance: SourceProvenance
}
type ListedFact = Extract<ListedMemory, { kind: 'fact' }>
type RecallRow = ListedMemory | { kind: 'unusable'; otherSpace?: string }
type RecordVerifier = (
  record: RemoteRecord,
  rows: ReadonlyMap<string, RecallRow>,
) => Promise<boolean>
const PAGE_SIZE = 100
const UNUSABLE_PROOF = { kind: 'unusable' } as const

function matchesFact(
  current: ListedMemory | undefined,
  fact: { revision: string; text: string },
  source: SourceVersion,
): boolean {
  if (current?.kind !== 'fact') return false
  return (
    current.revision === fact.revision &&
    current.text === fact.text &&
    sameSource(current.source, source) &&
    sameProvenance(current.source, source)
  )
}

function supportsFact(
  rows: readonly ListedMemory[],
  fact: { id: string; revision: string; text: string },
  source: SourceVersion,
): boolean {
  return matchesFact(
    rows.find((row) => row.id === fact.id),
    fact,
    source,
  )
}

function unavailableProof(
  entry: ListMemoryUnitsResponse['items'][number],
  filter: TagScope,
): RecallRow {
  if (
    entry.state === 'valid' &&
    (entry.fact_type === 'world' || entry.fact_type === 'experience')
  ) {
    const otherSpace = taggedSpace(entry.tags)
    if (otherSpace !== undefined && !matchesTags(memoryTags(otherSpace), filter)) {
      // A response can ignore the filter. Retain no text or provenance from foreign support.
      return { kind: 'unusable', otherSpace }
    }
  }
  return UNUSABLE_PROOF
}

function materialize(
  row: ListedMemory,
  sources: SourceVersion[],
  proof?: RemoteRecord['proof'],
): RemoteRecord {
  const item: RemoteRecord = {
    id: row.id,
    revision: row.revision,
    space: row.space,
    kind: row.kind,
    text: row.text,
    time: row.time,
    sources,
  }
  if (proof !== undefined) item.proof = proof
  return item
}

async function collect(
  ids: Iterable<string>,
  rows: ReadonlyMap<string, RecallRow>,
  ranks: ReadonlyMap<string, RankedMemory> | undefined,
  limit: number,
  accept: ((record: RemoteRecord) => boolean) | undefined,
  selection: TagScope,
  complete: boolean,
  verify?: RecordVerifier,
): Promise<{ items: RemoteRecord[]; unresolved: boolean; missingEvidence: boolean }> {
  const items: RemoteRecord[] = []
  let unresolved = false
  let missingEvidence = false
  for (const id of ids) {
    const row = rows.get(id)
    if (row === undefined) {
      unresolved = true
      continue
    }
    if (row.kind === 'unusable') continue
    const rank = ranks?.get(id)
    if (rank !== undefined && !matchesRank(row, rank)) continue
    let item: RemoteRecord
    if (row.kind === 'fact') {
      item = materialize(row, [row.source])
    } else {
      const observationTags = memoryTags(row.space)
      const sources = new Map<string, SourceVersion>()
      const proof: NonNullable<RemoteRecord['proof']> = []
      let missing: string[] | undefined
      let unsafe = false
      for (const sourceId of row.proof) {
        const fact = rows.get(sourceId)
        if (
          fact === undefined ||
          (fact.kind === 'unusable' &&
            fact.otherSpace !== undefined &&
            matchesSpace(fact.otherSpace, observationTags))
        ) {
          // A ranked in-scope row cannot become opaque foreign support.
          if (ranks?.has(sourceId) && (complete || fact !== undefined)) {
            unsafe = true
            break
          }
          missing ??= []
          missing.push(sourceId)
          continue
        }
        if (
          fact.kind !== 'fact' ||
          !matchesSpace(fact.space, observationTags) ||
          newer(fact.revision, row.revision)
        ) {
          unsafe = true
          break
        }
        const previous = sources.get(fact.source.id)
        if (
          previous !== undefined &&
          (!sameSource(previous, fact.source) || !sameProvenance(previous, fact.source))
        ) {
          unsafe = true
          break
        }
        sources.set(fact.source.id, fact.source)
        proof.push({
          id: fact.id,
          revision: fact.revision,
          space: fact.space,
          sourceId: fact.source.externalDocument ?? fact.source.id,
        })
      }
      if (unsafe) continue
      if (missing !== undefined) {
        if (!complete) {
          unresolved = true
          missingEvidence = true
          continue
        }
        // Only semantic scopes outside the authorized union can supply opaque support.
        if (proof.length === 0 || observationTags.every((tag) => selection.tags.includes(tag)))
          continue
      }
      item = materialize(row, [...sources.values()], proof)
      if (missing !== undefined) item.unresolvedFactIds = missing
    }
    if (accept !== undefined && !accept(item)) continue
    // oxlint-disable-next-line no-await-in-loop -- Current remote proof must settle before consuming the caller's result limit.
    if (verify !== undefined && !(await verify(item, rows))) continue
    items.push(item)
    if (items.length === limit) break
  }
  return { items, unresolved, missingEvidence }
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

function requireSourceSpace(
  scope: RemoteScope,
  source: SourceVersion,
  recordSpace?: string,
): string {
  const space = scope.space ?? scope.key
  if (
    source.externalDocument !== undefined ||
    (source.space !== undefined && source.space !== space) ||
    (recordSpace !== undefined && recordSpace !== space)
  ) {
    throw new ProviderError(
      'rejected',
      'Hindsight source operation requires its complete managed scope',
    )
  }
  return space
}

// The SDK deliberately leaves the PATCH response untyped.
function isDetail(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** Only tagged bank operations and caller-owned operation receipts. */
export class HindsightClient implements RemoteMemory {
  readonly #open: OpenBank
  readonly #domain: SourceDomain | undefined

  constructor(options: HindsightConnection) {
    this.#domain = parseSourceDomain(options)
    this.#open = configureBank(options)
  }

  #writer(scope: RemoteScope): { domain: SourceDomain; origin: string } | undefined {
    const domain = this.#domain
    if (domain === undefined) return undefined
    if (typeof scope.origin !== 'string')
      throw new ProviderError('rejected', 'Hindsight shared write requires an origin marker')
    if (scope.writer !== domain.writer)
      throw new ProviderError('rejected', 'Hindsight write is fenced to a different writer')
    return { domain, origin: scope.origin }
  }

  async retain(
    scope: RemoteScope,
    source: SourceVersion,
    text: string,
    operationId: string,
  ): Promise<{ operationId: string }> {
    if (!UUID.test(operationId))
      throw new ProviderError('rejected', 'Invalid Hindsight operation reference')
    if (typeof source.id !== 'string' || source.id.length === 0)
      throw new ProviderError('rejected', 'Invalid Hindsight source reference')
    const space = requireSourceSpace(scope, source)
    const shared = this.#writer(scope)
    const metadata =
      shared === undefined
        ? { [REVISION_KEY]: source.revision }
        : sourceMetadata(shared.domain, {
            space,
            id: source.id,
            origin: shared.origin,
            writer: shared.domain.writer,
            revision: source.revision,
          })
    const call = await this.#open(scope)
    const { tags } = call.selection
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
            tags: [...tags, `harness:${scope.harness ?? 'grimoire'}`, protocolTag],
            metadata,
            observation_scopes: tags.map((tag) => [tag]),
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
    const space = requireSourceSpace(scope, source)
    const domain = this.#domain
    if (operationId === undefined) {
      scope.signal.throwIfAborted()
      scope.check()
      if (domain === undefined) return 'unknown'
      // A fresh controller can own a verified source without its original retain receipt.
      const call = await this.#open(scope)
      const document = await this.#verifiedDocument(call, domain, source)
      return document === undefined ? 'unknown' : document.rows.length ? 'ready' : 'no_facts'
    }
    if (!UUID.test(operationId))
      throw new ProviderError('rejected', 'Invalid Hindsight operation reference')
    const call = await this.#open(scope)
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
        if (domain !== undefined) {
          const document = await this.#verifiedDocument(call, domain, source)
          return document === undefined ? 'unknown' : document.rows.length ? 'ready' : 'no_facts'
        }
        const found = await this.#findDocument(call, source)
        if (found === undefined) return 'unknown'
        if (found === 0) return 'no_facts'
        // Document counts are not filtered by fact tags or source revision.
        const rows = await this.#documentFacts(call, tagScope(call.selection.tags, 'all'), {
          ...source,
          space,
        })
        return rows?.length === found ? 'ready' : 'unknown'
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
    const signal =
      scope.enhancementSignal === undefined
        ? call.signal
        : AbortSignal.any([call.signal, scope.enhancementSignal])
    // Observations can cite facts that did not make the ordinary result limit.
    const evidence = signal.aborted ? undefined : new Map<string, ListedFact>()
    const records = await this.#recall(call, request.query, request.limit, request.accept, evidence)
    if (evidence === undefined || signal.aborted) return { records }
    const enhancement = {
      ...call,
      read: { ...call.read, signal },
      signal,
    }
    const domain = this.#domain
    const disproved = new Set<string>()
    let context: RemoteContext[] | undefined
    try {
      await scope.verify(signal)
      signal.throwIfAborted()
      scope.check()
      const synthesized = await synthesizeContext(enhancement, request, {
        verify: () => scope.verify(signal),
        observeFacts: (current, selection) => {
          for (const fact of evidence.values()) {
            if (
              !matchesFact(current.get(fact.id), fact, fact.source) &&
              matchesTags(memoryTags(fact.space), selection)
            )
              disproved.add(fact.id)
          }
        },
        hasSource: async (source, facts) => {
          if (source.externalDocument !== undefined) return true
          if (domain === undefined)
            return (await this.#findDocument(enhancement, source)) !== undefined
          const document = await this.#verifyDocument(enhancement, domain, source, (rows) => {
            for (const fact of evidence.values()) {
              if (
                sameSource(fact.source, source) &&
                sameProvenance(fact.source, source) &&
                !supportsFact(rows, fact, source)
              )
                disproved.add(fact.id)
            }
          })
          return (
            document !== undefined &&
            facts.every((fact) => supportsFact(document.rows, fact, source))
          )
        },
      })
      signal.throwIfAborted()
      context = synthesized
    } catch (error) {
      scope.signal.throwIfAborted()
      scope.check()
      const timedOut =
        signal.aborted &&
        (error === signal.reason || (error instanceof MemoryError && error.code === 'cancelled'))
      if (
        error instanceof HindsightAuthorizationError ||
        (!(error instanceof ProviderError) && !timedOut)
      ) {
        throw error
      }
    }
    const current =
      disproved.size === 0
        ? records
        : records.filter(
            (record) =>
              !disproved.has(record.id) && !record.proof?.some(({ id }) => disproved.has(id)),
          )
    return context?.length ? { records: current, context } : { records: current }
  }

  async #recall(
    call: BankSession,
    query: string | undefined,
    limit: number,
    accept: ((record: RemoteRecord) => boolean) | undefined,
    evidence?: Map<string, ListedFact>,
  ): Promise<RemoteRecord[]> {
    const { selection } = call
    let ranks: Map<string, RankedMemory> | undefined
    if (query !== undefined) {
      const { data } = await sdk.recallMemories({
        ...call.read,
        path: call.path,
        body: {
          query,
          types: call.observations ? undefined : ['world', 'experience'],
          ...selection,
          prefer_observations: false,
          // Prove source facts via the tagged list, not a bank-wide lookup by ID.
          include: { entities: null, chunks: null, source_facts: null },
        },
      })
      ranks = rankedMemories(data, selection, call)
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
    let scanned = await this.#scanRecall(
      call,
      selection,
      ranks,
      limit,
      accept,
      needsObservationProof,
    )
    if (scanned.needsUnion) {
      // Keep the same ranked selection; only widen the supporting fact search.
      scanned = await this.#scanRecall(
        call,
        tagScope(selection.tags),
        ranks,
        limit,
        accept,
        needsObservationProof,
      )
    }
    const { rows, items } = scanned
    if (evidence !== undefined) {
      const remember = (id: string) => {
        const row = rows.get(id)
        if (row?.kind === 'fact') evidence.set(id, row)
      }
      for (const record of items) {
        if (record.kind === 'fact') remember(record.id)
        else for (const proof of record.proof ?? []) remember(proof.id)
      }
    }
    return items
  }

  async #scanRecall(
    call: BankSession,
    filter: TagScope,
    ranks: Map<string, RankedMemory> | undefined,
    limit: number,
    accept: ((record: RemoteRecord) => boolean) | undefined,
    needsObservationProof: boolean,
  ): Promise<{ items: RemoteRecord[]; rows: ReadonlyMap<string, RecallRow>; needsUnion: boolean }> {
    const { domain, selection } = call
    const canWiden = filter.tags_match === 'all_strict' && filter.tags.length > 1
    const rows = new Map<string, RecallRow>()
    const recent: string[] = []
    let items: RemoteRecord[] = []
    let needsUnion = false
    let needsProofs = false
    let consistent = true
    let expectedTotal: number | undefined
    let verify: RecordVerifier | undefined
    if (domain !== undefined) {
      const verified = new Map<string, Promise<VerifiedDocument | undefined>>()
      verify = (record, facts) => this.#verifyRecord(call, domain, record, facts, verified)
    }
    const pageLimit =
      ranks === undefined
        ? (offset: number) => (offset > 0 && needsProofs ? PAGE_SIZE : Math.min(limit, PAGE_SIZE))
        : PAGE_SIZE
    for await (const { items: entries, offset, total } of this.#memoryPages(call, pageLimit, {
      filter,
    })) {
      expectedTotal ??= total
      consistent &&= total === expectedTotal
      for (const entry of entries) {
        if (needsObservationProof) {
          if (!pathSegment(entry?.id)) consistent = false
          else if (rows.has(entry.id)) {
            // Moving pages cannot certify absence or the revision of a repeated unit.
            consistent = false
            rows.set(entry.id, UNUSABLE_PROOF)
            continue
          }
        }
        const row = listedMemory(entry, filter, call)
        if (row === undefined) {
          if (needsObservationProof && pathSegment(entry.id)) {
            rows.set(entry.id, unavailableProof(entry, filter))
          }
          continue
        }
        if (rows.has(row.id)) continue
        if (ranks === undefined) {
          const selected = filter === selection || matchesTags(memoryTags(row.space), selection)
          if (selected) recent.push(row.id)
          else if (row.kind === 'observation') {
            rows.set(row.id, UNUSABLE_PROOF)
            continue
          }
        } else if (!ranks.has(row.id)) {
          if (!needsObservationProof) continue
          if (row.kind === 'observation') {
            rows.set(row.id, UNUSABLE_PROOF)
            continue
          }
        }
        rows.set(row.id, row)
      }
      const complete = consistent && offset + entries.length === total
      if (!ranks && offset + entries.length < total && recent.length < limit) continue
      const selected = await collect(
        ranks?.keys() ?? recent,
        rows,
        ranks,
        limit,
        accept,
        filter,
        complete && !canWiden,
        verify,
      )
      items = selected.items
      needsProofs = selected.unresolved
      needsUnion = canWiden && complete && selected.missingEvidence
      if (!selected.unresolved && (ranks !== undefined || items.length === limit)) break
    }
    return { items, rows, needsUnion }
  }

  async #verifyRecord(
    call: BankSession,
    domain: SourceDomain,
    record: RemoteRecord,
    rows: ReadonlyMap<string, RecallRow>,
    cache: Map<string, Promise<VerifiedDocument | undefined>>,
  ): Promise<boolean> {
    if (record.kind === 'fact') {
      const source = record.sources[0]
      // Native facts are current scoped units, not ownership claims over a document.
      if (source.externalDocument !== undefined) return true
      const document = await this.#verifiedDocument(call, domain, source, cache)
      return document !== undefined && supportsFact(document.rows, record, source)
    }
    for (const proof of record.proof ?? []) {
      const fact = rows.get(proof.id)
      if (fact?.kind !== 'fact' || fact.revision !== proof.revision) return false
      if (fact.source.externalDocument !== undefined) continue
      // oxlint-disable-next-line no-await-in-loop -- Each in-scope fact must still match its document before admission.
      const document = await this.#verifiedDocument(call, domain, fact.source, cache)
      if (document === undefined || !supportsFact(document.rows, fact, fact.source)) return false
    }
    return true
  }

  async edit(scope: RemoteScope, item: RemoteReference, text: string): Promise<void> {
    await this.#curate(scope, item, { text })
  }

  async forget(scope: RemoteScope, item: RemoteReference): Promise<void> {
    await this.#curate(scope, item, { state: 'invalidated' })
  }

  async isForgotten(scope: RemoteScope, item: RemoteReference): Promise<boolean> {
    const source = factSource(item)
    const space = requireSourceSpace(scope, source, item.space)
    const domain = this.#domain
    const call = await this.#open(scope)
    let provenance: SourceProvenance | undefined
    if (domain === undefined) {
      if ((await this.#findDocument(call, source)) === undefined) return false
    } else {
      const document = await this.#verifiedDocument(call, domain, source)
      if (document === undefined) return false
      provenance = document.provenance
    }
    // Invalidation moves the live revision to the archive and stamps invalidated_at.
    for await (const { items } of this.#memoryPages(call, PAGE_SIZE, {
      filter: tagScope(call.selection.tags, 'all'),
      documentId: source.id,
      state: 'invalidated',
    })) {
      for (const row of items) {
        if (row?.id !== item.id) continue
        if (taggedSpace(row.tags) !== space) return false
        const archivedSource = sourceOf(row, space, domain)
        return (
          row.state === 'invalidated' &&
          (row.fact_type === 'world' || row.fact_type === 'experience') &&
          archivedSource !== undefined &&
          sameSource(archivedSource, source) &&
          archivedSource.origin === provenance?.origin &&
          archivedSource.writer === provenance?.writer &&
          archivedSource.proof === provenance?.proof &&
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
    throw new ProviderError(
      'rejected',
      'The Hindsight adapter cannot delete one fact; the remote fact remains',
    )
  }

  async deleteSource(scope: RemoteScope, source: SourceVersion): Promise<void> {
    requireSourceSpace(scope, source)
    const shared = this.#writer(scope)
    const call = await this.#open(scope)
    if (shared === undefined) {
      await this.#requireDocument(call, source)
    } else {
      const document = await this.#verifiedDocument(call, shared.domain, source)
      if (document === undefined)
        throw new ProviderError('not_found', 'Hindsight source is not present in this memory scope')
      if (
        document.provenance.origin !== shared.origin ||
        document.provenance.writer !== shared.domain.writer
      )
        throw new ProviderError('conflict', 'Hindsight source belongs to another writer')
    }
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
    const space = requireSourceSpace(scope, source, item.space)
    const shared = this.#writer(scope)
    const call = await this.#open(scope)
    let current: ListedMemory | undefined
    if (shared === undefined) {
      await this.#requireDocument(call, source)
      const filter = tagScope(call.selection.tags, 'all')
      for await (const { items } of this.#memoryPages(call, PAGE_SIZE, {
        filter,
        documentId: source.id,
      })) {
        const match = items.find((entry) => entry?.id === item.id)
        if (match === undefined) continue
        current = listedMemory(match, filter)
        break
      }
    } else {
      const document = await this.#verifiedDocument(call, shared.domain, source)
      if (document === undefined)
        throw new ProviderError('not_found', 'Hindsight source is not present in this memory scope')
      if (
        document.provenance.origin !== shared.origin ||
        document.provenance.writer !== shared.domain.writer
      )
        throw new ProviderError('conflict', 'Hindsight source belongs to another writer')
      current = document.rows.find((row) => row.id === item.id)
    }
    if (
      current?.kind !== 'fact' ||
      current.space !== space ||
      current.source.externalDocument !== undefined ||
      !sameSource(current.source, source)
    ) {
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
    const returnedSource = sourceOf(receipt, space, shared?.domain)
    const edited = 'text' in change
    if (
      !isDetail(receipt) ||
      receipt.id !== item.id ||
      receipt.type !== current.type ||
      taggedSpace(receipt.tags) !== space ||
      returnedSource === undefined ||
      !sameSource(returnedSource, current.source) ||
      !sameProvenance(returnedSource, current.source) ||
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

  async #scanDocuments(
    call: BankSession,
    id: string,
    filter: TagScope,
    q?: string,
  ): Promise<{ items: ListDocumentsResponse['items']; estimated: boolean } | undefined> {
    const items: ListDocumentsResponse['items'] = []
    let offset = 0
    let total: number | undefined
    let estimated = false
    for (;;) {
      // oxlint-disable-next-line no-await-in-loop -- The returned page length determines the next offset and total consistency.
      const { data } = await sdk.listDocuments({
        ...call.read,
        path: call.path,
        query: {
          ...filter,
          limit: PAGE_SIZE,
          offset,
          ...(q === undefined ? {} : { q }),
        },
      })
      const parsed = page(data, PAGE_SIZE, offset)
      if (total === undefined) total = parsed.total
      else if (parsed.total !== total) return undefined
      estimated ||= data.total_is_estimate === true
      for (const row of parsed.items) if (row?.id === id) items.push(row)
      offset += parsed.items.length
      if (offset >= total) return offset === total ? { items, estimated } : undefined
    }
  }

  async #verifiedDocument(
    call: BankSession,
    domain: SourceDomain,
    source: SourceVersion,
    cache?: Map<string, Promise<VerifiedDocument | undefined>>,
  ): Promise<VerifiedDocument | undefined> {
    if (cache === undefined) return this.#verifyDocument(call, domain, source)
    const key = JSON.stringify([
      source.space ?? call.space,
      source.id,
      source.revision,
      source.origin,
      source.writer,
      source.proof,
    ])
    const existing = cache.get(key)
    if (existing !== undefined) return existing
    const pending = this.#verifyDocument(call, domain, source)
    cache.set(key, pending)
    return pending
  }

  async #verifyDocument(
    call: BankSession,
    domain: SourceDomain,
    source: SourceVersion,
    observe?: (rows: readonly ListedMemory[]) => void,
  ): Promise<VerifiedDocument | undefined> {
    const space = source.space ?? call.space
    if (
      !pathSegment(source.id) ||
      typeof source.revision !== 'string' ||
      source.revision.length === 0
    )
      return undefined
    if (
      (source.origin !== undefined || source.writer !== undefined || source.proof !== undefined) &&
      !verifySourceVersion(domain, space, source)
    )
      return undefined
    const filter = tagScope(memoryTags(space), 'all')
    let found: { count: number; provenance: SourceProvenance } | undefined
    let absent = false
    for (let q: string | undefined = source.id; ;) {
      // oxlint-disable-next-line no-await-in-loop -- An estimated search cannot prove absence, even with same-ID decoys.
      const documents = await this.#scanDocuments(call, source.id, filter, q)
      if (documents === undefined) return undefined
      absent = !documents.estimated
      for (const row of documents.items) {
        if (row.bank_id !== call.path.bank_id || taggedSpace(row.tags) !== space) {
          absent = false
          continue
        }
        if (!count(row.memory_unit_count))
          throw new ProviderError('contract', 'Hindsight returned an invalid document count')
        const verified = sourceOf(
          { document_id: row.id, metadata: row.document_metadata, tags: row.tags },
          space,
          domain,
        )
        if (
          verified?.origin === undefined ||
          verified.writer === undefined ||
          verified.proof === undefined
        ) {
          absent = false
          continue
        }
        if (verified.revision !== source.revision) continue
        if (
          (source.origin !== undefined && verified.origin !== source.origin) ||
          (source.writer !== undefined && verified.writer !== source.writer) ||
          (source.proof !== undefined && verified.proof !== source.proof)
        )
          continue
        if (found !== undefined) return undefined
        found = {
          count: row.memory_unit_count,
          provenance: { origin: verified.origin, writer: verified.writer, proof: verified.proof },
        }
      }
      if (found !== undefined || !documents.estimated || q === undefined) break
      q = undefined
    }
    if (found === undefined) {
      if (absent) observe?.([])
      return undefined
    }
    const rows = await this.#documentFacts(
      call,
      filter,
      { id: source.id, revision: source.revision, space, ...found.provenance },
      domain,
    )
    if (rows === undefined) return undefined
    // A complete valid-fact listing can disprove a revision even if the earlier
    // document count predates a concurrent invalidation.
    observe?.(rows)
    return rows.length === found.count ? { rows, provenance: found.provenance } : undefined
  }

  async #documentFacts(
    call: BankSession,
    filter: TagScope,
    source: SourceVersion,
    domain?: SourceDomain,
  ): Promise<ListedMemory[] | undefined> {
    const rows: ListedMemory[] = []
    const seen = new Set<string>()
    const evidence = { domain }
    let expectedTotal: number | undefined
    for await (const { items, total } of this.#memoryPages(call, PAGE_SIZE, {
      filter,
      documentId: source.id,
    })) {
      expectedTotal ??= total
      if (total !== expectedTotal) return undefined
      for (const entry of items) {
        const row = listedMemory(entry, filter, evidence)
        if (
          row?.kind !== 'fact' ||
          !sameSource(row.source, source) ||
          !sameProvenance(row.source, source) ||
          seen.has(row.id)
        )
          return undefined
        seen.add(row.id)
        rows.push(row)
      }
    }
    return rows.length === expectedTotal ? rows : undefined
  }

  async *#memoryPages(
    call: BankSession,
    limit: number | ((offset: number) => number),
    {
      filter = call.selection,
      documentId,
      state = 'valid',
    }: {
      filter?: TagScope
      documentId?: string
      state?: 'valid' | 'invalidated'
    } = {},
  ): AsyncGenerator<ListMemoryUnitsResponse> {
    for (let offset = 0; ;) {
      const size = typeof limit === 'function' ? limit(offset) : limit
      // oxlint-disable-next-line no-await-in-loop -- The returned page length determines the next offset and budget.
      const { data } = await sdk.listMemories({
        ...call.read,
        path: call.path,
        query: {
          ...filter,
          limit: size,
          offset,
          state,
          time_field: 'created_at',
          document_id: documentId,
        },
      })
      const parsed = page(data, size, offset)
      yield parsed
      offset += parsed.items.length
      if (offset >= parsed.total) return
    }
  }

  async #requireDocument(call: BankSession, source: SourceVersion): Promise<void> {
    if ((await this.#findDocument(call, source)) === undefined) {
      throw new ProviderError('not_found', 'Hindsight source is not present in this memory scope')
    }
  }

  async #findDocument(call: BankSession, source: SourceVersion): Promise<number | undefined> {
    if (!pathSegment(source.id))
      throw new ProviderError('rejected', 'Invalid Hindsight document reference')
    const space = source.space ?? call.space
    const match = (items: ListDocumentsResponse['items']): number | undefined => {
      for (const row of items) {
        if (
          row?.id !== source.id ||
          row.bank_id !== call.path.bank_id ||
          taggedSpace(row.tags) !== space
        )
          continue
        const document = sourceOf(
          { document_id: row.id, metadata: row.document_metadata, tags: row.tags },
          space,
        )
        if (document?.revision !== source.revision) continue
        if (!count(row.memory_unit_count))
          throw new ProviderError('contract', 'Hindsight returned an invalid document count')
        return row.memory_unit_count
      }
      return undefined
    }
    // The by-id document route returns its original text and cannot be tag-filtered.
    const filter = tagScope(memoryTags(space), 'all')
    let estimated = false
    for (let offset = 0; ;) {
      // oxlint-disable-next-line no-await-in-loop -- Stop on a match; advance by the number of documents returned.
      const { data } = await sdk.listDocuments({
        ...call.read,
        path: call.path,
        query: { ...filter, limit: PAGE_SIZE, offset, q: source.id },
      })
      const { items, total } = page(data, PAGE_SIZE, offset)
      const found = match(items)
      if (found !== undefined) return found
      estimated ||= data.total_is_estimate === true
      offset += items.length
      if (offset >= total) break
    }
    if (!estimated) return undefined
    // `q` also searches text and is capped, so an estimated search cannot prove absence.
    for (let offset = 0; ;) {
      // oxlint-disable-next-line no-await-in-loop -- The uncapped scan also advances by the actual page length.
      const { data } = await sdk.listDocuments({
        ...call.read,
        path: call.path,
        query: { ...filter, limit: PAGE_SIZE, offset },
      })
      const { items, total } = page(data, PAGE_SIZE, offset)
      const found = match(items)
      if (found !== undefined) return found
      offset += items.length
      if (offset >= total) return undefined
    }
  }
}
