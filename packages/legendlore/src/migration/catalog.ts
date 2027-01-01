import { createHmac, timingSafeEqual } from 'node:crypto'

import { ProviderError } from '#legendlore/common/remote'
import { originMarker } from '#legendlore/common/source-domain'
import {
  date,
  field,
  hexDigest,
  json,
  logicalSpace,
  MAX_DOCUMENTS,
  MAX_FACTS_PER_DOCUMENT,
  MAX_FILE_BYTES,
  MigrationError,
  object,
  segment,
} from '#legendlore/migration/files'

import type { RemoteRecord, RemoteReference } from '#legendlore/common/remote'
import type { SourceDomain } from '#legendlore/common/source-domain'
import type {
  LegacyDocumentProof,
  LegacyDocumentRef,
  MigrationProvider,
} from '#legendlore/migration/provider'

export interface MigrationCatalogTarget {
  readonly bank: string
  readonly bankMode?: 'shared' | 'per-space'
}

export interface MigrationCatalogEntry extends LegacyDocumentRef {
  readonly space: string
  readonly origin: string
  readonly revision: string | null
  readonly updatedAt: string
  readonly fingerprint: string
  readonly factIds: readonly string[]
}

type CatalogPayload = {
  version: 1
  namespace: string
  bank: string
  bankMode: 'shared' | 'per-space'
  entries: readonly MigrationCatalogEntry[]
}

export interface MigrationCatalog {
  has(space: string): boolean
  allows(space: string, record: RemoteReference): boolean
  recall(
    space: string,
    query: string | undefined,
    limit: number,
    signal: AbortSignal,
    provider: MigrationProvider,
    accept?: (record: RemoteRecord) => boolean,
  ): Promise<RemoteRecord[]>
  verify(
    provider: MigrationProvider,
    signal: AbortSignal,
  ): Promise<{ current: number; stale: number }>
}

function documentFingerprint(
  domain: SourceDomain,
  ref: LegacyDocumentRef,
  document: LegacyDocumentProof,
): string {
  const hmac = createHmac('sha256', domain.sourceKey).update(
    JSON.stringify([
      'legendlore-legacy-document-v1',
      domain.namespace,
      ref.bank,
      ref.tag,
      ref.id,
      document.revision,
      document.updatedAt,
    ]),
  )
  const facts = [...document.facts].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  for (const fact of facts) {
    hmac.update('\0').update(JSON.stringify([fact.id, fact.updatedAt, fact.type, fact.text]))
  }
  return hmac.digest('hex')
}

export function catalogEntry(
  domain: SourceDomain,
  space: string,
  originNode: string,
  ref: LegacyDocumentRef,
  document: LegacyDocumentProof,
  factIds: readonly string[],
): MigrationCatalogEntry {
  return {
    bank: ref.bank,
    tag: ref.tag,
    id: ref.id,
    space,
    origin: originMarker(domain, originNode),
    revision: document.revision,
    updatedAt: document.updatedAt,
    fingerprint: documentFingerprint(domain, ref, document),
    factIds: [...factIds].sort(),
  }
}

function catalogSignature(domain: SourceDomain, payload: CatalogPayload): string {
  return createHmac('sha256', domain.sourceKey)
    .update('legendlore-migration-catalog-v1\0')
    .update(JSON.stringify(payload))
    .digest('hex')
}

export function serializeMigrationCatalog(
  domain: SourceDomain,
  target: MigrationCatalogTarget,
  entries: readonly MigrationCatalogEntry[],
): string {
  const payload: CatalogPayload = {
    version: 1,
    namespace: domain.namespace,
    bank: target.bank,
    bankMode: target.bankMode ?? 'shared',
    entries,
  }
  const output = JSON.stringify({ payload, signature: catalogSignature(domain, payload) }) + '\n'
  if (Buffer.byteLength(output) > MAX_FILE_BYTES)
    throw new MigrationError('Migration catalog exceeds its size limit')
  return output
}

export function parseCatalogEntry(value: unknown): MigrationCatalogEntry {
  if (
    !object(value) ||
    !segment(value.bank) ||
    !field(value.tag) ||
    !segment(value.id) ||
    !logicalSpace(value.space) ||
    !hexDigest(value.origin) ||
    (value.revision !== null && !field(value.revision)) ||
    !date(value.updatedAt) ||
    !hexDigest(value.fingerprint) ||
    !Array.isArray(value.factIds) ||
    value.factIds.length === 0 ||
    value.factIds.length > MAX_FACTS_PER_DOCUMENT
  )
    throw new MigrationError('Invalid migration catalog entry')
  const factIds: string[] = []
  for (const id of value.factIds) {
    if (!segment(id)) throw new MigrationError('Invalid migration catalog fact reference')
    factIds.push(id)
  }
  return {
    bank: value.bank,
    tag: value.tag,
    id: value.id,
    space: value.space,
    origin: value.origin,
    revision: value.revision,
    updatedAt: value.updatedAt,
    fingerprint: value.fingerprint,
    factIds,
  }
}

