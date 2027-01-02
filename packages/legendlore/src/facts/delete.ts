import { randomUUID } from 'node:crypto'

import { MemoryError } from '#legendlore/common/errors'
import { cancelDelivery } from '#legendlore/facts/delivery'
import {
  assertCompleteObservationProof,
  claimFact,
  factClaimHeld,
  releaseFactClaim,
} from '#legendlore/ledger/fact-claims'
import {
  assertWrite,
  queueRemoteOp,
  staleClaim,
  suppressRemoteItem,
} from '#legendlore/ledger/mutation'
import {
  bumpGeneration,
  decodeRemoteOpMetadata,
  decodeSources,
  findRemoteItem,
  findRemoteOp,
  findSource,
  isItemInvalid,
  isSourceInvalid,
} from '#legendlore/ledger/sqlite'
import { errorKindOf } from '#legendlore/ledger/transitions'

import type { MemoryDelivery } from '#legendlore/common/delivery'
import type { MemoryResult } from '#legendlore/common/memory'
import type { Action } from '#legendlore/common/provider'
import type { RemoteReference, SourceVersion } from '#legendlore/common/remote'
import type { LegendContext, LegendRemoteStatus } from '#legendlore/common/types'
import type { Ledger } from '#legendlore/ledger/ledger'
import type { RemoteOpRow, SourceRow } from '#legendlore/ledger/sqlite'

export async function removeMemory(
  ledger: Ledger,
  ctx: LegendContext,
  request: Action<'memory_delete'>,
  delivery?: MemoryDelivery,
): Promise<MemoryResult> {
  if (request.scope === 'source') {
    const source = findSource(ledger.db, ctx.space, request.id)
    if (source !== undefined) {
      ledger.assertMutationOwner(ctx, [source])
      return deleteSourceRow(ledger, ctx, source, request.revision, delivery)
    }
    const item = findRemoteItem(ledger.db, ctx.space, request.id)
    if (item !== undefined) {
      throw new MemoryError(
        'scope_invalid',
        'scope source requires sourceId/sourceRevision, not a fact or observation id',
        { reason: 'source_reference_required' },
      )
    }
    let pendingDelete = findRemoteOp(ledger.db, ctx.space, 'delete_source', request.id)
    if (!pendingDelete && ledger.domain && ledger.sourceProvenance(ctx.space, request)) {
      ledger.assertMutationOwner(ctx, [request])
      pendingDelete = ledger.write((db) => {
        const active = findRemoteOp(db, ctx.space, 'delete_source', request.id)
        if (active) return active
        if (isSourceInvalid(db, ctx.space, request.id)) return undefined
        queueRemoteOp(
          ledger,
          ctx,
          {
            kind: 'delete_source',
            targetId: request.id,
            targetRevision: request.revision,
            metadata: {},
            state: 'pending',
          },
          db,
        )
        db.prepare(
          'INSERT INTO invalid_sources (space,source_id,source_revision) VALUES (?,?,?)',
        ).run(ctx.space, request.id, request.revision)
        bumpGeneration(db)
        return findRemoteOp(db, ctx.space, 'delete_source', request.id)
      })
    }
    if (pendingDelete !== undefined) {
      if (pendingDelete.target_revision !== request.revision) {
        throw new MemoryError('precondition_failed', 'memory revision is stale', {
          reason: 'stale_version',
        })
      }
      return advanceSourceDelete(ledger, ctx, pendingDelete, delivery)
    }
    if (isSourceInvalid(ledger.db, ctx.space, request.id)) {
      throw new MemoryError('gone', 'memory source is no longer valid', { reason: 'not_found' })
    }
    throw new MemoryError('gone', 'memory source was not found', { reason: 'not_found' })
  }

  const source = findSource(ledger.db, ctx.space, request.id)
  if (source !== undefined) {
    throw new MemoryError(
      'scope_invalid',
      'scope record expects a fact or record id; use scope source for retained source credentials',
      { reason: 'source_reference_required' },
    )
  }
  const item = findRemoteItem(ledger.db, ctx.space, request.id)
  if (item === undefined) {
    throw new MemoryError('gone', 'memory object was not found', { reason: 'not_found' })
  }
  if (item.revision !== request.revision) {
    throw new MemoryError('precondition_failed', 'memory revision is stale', {
      reason: 'stale_version',
    })
  }
  const sources = decodeSources(item.sources)
  if (isItemInvalid(ledger.db, ctx.space, item.id, request.revision, sources)) {
    throw new MemoryError('gone', 'memory object is no longer valid', { reason: 'not_found' })
  }
  ledger.assertMutationOwner(ctx, sources)
  const claimToken = randomUUID()
  const claimed = ledger.write((db) => {
    const current = findRemoteItem(db, ctx.space, item.id)
    if (current === undefined || current.revision !== item.revision) {
      throw new MemoryError('precondition_failed', 'memory revision is stale', {
        reason: 'stale_version',
      })
    }
    const currentSources = decodeSources(current.sources)
    if (isItemInvalid(db, ctx.space, current.id, current.revision, currentSources)) {
      throw new MemoryError('gone', 'memory object is no longer valid', { reason: 'not_found' })
    }
    assertCompleteObservationProof(db, current)
    if (
      !claimFact(
        db,
        {
          space: ctx.space,
          itemId: current.id,
          revision: current.revision,
          token: claimToken,
          kind: 'delete',
          binding: ctx.binding,
        },
        Date.now(),
      )
    ) {
      throw new MemoryError(
        'precondition_failed',
        'memory fact is being changed by another operation',
        {
          reason: 'in_progress',
        },
      )
    }
    suppressRemoteItem(db, ctx.space, current)
    return { kind: current.kind, sources: currentSources }
  })
  const reference: RemoteReference = {
    id: item.id,
    revision: item.revision,
    kind: claimed.kind,
    sources: claimed.sources,
  }
  const fence = (): void => {
    assertWrite(ctx)
    if (
      !factClaimHeld(ledger.db, {
        space: ctx.space,
        itemId: item.id,
        revision: item.revision,
        token: claimToken,
        kind: 'delete',
        binding: ctx.binding,
      })
    ) {
      throw staleClaim()
    }
  }
  let keepClaim = false
  try {
    await ledger.remote().deleteRecord(ledger.remoteScope(ctx, fence), reference)
  } catch (error) {
    if (error instanceof MemoryError) throw error
    const kind = errorKindOf(error)
    if (kind === 'unknown') keepClaim = true
    return {
      source: ledger.remoteName,
      id: item.id,
      status: 'partial',
      note: `该条已从本地召回中移除；外部单条删除未确认（${kind ?? 'unknown'}）。可改用 memory_delete scope:'source' 并提供该项的 sourceId/sourceRevision 删除输入来源及其关联事实`,
    }
  } finally {
    if (!keepClaim) {
      releaseFactClaim(ledger.db, ctx.space, item.id, item.revision, claimToken)
    }
  }
  await ctx.verify()
  ctx.check()
  return { source: ledger.remoteName, id: item.id, status: 'deleted' }
}

