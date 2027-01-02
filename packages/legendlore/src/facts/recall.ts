import {
  originMarker,
  saveSourceProvenance,
  verifySourceVersion,
} from '#legendlore/common/source-domain'
import { matchesSpace, memoryTags } from '#legendlore/common/spaces'
import {
  conflictingFact,
  isUnresolvedObservationFactInvalid,
  saveObservationProof,
} from '#legendlore/ledger/fact-claims'
import {
  bumpGeneration,
  findSource,
  isItemInvalid,
  isSourceInvalid,
  rememberRemoteItems,
} from '#legendlore/ledger/sqlite'

import type { MemoryItem } from '#legendlore/common/memory'
import type { RemoteRecord } from '#legendlore/common/remote'
import type { LegendContext } from '#legendlore/common/types'
import type { Ledger } from '#legendlore/ledger/ledger'
import type { RemoteItemRow } from '#legendlore/ledger/sqlite'

type Evidence = Omit<RemoteRecord, 'text' | 'time'>

export function acceptRemoteRecall(
  ledger: Ledger,
  ctx: LegendContext,
  records: readonly RemoteRecord[],
  query: string | undefined,
  limit: number,
  snapshot: string,
  manage: boolean,
  disproved?: ReadonlySet<string>,
): MemoryItem[] {
  const accepted: RemoteRecord[] = []
  const seen = new Set<string>()
  const changed = snapshot !== ledger.snapshotKey
  for (const record of records) {
    if (seen.has(record.id)) continue
    if (
      disproved &&
      (disproved.has(record.id) ||
        record.unresolvedFactIds?.some((id) => disproved.has(id)) ||
        record.proof?.some(({ id }) => disproved.has(id)))
    )
      continue
    if (!remoteRecordEligible(ledger, ctx.space, record, ctx.match, changed)) continue
    seen.add(record.id)
    accepted.push(record)
  }
  if (query === undefined) {
    accepted.sort((left, right) => {
      const leftTime = left.time ? Date.parse(left.time) || 0 : 0
      const rightTime = right.time ? Date.parse(right.time) || 0 : 0
      if (leftTime !== rightTime) return rightTime - leftTime
      return left.id < right.id ? -1 : left.id > right.id ? 1 : 0
    })
  }
  if (accepted.length > limit) accepted.length = limit
  const references = rememberResults(ledger, ctx, accepted, manage)
  const own =
    ledger.domain && ctx.nodeId !== undefined ? originMarker(ledger.domain, ctx.nodeId) : undefined
  return accepted.map((record) => {
    const { id, revision, time, kind, text, sources } = record
    const item: MemoryItem = { id, kind, text, actions: [] }
    if (revision !== undefined) item.revision = revision
    if (time !== undefined) item.time = time
    const single =
      sources.length === 1 && !record.unresolvedFactIds?.length ? sources[0] : undefined
    if (references.has(record)) {
      if (ledger.canMutate(ctx, sources)) {
        if (kind === 'fact') item.actions.push('memory_edit')
        item.actions.push('forget')
        if (single) item.actions.push('memory_delete')
      }
    } else {
      ledger.displays.set(item, { record, snapshot })
    }
    if (single && single.externalDocument === undefined) {
      item.sourceId = single.id
      item.sourceRevision = single.revision
    }
    if (
      ctx.nodeId !== undefined &&
      sources.some((source) => {
        if (own !== undefined) return source.origin !== undefined && source.origin !== own
        const other = findSource(
          ledger.db,
          source.space ?? record.space ?? ctx.space,
          source.id,
        )?.node_id
        return other != null && other !== ctx.nodeId
      })
    )
      item.differentEnvironment = true
    return item
  })
}

/** Shared by pre-limit filtering, cache delivery and the host's last check before injection. */
export function remoteRecordEligible(
  ledger: Ledger,
  selected: string,
  record: Evidence,
  match?: 'any' | 'all',
  changed = false,
): boolean {
  const space = record.space ?? selected
  if (space !== selected && !matchesSpace(selected, memoryTags(space), match)) return false
  if (record.kind !== 'fact' && record.kind !== 'observation') return false
  if (!record.sources.length && !record.displayOnly) return false
  if (
    record.externalDocument !== undefined &&
    isSourceInvalid(ledger.db, space, record.externalDocument)
  )
    return false
  if (isItemInvalid(ledger.db, space, record.id, record.revision, record.sources)) return false
  if (
    (changed || record.kind === 'observation') &&
    record.revision === undefined &&
    ledger.db
      .prepare('SELECT 1 FROM invalid_versions WHERE space = ? AND item_id = ?')
      .get(space, record.id)
  )
    return false
  if (record.revision !== undefined && conflictingFact(ledger.db, record.id, record.revision))
    return false
  if (
    record.kind === 'observation' &&
    (record.proof?.some(
      (proof) =>
        isItemInvalid(ledger.db, proof.space ?? space, proof.id, proof.revision, []) ||
        conflictingFact(ledger.db, proof.id, proof.revision),
    ) ||
      record.unresolvedFactIds?.some((id) =>
        isUnresolvedObservationFactInvalid(
          ledger.db,
          space,
          id,
          record.revision,
          match,
          !record.displayOnly,
          record.id,
        ),
      ))
  )
    return false
  const domain = ledger.domain
  return record.sources.every((source) => {
    if (source.externalDocument !== undefined) return true
    if (domain) return verifySourceVersion(domain, source.space ?? space, source)
    const row = findSource(ledger.db, source.space ?? space, source.id)
    if (row === undefined) return record.displayOnly === true
    return row.revision === source.revision && row.status !== 'pending' && row.status !== 'failed'
  })
}

/** Only exact-scope, versioned management evidence belongs in the durable ledger. */
function rememberResults(
  ledger: Ledger,
  ctx: LegendContext,
  records: RemoteRecord[],
  manage: boolean,
): Map<RemoteRecord, RemoteItemRow> {
  const rows = new Map<RemoteRecord, RemoteItemRow>()
  for (const record of records) {
    const { id, revision, time, kind, sources, space = ctx.space } = record
    if (
      !manage ||
      space !== ctx.space ||
      record.displayOnly ||
      record.managementIncomplete ||
      record.unresolvedFactIds?.length ||
      !revision ||
      !time
    )
      continue
    rows.set(record, { space, id, revision, time, kind, sources: JSON.stringify(sources) })
  }
  if (rows.size)
    ledger.write((db) => {
      let changed = rememberRemoteItems(db, rows.values())
      for (const [record, row] of rows) {
        for (const source of record.sources)
          saveSourceProvenance(db, source.space ?? row.space, source)
        if (
          row.kind === 'observation' &&
          saveObservationProof(db, row.space, row.id, row.revision, record.proof ?? [], [])
        )
          changed = true
      }
      if (changed) bumpGeneration(db, 'observed')
    })
  return rows
}
