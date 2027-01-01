import { sdk } from '@vectorize-io/hindsight-client'

import { ProviderError } from '#legendlore/common/remote'
import { ORIGIN_KEY, PROOF_KEY, REVISION_KEY, WRITER_KEY } from '#legendlore/common/source-domain'
import {
  field,
  MAX_DOCUMENTS,
  MAX_FACTS_PER_DOCUMENT,
  object,
  segment,
} from '#legendlore/migration/files'
import { connection } from '#legendlore/providers/hindsight/config'
import { configureHindsight } from '#legendlore/providers/hindsight/policy'
import { count, exactTag, page, timestamp, UUID } from '#legendlore/providers/hindsight/provenance'

import type {
  LegacyDocumentProof,
  LegacyDocumentRef,
  LegacyFact,
  MigrationProvider,
} from '#legendlore/migration/provider'
import type { HindsightSession } from '#legendlore/providers/hindsight/policy'

const PAGE = 50
const MAX_FACT_BYTES = 64 * 1024

type DocumentVersion = Omit<LegacyDocumentProof, 'facts'> & { count: number }

function lookup(ref: LegacyDocumentRef, offset: number) {
  return { tags: [ref.tag], tags_match: 'exact' as const, limit: PAGE, offset }
}

function legacyRevision(metadata: unknown): string | null | undefined {
  if (metadata === null || metadata === undefined) return null
  if (!object(metadata)) return undefined
  // A shared, authored source may only be used through the normal proof lane.
  if (ORIGIN_KEY in metadata || WRITER_KEY in metadata || PROOF_KEY in metadata) return undefined
  if (!(REVISION_KEY in metadata)) return null
  return field(metadata[REVISION_KEY]) ? metadata[REVISION_KEY] : undefined
}

async function findVersion(
  call: HindsightSession,
  ref: LegacyDocumentRef,
  q?: string,
): Promise<DocumentVersion | null | undefined> {
  let total: number | undefined
  let found: DocumentVersion | undefined
  for (let offset = 0; ;) {
    // oxlint-disable-next-line no-await-in-loop -- Complete the bounded exact-scope search before trusting its result.
    const { data } = await sdk.listDocuments({
      ...call.read,
      path: { bank_id: ref.bank },
      query: { ...lookup(ref, offset), ...(q === undefined ? {} : { q }) },
    })
    const result = page(data, PAGE, offset)
    if (result.total_is_estimate === true) {
      if (q === undefined) return undefined
      // The substring index can be capped because q also matches document text.
      // oxlint-disable-next-line no-await-in-loop -- Only the non-estimated exact-tag index can settle the capped lookup.
      return await findVersion(call, ref)
    }
    total ??= result.total
    if (result.total !== total || total > MAX_DOCUMENTS || offset + result.items.length > total)
      return undefined
    for (const entry of result.items) {
      if (entry?.id !== ref.id) continue
      if (
        found !== undefined ||
        entry.bank_id !== ref.bank ||
        !exactTag(entry.tags, ref.tag) ||
        !timestamp(entry.updated_at) ||
        !count(entry.memory_unit_count) ||
        entry.memory_unit_count > MAX_FACTS_PER_DOCUMENT
      )
        return undefined
      const revision = legacyRevision(entry.document_metadata)
      if (revision === undefined) return undefined
      found = { revision, updatedAt: entry.updated_at, count: entry.memory_unit_count }
    }
    offset += result.items.length
    if (offset === total) return found ?? null
    if (result.items.length === 0) return undefined
  }
}

