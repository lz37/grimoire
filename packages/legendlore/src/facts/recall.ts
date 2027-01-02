import {
  originMarker,
  saveSourceProvenance,
  verifySourceVersion,
} from '#legendlore/common/source-domain'
import {
  isUnresolvedObservationFactInvalid,
  saveObservationProof,
} from '#legendlore/ledger/fact-claims'
import {
  bumpGeneration,
  findSource,
  isItemInvalid,
  rememberRemoteItems,
} from '#legendlore/ledger/sqlite'

import type { MemoryEnhancement, MemoryItem } from '#legendlore/common/memory'
import type { ProviderRecall } from '#legendlore/common/provider'
import type {
  RemoteContext,
  RemoteRecord,
  RemoteReference,
  SourceVersion,
} from '#legendlore/common/remote'
import type { LegendContext } from '#legendlore/common/types'
import type { Ledger } from '#legendlore/ledger/ledger'
import type { RemoteItemRow } from '#legendlore/ledger/sqlite'

function recordSources(record: RemoteReference): SourceVersion[] {
  const sources: SourceVersion[] = []
  for (const source of record.sources) {
    if (typeof source.id === 'string' && typeof source.revision === 'string') {
      sources.push({
        id: source.id,
        revision: source.revision,
        ...(typeof source.origin === 'string' ? { origin: source.origin } : {}),
        ...(typeof source.writer === 'string' ? { writer: source.writer } : {}),
        ...(typeof source.proof === 'string' ? { proof: source.proof } : {}),
      })
    }
  }
  return sources
}

function recordProofs(record: RemoteReference & Pick<RemoteRecord, 'proof'>): SourceVersion[] {
  if (record.kind !== 'observation' || record.proof === undefined) return []
  const proofs: SourceVersion[] = []
  for (const proof of record.proof) {
    if (typeof proof.id === 'string' && typeof proof.revision === 'string') {
      proofs.push({ id: proof.id, revision: proof.revision })
    }
  }
  return proofs
}

export async function recall(
  ledger: Ledger,
  ctx: LegendContext,
  query: string | undefined,
  limit: number,
  enhance?: MemoryEnhancement,
): Promise<ProviderRecall> {
  const remote = ledger.remote()
  const scope = ledger.remoteScope(ctx)
  const accept = (record: RemoteRecord) => remoteRecordEligible(ledger, ctx.space, record)
  const recalled: { records: RemoteRecord[]; context?: RemoteContext[] } =
    enhance === undefined || remote.recallWithContext === undefined
      ? { records: await remote.recall(scope, query, limit, accept) }
      : await remote.recallWithContext(scope, { query, limit, enhance, accept })
  if (ledger.archive && recalled.records.length < limit) {
    await ctx.verify()
    ctx.check()
    const archived = await ledger.archive.recall(ctx, query, limit - recalled.records.length)
    for (const record of archived) {
      if (record.kind === 'fact' && ledger.archive.allows(ctx.space, record))
        recalled.records.push(record)
    }
  }
  await ctx.verify()
  ctx.check()
  ctx.signal.throwIfAborted()
  const items = acceptRemoteRecall(ledger, ctx, recalled.records, query, limit)
  const result: ProviderRecall = { source: ledger.remoteName, items }
  if (recalled.context !== undefined) result.grounding = recalled.context
  return result
}

