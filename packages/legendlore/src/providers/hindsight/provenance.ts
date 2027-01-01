import { ProviderError } from '#legendlore/common/remote'
import {
  ORIGIN_KEY,
  PROOF_KEY,
  REVISION_KEY,
  WRITER_KEY,
  verifySourceMetadata,
} from '#legendlore/common/source-domain'
import { pathSegment } from '#legendlore/providers/hindsight/config'

import type {
  ListDocumentsResponse,
  ListMemoryUnitsResponse,
  RecallResponse,
} from '@vectorize-io/hindsight-client'

import type { SourceVersion } from '#legendlore/common/remote'
import type { SourceDomain } from '#legendlore/common/source-domain'

export { ORIGIN_KEY, PROOF_KEY, REVISION_KEY, WRITER_KEY }
export const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/iu

export function exactTag(tags: unknown, tag: string): boolean {
  return Array.isArray(tags) && tags.length === 1 && tags[0] === tag
}

export function sourceRevision(metadata: unknown): string | undefined {
  if (metadata === null || typeof metadata !== 'object' || Array.isArray(metadata)) return undefined
  const value = REVISION_KEY in metadata ? metadata[REVISION_KEY] : undefined
  return typeof value === 'string' && value !== '' ? value : undefined
}

export function sourceOf(
  row: unknown,
  domain?: SourceDomain,
  space?: string,
): SourceVersion | undefined {
  if (row === null || typeof row !== 'object' || Array.isArray(row)) return undefined
  const id = 'document_id' in row ? row.document_id : undefined
  const metadata = 'metadata' in row ? row.metadata : undefined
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
  if (
    left.origin === undefined &&
    left.writer === undefined &&
    left.proof === undefined &&
    right.origin === undefined &&
    right.writer === undefined &&
    right.proof === undefined
  )
    return true
  return left.origin === right.origin && left.writer === right.writer && left.proof === right.proof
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
    value.limit !== limit ||
    value.offset !== offset ||
    value.items.length > limit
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

function submillis(value: string): string {
  return (value.match(/\.\d{3}(\d+)/u)?.[1] ?? '').padEnd(3, '0')
}

/** Dates in the 1.3.0 list serialize PostgreSQL's sub-millisecond precision. */
export function newer(left: string, right: string): boolean {
  if (left === right) return false
  const delta = Date.parse(left) - Date.parse(right)
  if (delta !== 0) return delta > 0
  return submillis(left) > submillis(right)
}

type FactType = 'world' | 'experience' | 'observation'

type Candidate = {
  id: string
  text: string
  type: FactType
}

export type RankedMemory = Candidate & { source?: SourceVersion }

export type ListedMemory = Candidate & { revision: string; time: string } & (
    | { kind: 'fact'; source: SourceVersion }
    | { kind: 'observation'; proof: string[] }
  )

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
  tag: string,
  observations: boolean,
  domain?: SourceDomain,
  space?: string,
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
    if (!exactTag(entry.tags, tag) || (!observations && entry.type === 'observation')) continue
    const memory = candidate(entry, entry.type)
    if (memory === undefined || ranked.has(memory.id)) continue
    if (memory.type === 'observation') {
      ranked.set(memory.id, memory)
    } else {
      const source = sourceOf(entry, domain, space)
      if (source !== undefined) ranked.set(memory.id, { ...memory, source })
    }
  }
  return ranked
}

export function listedMemory(
  value: ListMemoryUnitsResponse['items'][number],
  tag: string,
  observations = false,
  domain?: SourceDomain,
  space?: string,
): ListedMemory | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    throw new ProviderError('contract', 'Hindsight returned an invalid object')
  if (
    !exactTag(value.tags, tag) ||
    value.state !== 'valid' ||
    (!observations && value.fact_type === 'observation')
  )
    return undefined
  const memory = candidate(value, value.fact_type)
  const updated = value.updated_at
  if (memory === undefined || !timestamp(updated)) return undefined
  const time = timestamp(value.mentioned_at) ? value.mentioned_at : updated
  if (memory.type === 'observation') {
    const proof = value.source_memory_ids
    if (!Array.isArray(proof) || proof.length === 0 || !proof.every(pathSegment)) return undefined
    return { ...memory, kind: 'observation', revision: updated, time, proof }
  }
  const source = sourceOf(value, domain, space)
  if (source !== undefined) return { ...memory, kind: 'fact', revision: updated, time, source }
  return undefined
}

export function matchesRank(row: ListedMemory, rank: RankedMemory): boolean {
  return (
    row.type === rank.type &&
    row.text === rank.text &&
    (row.kind === 'observation' ||
      (rank.source !== undefined &&
        sameSource(row.source, rank.source) &&
        sameProvenance(row.source, rank.source)))
  )
}
