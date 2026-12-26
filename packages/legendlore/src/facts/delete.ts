import { randomUUID } from 'node:crypto'

import { MemoryError } from '#legendlore/common/errors'
import { claimFact, factClaimHeld, releaseFactClaim } from '#legendlore/ledger/fact-claims'
import {
  assertWrite,
  queueRemoteOp,
  staleClaim,
  suppressRemoteItem,
} from '#legendlore/ledger/mutation'
import {
  bumpGeneration,
  decodeSources,
  findRemoteItem,
  findRemoteOp,
  findSource,
  isItemInvalid,
  isSourceInvalid,
} from '#legendlore/ledger/sqlite'
import { errorKindOf } from '#legendlore/ledger/transitions'

import type { MemoryResult } from '#legendlore/common/memory'
import type { Action } from '#legendlore/common/provider'
import type { RemoteReference, SourceVersion } from '#legendlore/common/remote'
import type { LegendContext, LegendRemoteStatus } from '#legendlore/common/types'
import type { Ledger } from '#legendlore/ledger/ledger'
import type { SourceRow } from '#legendlore/ledger/sqlite'

export async function removeMemory(
  ledger: Ledger,
  ctx: LegendContext,
  request: Action<'memory_delete'>,
): Promise<MemoryResult> {
  if (request.scope === 'source') {
    const source = findSource(ledger.db, ctx.space, request.id)
    if (source !== undefined) return deleteSourceRow(ledger, ctx, source, request.revision)
    const item = findRemoteItem(ledger.db, ctx.space, request.id)
    if (item !== undefined) {
      throw new MemoryError(
        'scope_invalid',
        'scope source requires sourceId/sourceRevision, not a fact or observation id',
        { reason: 'source_reference_required' },
      )
    }
    const pendingDelete = findRemoteOp(ledger.db, ctx.space, 'delete_source', request.id)
    if (pendingDelete !== undefined) {
      if (pendingDelete.target_revision !== request.revision) {
        throw new MemoryError('precondition_failed', 'memory revision is stale', {
          reason: 'stale_version',
        })
      }
      const cleanup = await ledger.replay.deleteSource(ctx, {
        id: request.id,
        revision: request.revision,
      })
      return {
        source: ledger.remoteName,
        id: request.id,
        revision: request.revision,
        status: cleanup.status,
        note: cleanup.note,
      }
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
    suppressRemoteItem(db, ctx.space, current, currentSources)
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
): Promise<MemoryResult> {
  if (row.revision !== revision) {
    throw new MemoryError('precondition_failed', 'memory revision is stale', {
      reason: 'stale_version',
    })
  }
  const needsCleanup = ledger.write((db) => {
    const current = findSource(db, ctx.space, row.id)
    if (current === undefined) {
      throw new MemoryError('gone', 'memory source was not found', { reason: 'not_found' })
    }
    if (current.revision !== revision) {
      throw new MemoryError('precondition_failed', 'memory revision is stale', {
        reason: 'stale_version',
      })
    }
    if (current.status !== 'pending') {
      queueRemoteOp(
        ledger,
        ctx,
        {
          kind: 'delete_source',
          targetId: current.id,
          targetRevision: current.revision,
          metadata: { operationId: current.operation_id },
          state: sourceDeleteState(current.status),
        },
        db,
      )
    }
    db.prepare(
      'INSERT OR IGNORE INTO invalid_sources (space, source_id, source_revision) VALUES (?, ?, ?)',
    ).run(ctx.space, row.id, current.revision)
    db.prepare('DELETE FROM sources WHERE space = ? AND id = ?').run(ctx.space, row.id)
    bumpGeneration(db)
    return current.status !== 'pending'
  })
  const source: SourceVersion = { id: row.id, revision }
  if (!needsCleanup) return { source: ledger.remoteName, ...source, status: 'deleted' }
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