async function readFacts(
  call: HindsightSession,
  ref: LegacyDocumentRef,
  version: DocumentVersion,
): Promise<LegacyFact[] | undefined> {
  const facts: LegacyFact[] = []
  const seen = new Set<string>()
  for (;;) {
    const offset = facts.length
    // oxlint-disable-next-line no-await-in-loop -- All live facts must match the pinned version and exact legacy scope.
    const { data } = await sdk.listMemories({
      ...call.read,
      path: { bank_id: ref.bank },
      query: {
        ...lookup(ref, offset),
        document_id: ref.id,
        state: 'valid',
        time_field: 'created_at',
      },
    })
    const result = page(data, PAGE, offset)
    if (result.total !== version.count || offset + result.items.length > version.count)
      return undefined
    for (const fact of result.items) {
      if (
        fact?.document_id !== ref.id ||
        fact.state !== 'valid' ||
        !exactTag(fact.tags, ref.tag) ||
        legacyRevision(fact.metadata) !== version.revision ||
        !segment(fact.id) ||
        seen.has(fact.id) ||
        !timestamp(fact.updated_at) ||
        (fact.fact_type !== 'world' && fact.fact_type !== 'experience') ||
        typeof fact.text !== 'string' ||
        fact.text.trim() === '' ||
        Buffer.byteLength(fact.text) > MAX_FACT_BYTES
      )
        return undefined
      seen.add(fact.id)
      facts.push({ id: fact.id, updatedAt: fact.updated_at, type: fact.fact_type, text: fact.text })
    }
    if (facts.length === version.count) return facts
    if (result.items.length === 0) return undefined
  }
}

/** SDK-only reads from explicitly catalogued legacy scopes on the configured service. */
export function openHindsightMigration(options: unknown): MigrationProvider {
  if (!object(options))
    throw new ProviderError('rejected', 'Invalid Hindsight migration configuration')
  const { migrationCatalog: _catalog, ...raw } = options
  const parsed = connection(raw)
  const open = configureHindsight({
    ...parsed,
    // Legacy exact tags are not new-domain tags. The separate signed catalog authorizes this lane.
    namespace: undefined,
    writer: undefined,
    sourceKey: undefined,
    provisionBanks: undefined,
  })
  function openRead(tag: string, signal: AbortSignal): Promise<HindsightSession> {
    return open({
      key: tag,
      signal,
      check: () => signal.throwIfAborted(),
      verify: () => Promise.resolve(),
    })
  }
  return {
    async isAbsent(ref, signal) {
      if (!segment(ref.bank) || !segment(ref.id) || !field(ref.tag) || ref.tag.includes('*'))
        return false
      const call = await openRead(ref.tag, signal)
      return (await findVersion(call, ref)) === null
    },
    async readDocument(ref, signal) {
      if (!segment(ref.bank) || !segment(ref.id) || !field(ref.tag) || ref.tag.includes('*')) {
        throw new ProviderError('rejected', 'Invalid Hindsight historical document reference')
      }
      const call = await openRead(ref.tag, signal)
      const first = await findVersion(call, ref, ref.id)
      if (first == null) return undefined
      const facts = await readFacts(call, ref, first)
      if (facts === undefined) return undefined
      const last = await findVersion(call, ref, ref.id)
      call.signal.throwIfAborted()
      if (
        last?.updatedAt !== first.updatedAt ||
        last.revision !== first.revision ||
        last.count !== first.count
      )
        return undefined
      return { revision: first.revision, updatedAt: first.updatedAt, facts }
    },
    async readOperation(ref, signal) {
      if (!UUID.test(ref.operationId)) return 'unknown'
      if (!segment(ref.bank))
        throw new ProviderError('rejected', 'Invalid Hindsight historical bank')
      const call = await openRead('legendlore-migration-operation', signal)
      let operation
      try {
        const { data } = await sdk.getOperationStatus({
          ...call.probe,
          path: { bank_id: ref.bank, operation_id: ref.operationId },
        })
        operation = data
      } catch (error) {
        if (error instanceof ProviderError && error.kind === 'not_found') return 'unknown'
        throw error
      }
      call.signal.throwIfAborted()
      if (operation?.operation_id !== ref.operationId)
        throw new ProviderError('contract', 'Hindsight did not return the expected operation')
      if (operation.status === 'not_found') return 'absent'
      if (operation.operation_type !== 'retain' && operation.operation_type !== 'batch_retain')
        throw new ProviderError('contract', 'Hindsight did not return a retain operation')
      switch (operation.status) {
        case 'pending':
        case 'processing':
          return 'processing'
        case 'completed':
          return 'completed'
        case 'failed':
          return 'failed'
        case 'cancelled':
          return 'unknown'
        default:
          throw new ProviderError('contract', 'Hindsight returned an invalid operation status')
      }
    },
  }
}
