import { ProviderError } from '#legendlore/common/remote'
import {
  ORIGIN_KEY,
  PROOF_KEY,
  REVISION_KEY,
  WRITER_KEY,
  verifySourceMetadata,
} from '#legendlore/common/source-domain'
import { memorySpace, protocolTag, semanticTags } from '#legendlore/common/spaces'
import { pathSegment } from '#legendlore/providers/hindsight/config'
import { matchesTags } from '#legendlore/providers/hindsight/policy'

import type {
  ListMemoryUnitsResponse,
  RecallResponse,
  RecallResult,
} from '@vectorize-io/hindsight-client'

import type { SourceVersion } from '#legendlore/common/remote'
import type { SourceDomain } from '#legendlore/common/source-domain'
import type { TagScope } from '#legendlore/providers/hindsight/policy'

export { ORIGIN_KEY, PROOF_KEY, REVISION_KEY, WRITER_KEY }
export const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/iu

export function wireTags(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((tag) => typeof tag === 'string')
}

function semanticSpace(tags: string[], scope?: TagScope): string | undefined {
  const semantic = semanticTags(tags)
  if (semantic.length === 0 || (scope !== undefined && !matchesTags(semantic, scope)))
    return undefined
  return memorySpace(semantic)
}

export function taggedSpace(tags: unknown, scope?: TagScope): string | undefined {
  return wireTags(tags) ? semanticSpace(tags, scope) : undefined
}

function sourceRevision(metadata: unknown): string | undefined {
  if (metadata === null || typeof metadata !== 'object' || Array.isArray(metadata)) return undefined
  const value = REVISION_KEY in metadata ? metadata[REVISION_KEY] : undefined
  return typeof value === 'string' && value !== '' ? value : undefined
}

function nativeFact(metadata: unknown, tags: readonly string[]): boolean {
  return (
    !tags.includes(protocolTag) &&
    (metadata == null ||
      (typeof metadata === 'object' &&
        !Array.isArray(metadata) &&
        !(
          REVISION_KEY in metadata ||
          ORIGIN_KEY in metadata ||
          WRITER_KEY in metadata ||
          PROOF_KEY in metadata
        )))
  )
}

export function sourceOf(
  row: unknown,
  space: string,
  domain?: SourceDomain,
  factRevision?: string,
): SourceVersion | undefined {
  if (row === null || typeof row !== 'object' || Array.isArray(row)) return undefined
  const id = 'document_id' in row ? row.document_id : undefined
  const metadata = 'metadata' in row ? row.metadata : undefined
  const tags = 'tags' in row ? row.tags : undefined
  if (!wireTags(tags)) return undefined
  if (nativeFact(metadata, tags)) {
    if (
      factRevision === undefined ||
      typeof id !== 'string' ||
      !id ||
      !('id' in row) ||
      !pathSegment(row.id)
    )
      return undefined
    return { id: row.id, revision: factRevision, space, externalDocument: id }
  }
  return managedSource(id, metadata, tags, space, domain)
}

function managedSource(
  id: unknown,
  metadata: unknown,
  tags: readonly string[],
  space: string,
  domain: SourceDomain | undefined,
): SourceVersion | undefined {
  if (!pathSegment(id) || !tags.includes(protocolTag)) return undefined
  if (domain !== undefined) {
    const verified = verifySourceMetadata(domain, space, id, metadata)
    return verified === undefined ? undefined : { id, space, ...verified }
  }
  // An incomplete or uncheckable authenticated claim is never a standalone source.
  if (
    typeof metadata !== 'object' ||
    metadata === null ||
    ORIGIN_KEY in metadata ||
    WRITER_KEY in metadata ||
    PROOF_KEY in metadata
  )
    return undefined
  const revision = sourceRevision(metadata)
  return revision === undefined ? undefined : { id, revision, space }
}

export function sameSource(left: SourceVersion, right: SourceVersion): boolean {
  return left.id === right.id && left.revision === right.revision
}

export function sameProvenance(left: SourceVersion, right: SourceVersion): boolean {
  return (
    left.space === right.space &&
    left.externalDocument === right.externalDocument &&
    left.origin === right.origin &&
    left.writer === right.writer &&
    left.proof === right.proof
  )
}

export function count(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

type ListPage = { items: unknown[]; total: number; limit: number; offset: number }

export function page<T extends ListPage>(value: T, limit: number, offset: number): T {
  validateObject(value)
  if (
    !Array.isArray(value.items) ||
    !count(value.total) ||
    !count(value.limit) ||
    value.offset !== offset ||
    value.items.length > Math.min(limit, value.limit) ||
    (value.items.length === 0 ? offset < value.total : offset + value.items.length > value.total)
  ) {
    throw new ProviderError('contract', 'Hindsight returned an invalid list page')
  }
  return value
}

export function timestamp(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    /^\d{4}-\d{2}-\d{2}T/u.test(value) &&
    Number.isFinite(Date.parse(value))
  )
}