function acceptRemoteRecall(
  ledger: Ledger,
  ctx: LegendContext,
  records: readonly RemoteRecord[],
  query: string | undefined,
  limit: number,
): MemoryItem[] {
  const accepted: {
    row: RemoteItemRow
    sources: SourceVersion[]
    proof: SourceVersion[]
    unresolved: readonly string[]
    text: string
  }[] = []
  const seen = new Set<string>()
  for (const record of records) {
    if (record.kind !== 'fact' && record.kind !== 'observation') continue
    if (seen.has(record.id)) continue
    if (
      !remoteRecordEligible(ledger, ctx.space, record) &&
      !(
        record.kind === 'fact' &&
        ledger.archive?.allows(ctx.space, record) &&
        !isItemInvalid(ledger.db, ctx.space, record.id, record.revision, record.sources)
      )
    )
      continue
    const sources = recordSources(record)
    seen.add(record.id)
    accepted.push({
      row: {
        space: ctx.space,
        id: record.id,
        revision: record.revision,
        kind: record.kind,
        time: record.time,
        sources: JSON.stringify(sources),
      },
      sources,
      proof: recordProofs(record),
      unresolved: record.unresolvedFactIds ?? [],
      text: record.text,
    })
  }
  if (query === undefined) {
    accepted.sort((left, right) => {
      const leftMs = Date.parse(left.row.time)
      const rightMs = Date.parse(right.row.time)
      const leftTime = Number.isFinite(leftMs) ? leftMs : 0
      const rightTime = Number.isFinite(rightMs) ? rightMs : 0
      if (leftTime !== rightTime) return rightTime - leftTime
      return left.row.id < right.row.id ? -1 : left.row.id > right.row.id ? 1 : 0
    })
  }
  const limited = accepted.slice(0, limit)
  rememberResults(ledger, ctx.space, limited)

  return limited.map(({ row, sources, unresolved, text }) => {
    const single = sources.length === 1 && unresolved.length === 0 ? sources[0] : undefined
    const item: MemoryItem = {
      id: row.id,
      revision: row.revision,
      kind: row.kind,
      text,
      time: row.time,
      actions:
        row.kind === 'observation'
          ? single === undefined
            ? ['forget']
            : ['forget', 'memory_delete']
          : single === undefined
            ? ['memory_edit', 'forget']
            : ['memory_edit', 'forget', 'memory_delete'],
    }
    if (unresolved.length > 0 || !ledger.canMutate(ctx, sources)) item.actions = []
    if (single !== undefined) {
      item.sourceId = single.id
      item.sourceRevision = single.revision
    }
    if (ctx.nodeId !== undefined && sources.length > 0) {
      if (ledger.domain !== undefined) {
        const own = originMarker(ledger.domain, ctx.nodeId)
        if (sources.some((source) => source.origin !== own)) item.differentEnvironment = true
      } else {
        for (const source of sources) {
          const sourceRow = findSource(ledger.db, ctx.space, source.id)
          const nodeId = sourceRow?.node_id ?? null
          if (nodeId !== null && nodeId !== ctx.nodeId) {
            item.differentEnvironment = true
            break
          }
        }
      }
    }
    return item
  })
}

/**
 * One locally eligible remote record. The same synchronous predicate is passed
 * to the provider before it limits/pages results, so tombstoned or unowned
 * candidates do not consume the caller's limit, and it is rechecked after the
 * provider returns before metadata or results are accepted.
 */
export function remoteRecordEligible(
  ledger: Ledger,
  space: string,
  record: RemoteReference & Pick<RemoteRecord, 'proof' | 'unresolvedFactIds'>,
): boolean {
  if (record.kind !== 'fact' && record.kind !== 'observation') return false
  if (record.sources.length === 0) return false
  if (isItemInvalid(ledger.db, space, record.id, record.revision, record.sources)) return false
  if (
    record.kind === 'observation' &&
    (record.proof?.some((proof) => isItemInvalid(ledger.db, space, proof.id, proof.revision, [])) ||
      record.unresolvedFactIds?.some((id) =>
        isUnresolvedObservationFactInvalid(ledger.db, space, id, record.revision),
      ))
  ) {
    return false
  }
  const domain = ledger.domain
  if (domain !== undefined) {
    // Shared domain: admission rests on authenticated provenance verified against
    // the current remote source; local rows are only optional cache/suppression.
    return record.sources.every((source) => verifySourceVersion(domain, space, source))
  }
  return remoteSourcesAllowed(ledger, space, record.sources)
}

/**
 * Require exact source ownership and revision from the local ledger. A provider
 * tag and metadata revision are only a wire assertion; every source a recalled
 * fact or observation cites must match an accepted local record or external
 * source row in this space.
 */
function remoteSourcesAllowed(
  ledger: Ledger,
  space: string,
  sources: readonly SourceVersion[],
): boolean {
  for (const source of sources) {
    const row = findSource(ledger.db, space, source.id)
    if (row === undefined) return false
    if (row.revision !== source.revision) return false
    if (row.status === 'pending' || row.status === 'failed') return false
  }
  return true
}

function rememberResults(
  ledger: Ledger,
  space: string,
  items: readonly {
    row: RemoteItemRow
    sources: SourceVersion[]
    proof: SourceVersion[]
    unresolved: readonly string[]
    text: string
  }[],
): void {
  if (items.length === 0) return
  ledger.write((db) => {
    let changed = rememberRemoteItems(db, space, items)
    for (const { row, sources, proof, unresolved } of items) {
      for (const source of sources) saveSourceProvenance(db, space, source)
      if (
        row.kind === 'observation' &&
        saveObservationProof(db, space, row.id, row.revision, proof, unresolved)
      ) {
        changed = true
      }
    }
    if (changed) bumpGeneration(db)
  })
}
