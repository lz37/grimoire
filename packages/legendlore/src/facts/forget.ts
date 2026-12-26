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
  decodeSources,
  findRecordByRemoteDoc,
  findRemoteItem,
  findSource,
  isItemInvalid,
} from '#legendlore/ledger/sqlite'
import { errorKindOf } from '#legendlore/ledger/transitions'

import type { MemoryResult } from '#legendlore/common/memory'
import type { Action } from '#legendlore/common/provider'
import type { RemoteReference } from '#legendlore/common/remote'
import type { LegendContext } from '#legendlore/common/types'
import type { Ledger } from '#legendlore/ledger/ledger'

export async function forget(
  ledger: Ledger,
  ctx: LegendContext,
  request: Action<'forget'>,
): Promise<MemoryResult> {
  const item = findRemoteItem(ledger.db, ctx.space, request.id)
  if (item === undefined) {
    throw new MemoryError('gone', 'memory record was not found', { reason: 'not_found' })
  }
  if (item.revision !== request.revision) {
    throw new MemoryError('precondition_failed', 'memory revision is stale', {
      reason: 'stale_version',
    })
  }
  const sources = decodeSources(item.sources)
  if (isItemInvalid(ledger.db, ctx.space, item.id, request.revision, sources)) {
    throw new MemoryError('gone', 'memory record is no longer valid', { reason: 'not_found' })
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
      throw new MemoryError('gone', 'memory record is no longer valid', { reason: 'not_found' })
    }
    if (
      !claimFact(
        db,
        {
          space: ctx.space,
          itemId: current.id,
          revision: current.revision,
          token: claimToken,
          kind: 'forget',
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
    const primary = currentSources[0]
    const ownerRecord =
      primary === undefined ? undefined : findRecordByRemoteDoc(db, ctx.space, primary.id, false)
    const ownerSource = primary === undefined ? undefined : findSource(db, ctx.space, primary.id)
    return {
      kind: current.kind,
      sources: currentSources,
      operationId: ownerRecord?.remote_operation_id ?? ownerSource?.operation_id ?? undefined,
    }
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
        kind: 'forget',
        binding: ctx.binding,
      })
    ) {
      throw staleClaim()
    }
  }
  const queueForget = (state: 'pending' | 'unknown'): void => {
    queueRemoteOp(ledger, ctx, {
      kind: 'forget_record',
      targetId: item.id,
      targetRevision: item.revision,
      metadata: { ref: reference, operationId: claimed.operationId },
      state,
    })
  }
  let keepClaim = false
  try {
    await ledger.remote().forget(ledger.remoteScope(ctx, fence), reference)
  } catch (error) {
    const kind = errorKindOf(error)
    if (error instanceof MemoryError) {
      queueForget('pending')
      throw error
    }
    if (
      kind === undefined &&
      (ctx.signal.aborted || (error instanceof Error && error.name === 'AbortError'))
    ) {
      queueForget('pending')
      throw new MemoryError('cancelled', 'memory forget was cancelled before dispatch')
    }
    if (kind === 'unavailable') {
      queueForget('pending')
      return {
        source: ledger.remoteName,
        id: item.id,
        status: 'pending_sync',
        note: '已从正常召回中移除；外部遗忘待同步',
      }
    }
    if (kind === 'unknown') {
      queueForget('unknown')
      keepClaim = true
      return {
        source: ledger.remoteName,
        id: item.id,
        status: 'pending_verify',
        note: '已从正常召回中移除；外部遗忘结果未知',
      }
    }
    if (kind === 'not_found') {
      queueForget('unknown')
      keepClaim = true
      return {
        source: ledger.remoteName,
        id: item.id,
        status: 'pending_verify',
        note: '已从本地召回移除；外部无法证明该事实归属，遗忘未确认',
      }
    }
    return {
      source: ledger.remoteName,
      id: item.id,
      status: 'partial',
      note: `已在本地退出召回；外部遗忘失败（${kind ?? 'unknown'}）`,
    }
  } finally {
    if (!keepClaim) {
      releaseFactClaim(ledger.db, ctx.space, item.id, item.revision, claimToken)
    }
  }
  await ctx.verify()
  ctx.check()
  return { source: ledger.remoteName, id: item.id, status: 'forgotten' }
}