type SourceFactType = 'world' | 'experience'
type FactType = SourceFactType | 'observation'

type Candidate = { id: string; text: string; space: string; revision?: string; time?: string }

type Support = { ids: readonly string[]; complete: boolean }
export type ReadMemory = Candidate &
  (
    | {
        kind: 'fact'
        type: SourceFactType
        tags: string[]
        source?: SourceVersion
        externalDocument?: string
      }
    | { kind: 'observation'; type: 'observation'; support?: Support }
  )
export type ListedFact = Extract<ReadMemory, { kind: 'fact' }> & {
  revision: string
  time: string
  source: SourceVersion
}

type ReadEvidence = { observations?: boolean; domain?: SourceDomain }
type ListRow = ListMemoryUnitsResponse['items'][number]

function supportIds(value: string[] | null | undefined): Support | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined
  const ids = new Set<string>()
  for (const id of value) if (pathSegment(id)) ids.add(id)
  if (ids.size === 0) return undefined
  // Keep usable IDs for local suppression without treating incomplete evidence as proof.
  const complete = ids.size === value.length
  return { ids: complete ? value : [...ids], complete }
}

function validateObject(value: unknown): void {
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    throw new ProviderError('contract', 'Hindsight returned an invalid object')
}

function readMemory(
  row: RecallResult | ListRow,
  type: FactType,
  space: string,
  tags: string[],
  support: string[] | null | undefined,
  domain: SourceDomain | undefined,
): ReadMemory | undefined {
  const { id, text, document_id: documentId, metadata } = row
  if (!pathSegment(id) || typeof text !== 'string') {
    throw new ProviderError('contract', 'Hindsight returned an invalid memory row')
  }
  if (type === 'observation')
    return { id, text, space, kind: 'observation', type, support: supportIds(support) }
  if (nativeFact(metadata, tags)) {
    const externalDocument = typeof documentId === 'string' && documentId ? documentId : undefined
    return { id, text, space, kind: 'fact', type, tags, externalDocument }
  }
  const source = managedSource(documentId, metadata, tags, space, domain)
  if (source !== undefined) return { id, text, space, kind: 'fact', type, tags, source }
  return undefined
}

function supportedType(value: unknown, observations?: boolean): value is FactType {
  return value === 'world' || value === 'experience' || (value === 'observation' && !!observations)
}

export function* rankedMemories(
  value: RecallResponse,
  scope: TagScope,
  { observations, domain }: ReadEvidence,
): Generator<ReadMemory> {
  validateObject(value)
  const { results } = value
  if (!Array.isArray(results))
    throw new ProviderError('contract', 'Hindsight returned an invalid recall result')
  for (const entry of results) {
    validateObject(entry)
    const { tags, type } = entry
    if (!wireTags(tags) || !supportedType(type, observations)) continue
    const space = semanticSpace(tags, scope)
    if (space === undefined) continue
    const memory = readMemory(entry, type, space, tags, entry.source_fact_ids, domain)
    if (memory === undefined) continue
    if (timestamp(entry.mentioned_at)) memory.time = entry.mentioned_at
    yield memory
  }
}

export function recentMemory(
  value: ListRow,
  scope: TagScope,
  { observations, domain }: ReadEvidence,
): ReadMemory | undefined {
  validateObject(value)
  const { tags, fact_type: type, updated_at: updated, mentioned_at: mentioned } = value
  if (value.state !== 'valid' || !wireTags(tags) || !supportedType(type, observations))
    return undefined
  const space = semanticSpace(tags, scope)
  if (space === undefined) return undefined
  const memory = readMemory(value, type, space, tags, value.source_memory_ids, domain)
  if (memory === undefined) return undefined
  if (timestamp(updated)) memory.revision = updated
  const time = timestamp(mentioned) ? mentioned : memory.revision
  if (time !== undefined) memory.time = time
  return memory
}

/** Curation and enhancement require the actual unit version and its source. */
export function listedFact(
  value: ListRow,
  scope: TagScope,
  domain?: SourceDomain,
): ListedFact | undefined {
  const row = recentMemory(value, scope, { domain })
  if (row?.kind !== 'fact' || row.revision === undefined) return undefined
  const { id, revision, space, externalDocument } = row
  const source =
    row.source ??
    (externalDocument === undefined ? undefined : { id, revision, space, externalDocument })
  if (source !== undefined) return { ...row, revision, time: row.time ?? revision, source }
  return undefined
}
