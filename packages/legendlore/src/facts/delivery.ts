import { MemoryError } from '#legendlore/common/errors'
import { stageSource, submitSource } from '#legendlore/facts/retain'
import { assertWrite } from '#legendlore/ledger/mutation'
import { readReceipt } from '#legendlore/ledger/receipts'
import {
  bumpGeneration,
  decodeRemoteOpMetadata,
  findRemoteOp,
  findSource,
  isSourceInvalid,
} from '#legendlore/ledger/sqlite'

import type { DeliveryLease, MemoryDelivery } from '#legendlore/common/delivery'
import type { MemoryResult } from '#legendlore/common/memory'
import type { LegendContext } from '#legendlore/common/types'
import type { Ledger } from '#legendlore/ledger/ledger'
import type { RemoteOpRow, SourceRow } from '#legendlore/ledger/sqlite'

function fail(ledger: Ledger, source: SourceRow): boolean {
  return ledger.write((db) => {
    const { changes } = db
      .prepare(`UPDATE sources SET status = 'failed'
      WHERE id = ? AND operation_id = ? AND status = 'pending' AND attempts = ?`)
      .run(source.id, source.operation_id, source.attempts)
    if (changes) bumpGeneration(db)
    return Boolean(changes)
  })
}

function pending(ledger: Ledger, source: SourceRow): MemoryResult {
  return {
    source: ledger.remoteName,
    id: source.id,
    revision: source.revision,
    status: 'pending_sync',
    note: 'Queued, not yet accepted. Query this receipt with the original binding to resume.',
  }
}

function markPurged(ledger: Ledger, source: SourceRow): void {
  ledger.write((db) => {
    db.prepare(`UPDATE sources SET delivery_pending = 0
      WHERE id = ? AND operation_id = ? AND status != 'pending'`).run(
      source.id,
      source.operation_id,
    )
  })
}

/** An unavailable queue is not evidence of absence. */
async function removeQueued(
  delivery: MemoryDelivery,
  partition: string,
  id: string,
): Promise<boolean> {
  try {
    return (
      (await delivery.cancel(partition, id)) ||
      (await delivery.inspect(partition, id)) === undefined
    )
  } catch {
    return false
  }
}

async function acknowledge(
  ledger: Ledger,
  lease: DeliveryLease,
  source?: SourceRow,
): Promise<void> {
  try {
    if ((await lease.ack()) && source) markPurged(ledger, source)
  } catch {
    // The business outcome is already durable. Keep the cleanup obligation for a later receipt check.
  }
}

export async function retainDurably(
  ledger: Ledger,
  delivery: MemoryDelivery,
  ctx: LegendContext,
  text: string,
): Promise<MemoryResult> {
  const source = stageSource(ledger, ctx, true)
  const key = ledger.deliveryPartition(ctx)
  const id = source.operation_id
  try {
    await delivery.enqueue({ id, partition: key, text })
  } catch {
    // An insert may have committed before the connection failed. Never issue a second insert.
    const state = await delivery.inspect(key, id).catch(() => 'unknown' as const)
    if (state === 'unknown') {
      return {
        source: ledger.remoteName,
        id: source.id,
        revision: source.revision,
        status: 'pending_verify',
        note: 'Queue admission not confirmed. Check this receipt before retrying.',
      }
    }
    if (state === undefined && fail(ledger, source)) {
      markPurged(ledger, source)
      throw new MemoryError('upstream_error', 'Memory delivery admission failed.', {
        reason: 'delivery_unavailable',
      })
    }
  }
  try {
    return (await resumeDelivery(ledger, delivery, ctx, source.id)) ?? pending(ledger, source)
  } catch (error) {
    if (
      error instanceof MemoryError &&
      findSource(ledger.db, ctx.space, source.id)?.status === 'pending'
    ) {
      return pending(ledger, source)
    }
    throw error
  }
}

