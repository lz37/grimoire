import { sdk } from '@vectorize-io/hindsight-client'

import { ProviderError, newer } from '#legendlore/common/remote'
import { PAGE_SIZE, documentFacts, memoryPages } from '#legendlore/providers/hindsight/memory-pages'
import { HindsightAuthorizationError, tagScope } from '#legendlore/providers/hindsight/policy'
import {
  UUID,
  rankedMemories,
  recentMemory,
  sameProvenance,
  sameSource,
} from '#legendlore/providers/hindsight/provenance'

import type { RemoteRecord, RemoteScope, SourceVersion } from '#legendlore/common/remote'
import type { BankSession } from '#legendlore/providers/hindsight/bank'
import type { HindsightConnection } from '#legendlore/providers/hindsight/config'
import type { ListedFact, ReadMemory } from '#legendlore/providers/hindsight/provenance'

type Accept = (record: RemoteRecord) => boolean
type Owns = (source: SourceVersion) => boolean
type CurrentSupport = { revision: string; source?: SourceVersion }
type Pending = { item: RemoteRecord } & (
  | { ids?: undefined }
  | { ids: readonly string[]; revision: string; manage: boolean }
)

function display(row: ReadMemory): RemoteRecord {
  const { id, space, kind, text, revision, time } = row
  const item: RemoteRecord = {
    id,
    space,
    kind,
    text,
    sources: kind === 'fact' && row.source !== undefined ? [row.source] : [],
    displayOnly: true,
  }
  if (revision !== undefined) item.revision = revision
  if (time !== undefined) item.time = time
  if (kind === 'fact') {
    if (row.externalDocument !== undefined) item.externalDocument = row.externalDocument
  } else if (row.support !== undefined) {
    item.unresolvedFactIds = row.support.ids
  }
  return item
}

function currentObservation(
  { item, ids, revision, manage }: Extract<Pending, { ids: readonly string[] }>,
  facts: ReadonlyMap<string, CurrentSupport>,
): boolean {
  let proven: { sources: Map<string, SourceVersion>; proof: SourceVersion[] } | undefined = manage
    ? { sources: new Map(), proof: [] }
    : undefined
  for (const id of ids) {
    const fact = facts.get(id)
    if (fact !== undefined && newer(fact.revision, revision)) return false
    if (proven === undefined) continue
    if (fact?.source === undefined) {
      proven = undefined
      continue
    }
    const { source } = fact
    const previous = proven.sources.get(source.id)
    if (
      previous !== undefined &&
      (!sameSource(previous, source) || !sameProvenance(previous, source))
    ) {
      proven = undefined
      continue
    }
    proven.sources.set(source.id, source)
    proven.proof.push({ id, revision: fact.revision, space: item.space, sourceId: source.id })
  }
  if (proven !== undefined) {
    item.sources = [...proven.sources.values()]
    item.proof = proven.proof
    delete item.unresolvedFactIds
    delete item.displayOnly
  }
  return true
}

async function recent(
  call: BankSession,
  limit: number,
  accept: Accept | undefined,
  owns: Owns | undefined,
  observe: RemoteScope['observe'],
): Promise<RemoteRecord[]> {
  const result: RemoteRecord[] = []
  const seen = new Set<string>()
  const support = call.observations ? new Map<string, CurrentSupport>() : undefined
  const append = (item: RemoteRecord): boolean => {
    if (seen.has(item.id) || accept?.(item) === false) return false
    seen.add(item.id)
    result.push(item)
    return result.length === limit
  }
  for await (const { items } of memoryPages(call, () =>
    Math.min(PAGE_SIZE, limit - result.length),
  )) {
    let pending: Pending[] | undefined
    for (const entry of items) {
      const row = recentMemory(entry, call.selection, call)
      if (row === undefined) continue
      let item = display(row)
      const { revision } = row
      if (row.kind === 'fact') {
        observe?.(item)
        const { source } = row
        const owned = row.space === call.space && source !== undefined && owns?.(source)
        if (support !== undefined && revision !== undefined) {
          const previous = support.get(row.id)
          // Repeated rows can veto a stale observation but cannot establish ownership proof.
          support.set(row.id, {
            revision:
              previous !== undefined && newer(previous.revision, revision)
                ? previous.revision
                : revision,
            source: previous === undefined && owned ? source : undefined,
          })
        }
        if (owned) {
          if (observe !== undefined) item = { ...item }
          if (revision === undefined) item.managementIncomplete = true
          else if (UUID.test(row.id)) delete item.displayOnly
        }
      } else if (revision !== undefined && row.support !== undefined) {
        pending ??= []
        pending.push({
          item,
          ids: row.support.ids,
          revision,
          manage: owns !== undefined && row.space === call.space && row.support.complete,
        })
        continue
      }
      if (pending !== undefined) pending.push({ item })
      else if (append(item)) return result
    }
    if (pending !== undefined && support !== undefined) {
      // A supporting fact later on the same page can contradict an earlier observation.
      for (const candidate of pending) {
        if (candidate.ids !== undefined && !currentObservation(candidate, support)) continue
        if (append(candidate.item)) return result
      }
    }
  }
  return result
}