async function deleteSourceRow(
  ledger: Ledger,
  ctx: LegendContext,
  row: SourceRow,
  revision: string,
  delivery?: MemoryDelivery,
): Promise<MemoryResult> {
  if (row.revision !== revision) {
    throw new MemoryError('precondition_failed', 'memory revision is stale', {
      reason: 'stale_version',
    })
  }
  const intent = ledger.write((db) => {
    const current = findSource(db, ctx.space, row.id)
    if (current === undefined) {
      const existing = findRemoteOp(db, ctx.space, 'delete_source', row.id)
      if (existing?.target_revision === revision) return existing
      throw new MemoryError('gone', 'memory source was not found', { reason: 'not_found' })
    }
    if (current.revision !== revision) {
      throw new MemoryError('precondition_failed', 'memory revision is stale', {
        reason: 'stale_version',
      })
    }
    if (current.delivery_pending && current.binding !== ctx.binding) {
      throw new MemoryError('target_denied', 'Delivery belongs to another binding')
    }
    const unsent = current.status === 'pending'
    queueRemoteOp(
      ledger,
      ctx,
      {
        kind: 'delete_source',
        targetId: current.id,
        targetRevision: current.revision,
        metadata: current.delivery_pending
          ? { operationId: current.operation_id, delivery: unsent ? 'cancel' : 'purge' }
          : unsent
            ? {}
            : { operationId: current.operation_id },
        state: unsent
          ? current.delivery_pending
            ? 'pending'
            : 'deleted'
          : sourceDeleteState(current.status),
      },
      db,
    )
    db.prepare(
      'INSERT OR IGNORE INTO invalid_sources (space, source_id, source_revision) VALUES (?, ?, ?)',
    ).run(ctx.space, row.id, current.revision)
    db.prepare('DELETE FROM sources WHERE space = ? AND id = ?').run(ctx.space, row.id)
    bumpGeneration(db)
    return findRemoteOp(db, ctx.space, 'delete_source', row.id)
  })
  if (intent === undefined) throw new Error('Source deletion intent was not recorded')
  return advanceSourceDelete(ledger, ctx, intent, delivery)
}

async function advanceSourceDelete(
  ledger: Ledger,
  ctx: LegendContext,
  intent: RemoteOpRow,
  delivery?: MemoryDelivery,
): Promise<MemoryResult> {
  const source: SourceVersion = { id: intent.target_id, revision: intent.target_revision }
  if (
    decodeRemoteOpMetadata(intent.metadata).delivery &&
    !(await cancelDelivery(ledger, delivery, ctx, intent))
  ) {
    return {
      source: ledger.remoteName,
      ...source,
      status: 'pending_delete',
      note: 'Further delivery is blocked; removal of the queued payload is not yet confirmed.',
    }
  }
  const cleanup = await ledger.replay.deleteSource(ctx, source)
  return { source: ledger.remoteName, ...source, ...cleanup }
}

function sourceDeleteState(status: LegendRemoteStatus): 'verify' | 'pending' {
  return status === 'sending' ||
    status === 'unknown' ||
    status === 'accepted' ||
    status === 'processing'
    ? 'verify'
    : 'pending'
}
