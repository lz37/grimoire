import { MemoryError } from '#legendlore/common/errors'
import { cleanupStatus } from '#legendlore/ledger/recovery'
import {
  bumpGeneration,
  findRecord,
  findRemoteOp,
  findSource,
  setSourceStatus,
} from '#legendlore/ledger/sqlite'
import { MAX_SYNC_ATTEMPTS, errorKindOf, translateError } from '#legendlore/ledger/transitions'

import type { MemoryResult } from '#legendlore/common/memory'
import type { LegendContext, LegendRemoteStatus } from '#legendlore/common/types'
import type { Ledger } from '#legendlore/ledger/ledger'
import type { SourceRow } from '#legendlore/ledger/sqlite'

async function verifyReader(ctx: LegendContext): Promise<void> {
  await ctx.verify()
  ctx.check()
  if (ctx.signal.aborted) throw new MemoryError('cancelled', 'memory status check was cancelled')
}

function checkRevision(expected: string | undefined, actual: string): void {
  if (expected !== undefined && expected !== actual) {
    throw new MemoryError('precondition_failed', 'memory revision is stale', {
      reason: 'stale_version',
    })
  }
}

/** A receipt is a scoped source credential, never a search hit or a write grant. */
export async function readReceipt(
  ledger: Ledger,
  ctx: LegendContext,
  id: string,
  revision?: string,
): Promise<MemoryResult> {
  if (ledger.closed) throw new Error('legend store is closed')
  if (typeof ctx.space !== 'string' || ctx.space.length === 0) {
    throw new MemoryError('scope_invalid', 'memory space is empty')
  }
  if (typeof id !== 'string' || id.length === 0) {
    throw new MemoryError('scope_invalid', 'memory object id must not be empty')
  }
  await verifyReader(ctx)

  if (ledger.mode === 'local') {
    const record = findRecord(ledger.db, ctx.space, id)
    if (record === undefined) {
      throw new MemoryError('gone', 'memory record was not found', { reason: 'not_found' })
    }
    checkRevision(revision, record.revision)
    const status =
      record.state === 'active' ? 'saved' : record.state === 'forgotten' ? 'forgotten' : 'deleted'
    return { source: 'local', id, revision: record.revision, status }
  }

  const cleanup = findRemoteOp(ledger.db, ctx.space, 'delete_source', id)
  if (cleanup) {
    checkRevision(revision, cleanup.target_revision)
    return {
      source: ledger.remoteName,
      id: cleanup.target_id,
      revision: cleanup.target_revision,
      status: cleanupStatus(
        cleanup.state,
        cleanup.claim_token === null && cleanup.attempts >= MAX_SYNC_ATTEMPTS,
      ),
    }
  }

  const source = findSource(ledger.db, ctx.space, id)
  if (source === undefined) {
    const operation = findRemoteOp(ledger.db, ctx.space, 'forget_record', id)
    if (operation) {
      checkRevision(revision, operation.target_revision)
      const status =
        operation.state === 'pending'
          ? 'pending_sync'
          : operation.state === 'failed'
            ? 'partial'
            : 'pending_verify'
      return { source: ledger.remoteName, id, revision: operation.target_revision, status }
    }
    const fact = ledger.db
      .prepare(`SELECT revision, 'pending_verify' AS status FROM fact_edit_dispatches WHERE space = ? AND item_id = ?
        UNION ALL SELECT revision, status FROM fact_receipts WHERE space = ? AND item_id = ? LIMIT 1`)
      .get(ctx.space, id, ctx.space, id)
    if (typeof fact?.revision === 'string' && typeof fact.status === 'string') {
      checkRevision(revision, fact.revision)
      return { source: ledger.remoteName, id, revision: fact.revision, status: fact.status }
    }
    throw new MemoryError('gone', 'memory source was not found', { reason: 'not_found' })
  }
  checkRevision(revision, source.revision)
  if (source.status === 'pending' || source.status === 'failed') {
    return {
      source: ledger.remoteName,
      id: source.id,
      revision: source.revision,
      status: source.status === 'pending' ? 'pending_sync' : 'failed',
    }
  }
  return pollRemoteStatus(ledger, ctx, source)
}

async function pollRemoteStatus(
  ledger: Ledger,
  ctx: LegendContext,
  source: SourceRow,
): Promise<MemoryResult> {
  const reference = { id: source.id, revision: source.revision }
  const result = { source: ledger.remoteName, ...reference }
  let status: LegendRemoteStatus
  try {
    status = await ledger.remote().status(ledger.remoteScope(ctx), reference, source.operation_id)
  } catch (error) {
    await verifyReader(ctx)
    const kind = errorKindOf(error)
    if (kind === 'unavailable' || kind === 'unknown') {
      return {
        ...result,
        status: source.status === 'accepted' ? 'accepted' : 'unknown',
        note: '外部状态暂时无法核实',
      }
    }
    throw translateError(error)
  }
  await verifyReader(ctx)
  if (ctx.canWrite && status !== 'unknown') {
    ledger.write((db) => {
      if (setSourceStatus(db, ctx.space, reference, status)) bumpGeneration(db)
    })
  }
  return { ...result, status }
}
