import { MemoryError } from '#legendlore/common/errors'
import {
  dropObservationProofs,
  invalidateObservationsForFact,
} from '#legendlore/ledger/fact-claims'
import { bumpGeneration, excludeSourceFallback, saveRemoteOp } from '#legendlore/ledger/sqlite'

import type { DatabaseSync } from 'node:sqlite'

import type { SourceVersion } from '#legendlore/common/remote'
import type { LegendContext } from '#legendlore/common/types'
import type { Ledger } from '#legendlore/ledger/ledger'
import type { RemoteItemRow, RemoteOpMetadata, RemoteOpRow } from '#legendlore/ledger/sqlite'

export function staleClaim(): MemoryError {
  return new MemoryError('precondition_failed', 'memory mutation was superseded before dispatch', {
    reason: 'stale_claim',
  })
}

export function assertWrite(ctx: LegendContext): void {
  if (!ctx.canWrite) {
    throw new MemoryError('target_denied', 'memory access is read-only', {
      reason: 'read_only',
    })
  }
}

export function requireText(text: string, label: string): void {
  if (typeof text !== 'string' || text.trim().length === 0) {
    throw new MemoryError('scope_invalid', `${label} must not be empty`)
  }
}

export function suppressRemoteItem(
  db: DatabaseSync,
  space: string,
  item: RemoteItemRow,
  sources: readonly SourceVersion[],
): void {
  db.prepare('DELETE FROM remote_items WHERE space = ? AND id = ? AND revision = ?').run(
    space,
    item.id,
    item.revision,
  )
  db.prepare('INSERT OR IGNORE INTO invalid_items (space, item_id) VALUES (?, ?)').run(
    space,
    item.id,
  )
  db.prepare(
    'INSERT OR IGNORE INTO invalid_versions (space, item_id, revision) VALUES (?, ?, ?)',
  ).run(space, item.id, item.revision)
  if (item.kind === 'fact') {
    invalidateObservationsForFact(db, space, item.id)
    excludeSourceFallback(db, space, sources)
  } else {
    dropObservationProofs(db, space, item.id)
  }
  bumpGeneration(db)
}

export function queueRemoteOp(
  ledger: Ledger,
  ctx: LegendContext,
  op: {
    kind: RemoteOpRow['kind']
    targetId: string
    targetRevision: string
    metadata: RemoteOpMetadata
    state: RemoteOpRow['state']
  },
  db?: DatabaseSync,
): void {
  const intent = { ...op, space: ctx.space, binding: ctx.binding, createdMs: Date.now() }
  if (db === undefined) ledger.write((inner) => saveRemoteOp(inner, intent))
  else saveRemoteOp(db, intent)
}
