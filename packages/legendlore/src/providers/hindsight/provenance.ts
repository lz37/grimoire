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
  ListDocumentsResponse,
  ListMemoryUnitsResponse,
  RecallResponse,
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

type ListPage = ListDocumentsResponse | ListMemoryUnitsResponse

export function page<T extends ListPage>(value: T, limit: number, offset: number): T {
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    throw new ProviderError('contract', 'Hindsight returned an invalid object')
  if (
    !Array.isArray(value.items) ||
    !count(value.total) ||
    !count(value.limit) ||
    value.offset !== offset ||
    value.items.length > Math.min(limit, value.limit) ||
    (value.items.length === 0 && offset < value.total)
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

type Candidate = {
  id: string
  text: string
  type: FactType
  space: string
}

export type RankedMemory = Candidate & {
  source?: SourceVersion
  externalDocument?: string
}

export type ListedMemory = Candidate & { revision: string; time: string } & (
    | { kind: 'fact'; type: SourceFactType; source: SourceVersion; tags: string[] }
    | { kind: 'observation'; type: 'observation'; proof: string[] }
  )

type ReadEvidence = { observations?: boolean; domain?: SourceDomain }

function candidate(row: object, type: unknown, space: string): Candidate | undefined {
  if (type !== 'world' && type !== 'experience' && type !== 'observation') return undefined
  const id = 'id' in row ? row.id : undefined
  const text = 'text' in row ? row.text : undefined
  if (!pathSegment(id) || typeof text !== 'string') {
    throw new ProviderError('contract', 'Hindsight returned an invalid memory row')
  }
  return { id, text, type, space }
}

export function rankedMemories(
  value: RecallResponse,
  scope: TagScope,
  { observations, domain }: ReadEvidence,
): Map<string, RankedMemory> {
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    throw new ProviderError('contract', 'Hindsight returned an invalid object')
  const results = value.results
  if (!Array.isArray(results))
    throw new ProviderError('contract', 'Hindsight returned an invalid recall result')
  const ranked = new Map<string, RankedMemory>()
  for (const entry of results) {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry))
      throw new ProviderError('contract', 'Hindsight returned an invalid object')
    const tags = entry.tags
    if (!wireTags(tags)) continue
    const space = semanticSpace(tags, scope)
    if (space === undefined || (entry.type === 'observation' && !observations)) continue
    const memory = candidate(entry, entry.type, space)
    if (memory === undefined || ranked.has(memory.id)) continue
    if (memory.type === 'observation') {
      ranked.set(memory.id, memory)
    } else if (
      typeof entry.document_id === 'string' &&
      entry.document_id &&
      nativeFact(entry.metadata, tags)
    ) {
      // A ranking carries no revision. Only the current scoped listing can supply it.
      ranked.set(memory.id, { ...memory, externalDocument: entry.document_id })
    } else {
      const source = sourceOf(entry, space, domain)
      if (source !== undefined) ranked.set(memory.id, { ...memory, source })
    }
  }
  return ranked
}

export function listedMemory(
  value: ListMemoryUnitsResponse['items'][number],
  scope: TagScope,
  { observations, domain }: ReadEvidence = {},
): ListedMemory | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    throw new ProviderError('contract', 'Hindsight returned an invalid object')
  if (value.state !== 'valid') return undefined
  const tags = value.tags
  if (!wireTags(tags)) return undefined
  const space = semanticSpace(tags, scope)
  if (space === undefined || (value.fact_type === 'observation' && !observations)) return undefined
  const memory = candidate(value, value.fact_type, space)
  const updated = value.updated_at
  if (memory === undefined || !timestamp(updated)) return undefined
  const time = timestamp(value.mentioned_at) ? value.mentioned_at : updated
  if (memory.type === 'observation') {
    const proof = value.source_memory_ids
    if (
      !Array.isArray(proof) ||
      proof.length === 0 ||
      !proof.every(pathSegment) ||
      new Set(proof).size !== proof.length
    )
      return undefined
    return { ...memory, kind: 'observation', type: memory.type, revision: updated, time, proof }
  }
  const source = sourceOf(value, space, domain, updated)
  if (source !== undefined)
    return { ...memory, kind: 'fact', type: memory.type, revision: updated, time, source, tags }
  return undefined
}

export function matchesRank(row: ListedMemory, rank: RankedMemory): boolean {
  if (row.type !== rank.type || row.text !== rank.text || row.space !== rank.space) return false
  if (row.kind === 'observation') return true
  if (rank.externalDocument !== undefined)
    return rank.externalDocument === row.source.externalDocument
  return (
    rank.source !== undefined &&
    sameSource(row.source, rank.source) &&
    sameProvenance(row.source, rank.source)
  )
}
