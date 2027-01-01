import { randomUUID } from 'node:crypto'

import { MemoryError } from '#legendlore/common/errors'
import {
  claimFact,
  markFactEditDispatched,
  releaseFactClaim,
  settleFactEditDispatch,
} from '#legendlore/ledger/fact-claims'
import { assertWrite, staleClaim } from '#legendlore/ledger/mutation'
import { decodeSources, findRemoteItem, isItemInvalid } from '#legendlore/ledger/sqlite'
import { errorKindOf, translateError } from '#legendlore/ledger/transitions'

import type { MemoryResult } from '#legendlore/common/memory'
import type { Action } from '#legendlore/common/provider'
import type { RemoteReference } from '#legendlore/common/remote'
import type { LegendContext } from '#legendlore/common/types'
import type { FactClaim } from '#legendlore/ledger/fact-claims'
import type { Ledger } from '#legendlore/ledger/ledger'

export async function edit(
  ledger: Ledger,
  ctx: LegendContext,
  request: Action<'memory_edit'>,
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
  if (item.kind === 'observation') {
    throw new MemoryError(
      'precondition_failed',
      'observations cannot be edited directly; edit or invalidate the underlying facts',
      { reason: 'observation_immutable' },
    )
  }
  if (sources.length !== 1) {
    throw new MemoryError(
      'precondition_failed',
      'edit one editable fact from a single source; address the fact directly',
      { reason: 'multi_source' },
    )
  }
  ledger.assertMutationOwner(ctx, sources)
  const claim: FactClaim = {
    space: ctx.space,
    itemId: item.id,
    revision: item.revision,
    token: randomUUID(),
    kind: 'edit',
    binding: ctx.binding,
  }
  ledger.write((db) => {
    const current = findRemoteItem(db, ctx.space, item.id)
    if (current === undefined || current.revision !== item.revision) {
      throw new MemoryError('precondition_failed', 'memory revision is stale', {
        reason: 'stale_version',
      })
    }
    if (
      isItemInvalid(db, ctx.space, current.id, current.revision, decodeSources(current.sources))
    ) {
      throw new MemoryError('gone', 'memory record is no longer valid', { reason: 'not_found' })
    }
    if (!claimFact(db, claim, Date.now())) {
      throw new MemoryError(
        'precondition_failed',
        'memory fact is being changed by another operation',
        {
          reason: 'in_progress',
        },
      )
    }
  })
  const reference: RemoteReference = {
    id: item.id,
    revision: item.revision,
    kind: item.kind,
    sources,
  }
  let dispatched = false
  const fence = (): void => {
    assertWrite(ctx)
    ledger.write((db) => {
      if (isItemInvalid(db, ctx.space, item.id, item.revision, sources)) {
        throw new MemoryError('gone', 'memory record is no longer valid', { reason: 'not_found' })
      }
      const current = findRemoteItem(db, ctx.space, item.id)
      if (
        current === undefined ||
        current.revision !== item.revision ||
        !markFactEditDispatched(db, claim, sources[0], Date.now())
      ) {
        throw staleClaim()
      }
    })
    dispatched = true
  }
  try {
    await ledger.remote().edit(ledger.remoteScope(ctx, fence), reference, request.text)
  } catch (error) {
    const kind = errorKindOf(error)
    const unconfirmed = dispatched && (kind === 'unknown' || kind === undefined)
    if (dispatched) {
      ledger.write((db) => settleFactEditDispatch(db, claim, unconfirmed))
    } else {
      releaseFactClaim(ledger.db, claim.space, claim.itemId, claim.revision, claim.token)
    }
    if (error instanceof MemoryError) throw error
    if (unconfirmed) {
      return {
        source: ledger.remoteName,
        id: item.id,
        status: 'pending_verify',
        note: '外部编辑结果未知；旧事实已排除出本机召回',
      }
    }
    if (
      kind === undefined &&
      (ctx.signal.aborted || (error instanceof Error && error.name === 'AbortError'))
    ) {
      throw new MemoryError('cancelled', 'memory edit was cancelled before dispatch')
    }
    throw translateError(error)
  }
  ledger.write((db) => settleFactEditDispatch(db, claim, true))
  await ctx.verify()
  ctx.check()
  return { source: ledger.remoteName, id: item.id, status: 'edited' }
}