/** Progress at most one lease under a fresh, matching root capability. No background grant. */
export async function resumeDelivery(
  ledger: Ledger,
  delivery: MemoryDelivery,
  ctx: LegendContext,
  requested: string,
): Promise<MemoryResult | undefined> {
  assertWrite(ctx)
  const cleanup = findRemoteOp(ledger.db, ctx.space, 'delete_source', requested)
  if (cleanup) {
    if (cleanup.binding === ctx.binding && decodeRemoteOpMetadata(cleanup.metadata).delivery) {
      if (await cancelDelivery(ledger, delivery, ctx, cleanup)) {
        return readReceipt(ledger, ctx, requested, cleanup.target_revision)
      }
    }
    return undefined
  }
  let target = findSource(ledger.db, ctx.space, requested)
  if (!target?.delivery_pending || target.binding !== ctx.binding) return undefined
  const key = ledger.deliveryPartition(ctx)
  const id = target.operation_id
  if (target.status !== 'pending') {
    // A live or unresolved dispatch still owns its temporary payload. An outage
    // during cleanup must not mask the separately readable business outcome.
    if (target.status !== 'sending' && (await removeQueued(delivery, key, id)))
      markPurged(ledger, target)
    return undefined
  }

  let state = await delivery.inspect(key, id).catch(() => 'unavailable' as const)
  if (state === 'expired') {
    const current = findSource(ledger.db, ctx.space, requested)
    if (current?.status !== 'pending') return readReceipt(ledger, ctx, requested, target.revision)
    target = current
    ctx.check()
    ctx.signal.throwIfAborted()
    const recovered = await delivery.recoverUnsent(key, id).catch(() => undefined)
    if (recovered === undefined) return undefined
    if (recovered) state = 'pending'
    else state = await delivery.inspect(key, id).catch(() => 'unavailable' as const)
  }
  if (state === undefined || state === 'expired') {
    if (fail(ledger, target) && (state === undefined || (await removeQueued(delivery, key, id)))) {
      markPurged(ledger, target)
    }
    return readReceipt(ledger, ctx, requested, target.revision)
  }
  if (state !== 'pending') return undefined
  ctx.check()
  ctx.signal.throwIfAborted()
  const lease = await delivery.take(key).catch(() => undefined)
  if (!lease) return undefined
  const { job } = lease
  const candidate = ledger.db
    .prepare('SELECT id FROM sources WHERE space = ? AND binding = ? AND operation_id = ?')
    .get(ctx.space, ctx.binding, job.id)
  const row =
    typeof candidate?.id === 'string' ? findSource(ledger.db, ctx.space, candidate.id) : undefined
  if (row?.status === 'sending') {
    await lease.releaseUnsent('defer').catch(() => undefined)
    return undefined
  }
  if (!row || row.status !== 'pending' || isSourceInvalid(ledger.db, ctx.space, row.id)) {
    await acknowledge(ledger, lease, row)
    return undefined
  }

  let result: MemoryResult
  try {
    const scope = { ...ctx, signal: AbortSignal.any([ctx.signal, lease.signal]) }
    result = await submitSource(ledger, scope, row, job.text)
  } catch (error) {
    const current = findSource(ledger.db, ctx.space, row.id)
    if (current?.status === 'pending') {
      await lease.releaseUnsent('defer').catch(() => undefined)
      if (row.id === requested || ctx.signal.aborted) throw error
      return undefined
    }
    if (current?.status !== 'sending') await acknowledge(ledger, lease, row)
    return row.id === requested ? readReceipt(ledger, ctx, row.id, row.revision) : undefined
  }
  if (result.status === 'pending_sync') {
    const current = findSource(ledger.db, ctx.space, row.id)
    if (current?.status === 'pending') {
      const released = await lease.releaseUnsent().catch(() => 'lost' as const)
      if (released === 'exhausted' && fail(ledger, current)) {
        markPurged(ledger, current)
        result.status = 'failed'
        result.note = 'Delivery attempts exhausted without reaching the provider.'
      }
    } else {
      await acknowledge(ledger, lease, row)
      if (row.id === requested) return readReceipt(ledger, ctx, row.id, row.revision)
    }
  } else {
    await acknowledge(ledger, lease, row)
  }
  return row.id === requested ? result : undefined
}

/** Only the intended backend and binding can confirm removal of a queued payload. */
export async function cancelDelivery(
  ledger: Ledger,
  delivery: MemoryDelivery | undefined,
  ctx: LegendContext,
  op: RemoteOpRow,
): Promise<boolean> {
  if (ctx.binding !== op.binding) {
    throw new MemoryError('target_denied', 'Delivery belongs to another binding')
  }
  const metadata = decodeRemoteOpMetadata(op.metadata)
  if (!metadata.delivery) return true
  const operationId = metadata.operationId
  if (!delivery || !operationId) return false
  ctx.check()
  ctx.signal.throwIfAborted()
  if (!(await removeQueued(delivery, ledger.deliveryPartition(ctx), operationId))) return false
  ledger.write((db) => {
    db.prepare(`UPDATE remote_ops SET
      state = CASE WHEN json_extract(metadata, '$.delivery') = 'cancel' THEN 'deleted' ELSE state END,
      metadata = CASE WHEN json_extract(metadata, '$.delivery') = 'cancel' THEN '{}' ELSE json_remove(metadata, '$.delivery') END
      WHERE space = ? AND binding = ? AND kind = 'delete_source' AND target_id = ? AND target_revision = ?
        AND json_extract(metadata, '$.operationId') = ? AND json_extract(metadata, '$.delivery') IS NOT NULL`).run(
      op.space,
      op.binding,
      op.target_id,
      op.target_revision,
      operationId,
    )
  })
  return true
}
