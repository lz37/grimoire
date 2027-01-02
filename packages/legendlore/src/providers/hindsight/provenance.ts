import { ProviderError } from '#legendlore/common/remote'
import {
  ORIGIN_KEY,
  PROOF_KEY,
  REVISION_KEY,
  WRITER_KEY,
  verifySourceMetadata,
} from '#legendlore/common/source-domain'
import { pathSegment } from '#legendlore/providers/hindsight/config'
import { literalTag } from '#legendlore/providers/hindsight/policy'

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

export function exactTag(tags: unknown, tag: string): boolean {
  return Array.isArray(tags) && tags.length === 1 && tags[0] === tag
}

function observationTags(tags: unknown, scope: TagScope): tags is string[] {
  if (scope.tags_match === 'exact') return exactTag(tags, scope.tags[0])
  return (
    Array.isArray(tags) &&
    tags.every(literalTag) &&
    tags.includes(scope.tags[0]) &&
    new Set(tags).size === tags.length
  )
}

export function sourceRevision(metadata: unknown): string | undefined {
  if (metadata === null || typeof metadata !== 'object' || Array.isArray(metadata)) return undefined
  const value = REVISION_KEY in metadata ? metadata[REVISION_KEY] : undefined
  return typeof value === 'string' && value !== '' ? value : undefined
}

function nativeMetadata(metadata: unknown): boolean {
  return (
    metadata == null ||
    (typeof metadata === 'object' &&
      !Array.isArray(metadata) &&
      !(
        REVISION_KEY in metadata ||
        ORIGIN_KEY in metadata ||
        WRITER_KEY in metadata ||
        PROOF_KEY in metadata
      ))
  )
}

export function sourceOf(
  row: unknown,
  domain?: SourceDomain,
  space?: string,
  factRevision?: string,
): SourceVersion | undefined {
  if (row === null || typeof row !== 'object' || Array.isArray(row)) return undefined
  const id = 'document_id' in row ? row.document_id : undefined
  const metadata = 'metadata' in row ? row.metadata : undefined
  if (domain && space && factRevision && nativeMetadata(metadata)) {
    if (typeof id !== 'string' || !id || !('id' in row) || !pathSegment(row.id)) return undefined
    return { id: row.id, revision: factRevision, externalDocument: id }
  }
  if (!pathSegment(id)) return undefined
  if (domain !== undefined) {
    if (space === undefined) return undefined
    const verified = verifySourceMetadata(domain, space, id, metadata)
    if (verified === undefined) return undefined
    return {
      id,
      revision: verified.revision,
      origin: verified.origin,
      writer: verified.writer,
      proof: verified.proof,
    }
  }
  const revision = sourceRevision(metadata)
  if (revision !== undefined) return { id, revision }
  return undefined
}

export function sameSource(left: SourceVersion, right: SourceVersion): boolean {
  return left.id === right.id && left.revision === right.revision
}

export function sameProvenance(left: SourceVersion, right: SourceVersion): boolean {
  return (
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

type FactType = 'world' | 'experience' | 'observation'

type Candidate = {
  id: string
  text: string
  type: FactType
}

export type RankedMemory = Candidate & {
  source?: SourceVersion
  externalDocument?: string
  tags?: string[]
}

export type ListedMemory = Candidate & { revision: string; time: string } & (
    | { kind: 'fact'; source: SourceVersion }
    | { kind: 'observation'; tags: string[]; proof: string[] }
  )

type ReadEvidence = { observations?: boolean; domain?: SourceDomain; space?: string }

function candidate(row: object, type: unknown): Candidate | undefined {
  if (type !== 'world' && type !== 'experience' && type !== 'observation') return undefined
  const id = 'id' in row ? row.id : undefined
  const text = 'text' in row ? row.text : undefined
  if (!pathSegment(id) || typeof text !== 'string') {
    throw new ProviderError('contract', 'Hindsight returned an invalid memory row')
  }
  return { id, text, type }
}

export function rankedMemories(
  value: RecallResponse,
  scope: TagScope,
  { observations, domain, space }: ReadEvidence,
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
    const derived = entry.type === 'observation'
    const tags =
      derived && observations && observationTags(entry.tags, scope) ? entry.tags : undefined
    if (derived ? tags === undefined : !exactTag(entry.tags, scope.tags[0])) continue
    const memory = candidate(entry, entry.type)
    if (memory === undefined || ranked.has(memory.id)) continue
    if (tags !== undefined) {
      ranked.set(memory.id, { ...memory, tags })
    } else if (domain && space && entry.document_id && nativeMetadata(entry.metadata)) {
      // A ranking carries no revision. Only the current scoped listing can supply it.
      ranked.set(memory.id, { ...memory, externalDocument: entry.document_id })
    } else {
      const source = sourceOf(entry, domain, space)
      if (source !== undefined) ranked.set(memory.id, { ...memory, source })
    }
  }
  return ranked
}

export function listedMemory(
  value: ListMemoryUnitsResponse['items'][number],
  scope: TagScope,
  { observations, domain, space }: ReadEvidence = {},
): ListedMemory | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    throw new ProviderError('contract', 'Hindsight returned an invalid object')
  if (value.state !== 'valid') return undefined
  const derived = value.fact_type === 'observation'
  const tags =
    derived && observations && observationTags(value.tags, scope) ? value.tags : undefined
  if (derived ? tags === undefined : !exactTag(value.tags, scope.tags[0])) return undefined
  const memory = candidate(value, value.fact_type)
  const updated = value.updated_at
  if (memory === undefined || !timestamp(updated)) return undefined
  const time = timestamp(value.mentioned_at) ? value.mentioned_at : updated
  if (tags !== undefined) {
    const proof = value.source_memory_ids
    if (
      !Array.isArray(proof) ||
      proof.length === 0 ||
      !proof.every(pathSegment) ||
      new Set(proof).size !== proof.length
    )
      return undefined
    return { ...memory, kind: 'observation', revision: updated, time, tags, proof }
  }
  const source = sourceOf(value, domain, space, updated)
  if (source !== undefined) return { ...memory, kind: 'fact', revision: updated, time, source }
  return undefined
}

export function matchesRank(row: ListedMemory, rank: RankedMemory): boolean {
  if (row.type !== rank.type || row.text !== rank.text) return false
  if (row.kind === 'observation') {
    const tags = rank.tags
    return (
      tags !== undefined &&
      row.tags.length === tags.length &&
      row.tags.every((tag) => tags.includes(tag))
    )
  }
  if (rank.externalDocument !== undefined)
    return rank.externalDocument === row.source.externalDocument
  return (
    rank.source !== undefined &&
    sameSource(row.source, rank.source) &&
    sameProvenance(row.source, rank.source)
  )
}