function parseCatalog(
  value: unknown,
  domain: SourceDomain,
  target: MigrationCatalogTarget,
): CatalogPayload {
  if (!object(value) || !object(value.payload) || !hexDigest(value.signature))
    throw new MigrationError('Invalid migration catalog')
  const { version, namespace, bank, entries } = value.payload
  const bankMode = target.bankMode ?? 'shared'
  if (
    version !== 1 ||
    namespace !== domain.namespace ||
    bank !== target.bank ||
    value.payload.bankMode !== bankMode ||
    !Array.isArray(entries) ||
    entries.length > MAX_DOCUMENTS
  )
    throw new MigrationError('Migration catalog does not match the configured domain')
  const payload: CatalogPayload = {
    version,
    namespace,
    bank,
    bankMode,
    entries: entries.map(parseCatalogEntry),
  }
  if (
    !timingSafeEqual(
      Buffer.from(value.signature, 'hex'),
      Buffer.from(catalogSignature(domain, payload), 'hex'),
    )
  )
    throw new MigrationError('Invalid migration catalog signature')
  const documents = new Set<string>()
  const facts = new Set<string>()
  for (const entry of payload.entries) {
    const document = `${entry.bank}\0${entry.id}`
    if (documents.has(document)) throw new MigrationError('Conflicting migration catalog documents')
    documents.add(document)
    for (const id of entry.factIds) {
      const fact = `${entry.space}\0${id}`
      if (facts.has(fact)) throw new MigrationError('Conflicting migration catalog facts')
      facts.add(fact)
    }
  }
  return payload
}

export function loadMigrationCatalog(
  path: string,
  domain: SourceDomain,
  target: MigrationCatalogTarget,
): MigrationCatalog {
  const { entries } = parseCatalog(json(path), domain, target)
  const bySpace = new Map<string, MigrationCatalogEntry[]>()
  for (const entry of entries) {
    const group = bySpace.get(entry.space)
    if (group === undefined) bySpace.set(entry.space, [entry])
    else group.push(entry)
  }
  for (const group of bySpace.values())
    group.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))

  const admitted = new WeakMap<RemoteReference, string>()
  async function current(
    entry: MigrationCatalogEntry,
    provider: MigrationProvider,
    signal: AbortSignal,
  ) {
    signal.throwIfAborted()
    const proof = await provider.readDocument(entry, signal)
    signal.throwIfAborted()
    if (
      proof?.revision !== entry.revision ||
      proof.updatedAt !== entry.updatedAt ||
      documentFingerprint(domain, entry, proof) !== entry.fingerprint
    )
      return undefined
    return proof
  }

  return {
    has: (space) => bySpace.has(space),
    allows: (space, record) => admitted.get(record) === space,
    async recall(space, query, limit, signal, provider, accept) {
      const group = bySpace.get(space)
      if (group === undefined || limit <= 0) return []
      const terms = query?.trim().toLowerCase().split(/\s+/u).filter(Boolean)
      const records: RemoteRecord[] = []
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(5_000)])
      for (const entry of group) {
        // oxlint-disable-next-line no-await-in-loop -- Verify only as many sources as the scoped result needs.
        const proof = await current(entry, provider, deadline).catch((error: unknown) => {
          signal.throwIfAborted()
          if (deadline.aborted)
            throw new ProviderError(
              'unavailable',
              'Historical memory proof exceeded its read budget',
            )
          throw error
        })
        if (proof === undefined) continue
        const eligible = new Set(entry.factIds)
        const sorted = [...proof.facts].sort(
          (a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt),
        )
        for (const fact of sorted) {
          if (!eligible.has(fact.id)) continue
          if (terms?.length) {
            const text = fact.text.toLowerCase()
            if (!terms.every((term) => text.includes(term))) continue
          }
          const record: RemoteRecord = {
            id: fact.id,
            revision: fact.updatedAt,
            kind: 'fact',
            text: fact.text,
            time: fact.updatedAt,
            sources: [
              { id: entry.id, revision: entry.revision ?? entry.updatedAt, origin: entry.origin },
            ],
          }
          admitted.set(record, space)
          if (accept !== undefined && !accept(record)) continue
          records.push(record)
          if (records.length === limit) return records
        }
      }
      return records
    },
    async verify(provider, signal) {
      let matched = 0
      for (const entry of entries) {
        // oxlint-disable-next-line no-await-in-loop -- One bounded read at a time over the imported catalog.
        if ((await current(entry, provider, signal)) !== undefined) matched += 1
      }
      return { current: matched, stale: entries.length - matched }
    },
  }
}