async function ranked(
  call: BankSession,
  scope: RemoteScope,
  query: string,
  limit: number,
  accept: Accept | undefined,
  owns: Owns | undefined,
  automatic: HindsightConnection['autoRecall'],
): Promise<RemoteRecord[]> {
  const rerank = automatic?.rerank
  const { data } = await sdk.recallMemories({
    ...call.read,
    path: call.path,
    body: {
      query,
      types: call.observations ? undefined : ['world', 'experience'],
      ...call.selection,
      prefer_observations: false,
      include: { entities: null, chunks: null, source_facts: null },
      budget: automatic?.budget,
      max_tokens: automatic?.maxTokens,
      rerank: rerank?.prune !== undefined || rerank?.dedup !== undefined ? rerank : undefined,
    },
  })
  const result: RemoteRecord[] = []
  const seen = new Set<string>()
  const { observe } = scope
  let documents: Map<string, ReadonlyMap<string, ListedFact> | undefined> | undefined
  for (const row of rankedMemories(data, call.selection, call)) {
    if (result.length === limit || seen.has(row.id)) {
      if (row.kind === 'fact' && observe !== undefined) observe(display(row))
      continue
    }
    let item = display(row)
    if (row.kind === 'fact') observe?.(item)
    if (
      row.kind === 'fact' &&
      row.space === call.space &&
      row.source !== undefined &&
      UUID.test(row.id) &&
      owns?.(row.source)
    ) {
      const source = row.source
      documents ??= new Map()
      if (!documents.has(source.id)) {
        let facts: ReadonlyMap<string, ListedFact> | undefined
        try {
          // oxlint-disable-next-line no-await-in-loop -- Get one exact-scope listing per document, only as needed to fill the result.
          facts = await documentFacts(call, tagScope(call.selection.tags, 'all'), source)
        } catch (error) {
          scope.signal.throwIfAborted()
          if (!(error instanceof ProviderError) || error instanceof HindsightAuthorizationError)
            throw error
        }
        documents.set(source.id, facts)
        if (facts !== undefined && observe !== undefined) {
          for (const fact of facts.values()) observe(display(fact))
        }
      }
      const current = documents.get(source.id)?.get(row.id)
      if (observe !== undefined) item = { ...item }
      if (
        current === undefined ||
        !sameSource(current.source, source) ||
        !sameProvenance(current.source, source)
      ) {
        item.managementIncomplete = true
      } else {
        // A revision for changed text is not a credential for the ranked snapshot.
        if (current.text !== row.text || current.type !== row.type) continue
        item.revision = current.revision
        item.time ??= current.time
        delete item.displayOnly
      }
    }
    if (accept?.(item) === false) continue
    seen.add(item.id)
    result.push(item)
    if (result.length === limit && observe === undefined) break
  }
  return result
}

export function recallMemories(
  call: BankSession,
  scope: RemoteScope,
  query: string | undefined,
  limit: number,
  accept: Accept | undefined,
  automatic: HindsightConnection['autoRecall'],
): Promise<RemoteRecord[]> {
  const owns = scope.manage === true ? scope.owns : undefined
  return query === undefined
    ? recent(call, limit, accept, owns, scope.observe)
    : ranked(call, scope, query, limit, accept, owns, scope.automatic ? automatic : undefined)
}
