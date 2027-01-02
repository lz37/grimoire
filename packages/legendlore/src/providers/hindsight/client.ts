import { sdk } from '@vectorize-io/hindsight-client'

import { MemoryError } from '#legendlore/common/errors'
import { ProviderError, newer } from '#legendlore/common/remote'
import {
  parseSourceDomain,
  sourceMetadata,
  verifySourceVersion,
} from '#legendlore/common/source-domain'
import { memoryTags, protocolTag } from '#legendlore/common/spaces'
import { configureBank } from '#legendlore/providers/hindsight/bank'
import { pathSegment } from '#legendlore/providers/hindsight/config'
import { synthesizeContext } from '#legendlore/providers/hindsight/context'
import { PAGE_SIZE, documentFacts, memoryPages } from '#legendlore/providers/hindsight/memory-pages'
import { HindsightAuthorizationError, tagScope } from '#legendlore/providers/hindsight/policy'
import {
  REVISION_KEY,
  UUID,
  count,
  listedFact,
  page,
  sameProvenance,
  sameSource,
  sourceOf,
  taggedSpace,
  timestamp,
} from '#legendlore/providers/hindsight/provenance'
import { recallMemories } from '#legendlore/providers/hindsight/recall'

import type { ListDocumentsResponse } from '@vectorize-io/hindsight-client'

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
import type { ListedFact } from '#legendlore/providers/hindsight/provenance'

type Status = 'processing' | 'ready' | 'no_facts' | 'failed' | 'unknown'
type VerifiedDocument = {
  rows: ReadonlyMap<string, ListedFact>
  provenance: SourceProvenance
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
  readonly #autoRecall: HindsightConnection['autoRecall']

  constructor(options: HindsightConnection) {
    this.#domain = parseSourceDomain(options)
    this.#open = configureBank(options)
    this.#autoRecall = options.autoRecall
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
      const document = await this.#verifyDocument(call, domain, source)
      return document === undefined ? 'unknown' : document.rows.size ? 'ready' : 'no_facts'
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
          const document = await this.#verifyDocument(call, domain, source)
          return document === undefined ? 'unknown' : document.rows.size ? 'ready' : 'no_facts'
        }
        const found = await this.#findDocument(call, source)
        if (found === undefined) return 'unknown'
        if (found === 0) return 'no_facts'
        // Document counts are not filtered by fact tags or source revision.
        const rows = await documentFacts(call, tagScope(call.selection.tags, 'all'), {
          ...source,
          space,
        })
        return rows?.size === found ? 'ready' : 'unknown'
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
    return recallMemories(await this.#open(scope), scope, query, limit, accept, this.#autoRecall)
  }

  async enhance(scope: RemoteScope, request: RecallWithContext): Promise<RemoteContext[]> {
    let signal: AbortSignal | undefined
    try {
      const call = await this.#open(scope)
      signal = call.signal
      const verify = async () => {
        await scope.verify(call.signal)
        call.signal.throwIfAborted()
        scope.check()
      }
      await verify()
      const domain = this.#domain
      return await synthesizeContext(call, request, verify, async (source, facts, observe) => {
        if (domain === undefined) return (await this.#findDocument(call, source)) !== undefined
        const document = await this.#verifyDocument(call, domain, source, observe)
        return (
          document !== undefined &&
          facts.every((fact) => {
            const current = document.rows.get(fact.id)
            return (
              current?.revision === fact.revision &&
              current.type === fact.type &&
              current.text === fact.text
            )
          })
        )
      })
    } catch (error) {
      scope.signal.throwIfAborted()
      if (error instanceof HindsightAuthorizationError)
        throw new MemoryError('upstream_error', 'memory service rejected the request', {
          reason: 'rejected',
        })
      if (
        signal?.aborted &&
        (error === signal.reason || (error instanceof MemoryError && error.code === 'cancelled'))
      )
        throw new ProviderError('unavailable', 'Hindsight enhancement deadline expired')
      throw error
    }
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
      const document = await this.#verifyDocument(call, domain, source)
      if (document === undefined) return false
      provenance = document.provenance
    }
    // Invalidation moves the live revision to the archive and stamps invalidated_at.
    for await (const { items } of memoryPages(call, PAGE_SIZE, {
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
      const document = await this.#verifyDocument(call, shared.domain, source)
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
    let current: ListedFact | undefined
    if (shared === undefined) {
      await this.#requireDocument(call, source)
      const filter = tagScope(call.selection.tags, 'all')
      for await (const { items } of memoryPages(call, PAGE_SIZE, {
        filter,
        documentId: source.id,
      })) {
        const match = items.find((entry) => entry?.id === item.id)
        if (match === undefined) continue
        current = listedFact(match, filter)
        break
      }
    } else {
      const document = await this.#verifyDocument(call, shared.domain, source)
      if (document === undefined)
        throw new ProviderError('not_found', 'Hindsight source is not present in this memory scope')
      if (
        document.provenance.origin !== shared.origin ||
        document.provenance.writer !== shared.domain.writer
      )
        throw new ProviderError('conflict', 'Hindsight source belongs to another writer')
      current = document.rows.get(item.id)
    }
    if (
      current === undefined ||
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

  async #verifyDocument(
    call: BankSession,
    domain: SourceDomain,
    source: SourceVersion,
    observe?: (rows: ReadonlyMap<string, ListedFact>) => void,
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
      if (absent && observe !== undefined) observe(new Map())
      return undefined
    }
    const rows = await documentFacts(call, filter, {
      id: source.id,
      revision: source.revision,
      space,
      ...found.provenance,
    })
    if (rows === undefined) return undefined
    // A complete valid-fact listing can disprove a revision even if the earlier
    // document count predates a concurrent invalidation.
    observe?.(rows)
    return rows.size === found.count ? { rows, provenance: found.provenance } : undefined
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
