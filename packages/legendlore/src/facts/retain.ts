import { randomUUID } from 'node:crypto'

import { MemoryError } from '#legendlore/common/errors'
import { assertWrite, staleClaim } from '#legendlore/ledger/mutation'
import { bumpGeneration, isSourceInvalid } from '#legendlore/ledger/sqlite'
import { classifySubmitFailure, errorKindOf, translateError } from '#legendlore/ledger/transitions'

import type { MemoryResult } from '#legendlore/common/memory'
import type { Action } from '#legendlore/common/provider'
import type { SourceVersion } from '#legendlore/common/remote'
import type { LegendContext } from '#legendlore/common/types'
import type { Ledger } from '#legendlore/ledger/ledger'
import type { SourceRow } from '#legendlore/ledger/sqlite'

export async function retain(
  ledger: Ledger,
  ctx: LegendContext,
  request: Action<'retain'>,
): Promise<MemoryResult> {
  return submitSource(ledger, ctx, stageSource(ledger, ctx), request.text)
}

export function stageSource(ledger: Ledger, ctx: LegendContext, queued = false): SourceRow {
  const now = Date.now()
  const operationId = randomUUID()
  const sourceId = randomUUID()
  const revision = ledger.issueRevision(ctx, sourceId)
  const time = new Date(now).toISOString()
  ledger.write((db) => {
    db.prepare(
      `INSERT INTO sources (
         id, space, revision, binding, node_id, status, operation_id, delivery_pending, attempts, next_ms, time, time_ms
       ) VALUES (?, ?, ?, ?, ?, 'pending', ?, ?, 0, 0, ?, ?)`,
    ).run(
      sourceId,
      ctx.space,
      revision,
      ctx.binding,
      ctx.nodeId ?? null,
      operationId,
      Number(queued),
      time,
      now,
    )
    bumpGeneration(db, 'addition')
  })
  return {
    id: sourceId,
    space: ctx.space,
    revision,
    binding: ctx.binding,
    node_id: ctx.nodeId ?? null,
    status: 'pending',
    operation_id: operationId,
    delivery_pending: queued,
    attempts: 0,
    next_ms: 0,
    time,
    time_ms: now,
  }
}

export async function submitSource(
  ledger: Ledger,
  ctx: LegendContext,
  row: SourceRow,
  text: string,
): Promise<MemoryResult> {
  const { id: sourceId, revision, operation_id: operationId, delivery_pending: queued } = row
  const claim = row.attempts + 1
  const source: SourceVersion = { id: sourceId, revision }
  let dispatched = false
  const fence = (): void => {
    assertWrite(ctx)
    ctx.check()
    ctx.signal.throwIfAborted()
    ledger.assertMutationOwner(ctx, [row])
    ledger.write((db) => {
      if (isSourceInvalid(db, ctx.space, sourceId)) throw staleClaim()
      const marked = db
        .prepare(`UPDATE sources SET status = 'sending', attempts=?
        WHERE space=? AND id=? AND binding=? AND revision=? AND operation_id=? AND status='pending' AND attempts=?`)
        .run(claim, ctx.space, sourceId, ctx.binding, revision, operationId, row.attempts)
      if (!marked.changes) throw staleClaim()
    })
    dispatched = true
  }
  const discardClaim = (): void => {
    if (!queued) {
      ledger.write((db) => {
        db.prepare(
          "DELETE FROM sources WHERE space = ? AND id = ? AND revision = ? AND status = 'pending'",
        ).run(ctx.space, sourceId, revision)
      })
    }
  }
  const sendKey = `source:${ctx.space}:${sourceId}`
  ledger.activeSends.add(sendKey)

  try {
    await ctx.verify()
    ctx.check()
    if (ctx.signal.aborted) throw new MemoryError('cancelled', 'memory retention was cancelled')
  } catch (error) {
    ledger.activeSends.delete(sendKey)
    discardClaim()
    if (error instanceof MemoryError) throw error
    throw new MemoryError('cancelled', 'memory retention was cancelled')
  }

  let response: { operationId: string }
  try {
    response = await ledger
      .remote()
      .retain(ledger.remoteScope(ctx, fence), source, text, operationId)
  } catch (error) {
    if (!dispatched && error instanceof MemoryError) {
      discardClaim()
      throw error
    }
    if (
      !dispatched &&
      errorKindOf(error) === undefined &&
      (ctx.signal.aborted || (error instanceof Error && error.name === 'AbortError'))
    ) {
      discardClaim()
      throw new MemoryError('cancelled', 'memory retention was cancelled before dispatch')
    }
    const failure = classifySubmitFailure(error, ctx.signal.aborted)
    if (queued && failure.category === 'unavailable' && (dispatched || !ctx.signal.aborted)) {
      if (dispatched) {
        // The provider classified this request as proven unsent even after the fence.
        ledger.write((db) => {
          const { changes } = db
            .prepare(`UPDATE sources SET status = 'pending', next_ms = 0, verify_attempts = 0
            WHERE space = ? AND id = ? AND operation_id = ? AND status = 'sending' AND attempts = ?`)
            .run(ctx.space, sourceId, operationId, claim)
          if (!changes) {
            db.prepare(`UPDATE remote_ops SET state = 'pending', metadata = json_set(metadata, '$.delivery', 'cancel')
              WHERE space = ? AND kind = 'delete_source' AND target_id = ? AND target_revision = ?
                AND json_extract(metadata, '$.operationId') = ? AND json_extract(metadata, '$.delivery') = 'purge'`).run(
              ctx.space,
              sourceId,
              revision,
              operationId,
            )
          }
        })
      }
      return {
        source: ledger.remoteName,
        id: sourceId,
        revision,
        status: 'pending_sync',
        note: 'The provider did not receive this attempt. Check the receipt to resume.',
      }
    }
    if (queued && !dispatched && failure.category !== 'rejected') throw translateError(error)
    if (failure.category === 'unknown' || (dispatched && failure.category === 'unavailable')) {
      try {
        ledger.write((db) => {
          db.prepare(
            `UPDATE sources SET status = 'unknown', attempts = ?, next_ms = 0
             WHERE space = ? AND id = ? AND status = 'sending'`,
          ).run(claim, ctx.space, sourceId)
          bumpGeneration(db, 'addition')
        })
      } catch {
        // Keep the sending row for later reconciliation.
      }
      return {
        source: ledger.remoteName,
        id: sourceId,
        revision,
        status: 'pending_verify',
        note: '外部提交结果未知，未保留正文副本，不会自动重试',
      }
    }
    ledger.write((db) => {
      db.prepare(
        queued
          ? "UPDATE sources SET status = 'failed' WHERE space = ? AND id = ?"
          : 'DELETE FROM sources WHERE space = ? AND id = ?',
      ).run(ctx.space, sourceId)
    })
    throw translateError(error)
  } finally {
    ledger.activeSends.delete(sendKey)
  }
  if (response.operationId !== operationId) {
    try {
      ledger.write((db) => {
        db.prepare(
          `UPDATE sources SET status = 'unknown', attempts = ?, next_ms = 0
           WHERE space = ? AND id = ? AND status = 'sending'`,
        ).run(claim, ctx.space, sourceId)
        bumpGeneration(db, 'addition')
      })
    } catch {
      // Keep the sending row for later reconciliation.
    }
    return {
      source: ledger.remoteName,
      id: sourceId,
      revision,
      status: 'pending_verify',
      note: '外部回执与提交标识不一致，结果未知，未自动重试',
    }
  }
  try {
    ledger.write((db) => {
      db.prepare(
        `UPDATE sources SET status = 'accepted', attempts = ?, next_ms = 0
         WHERE space = ? AND id = ? AND status = 'sending'`,
      ).run(claim, ctx.space, sourceId)
      // A query may have completed while the submission was still in flight.
      bumpGeneration(db, 'addition')
    })
  } catch {
    return {
      source: ledger.remoteName,
      id: sourceId,
      revision,
      status: 'pending_verify',
      note: '外部已受理但本地回执写入失败，结果待核实，不会重复提交',
    }
  }
  // Once a queued write is accepted, its receipt must survive a cancellation
  // during queue settlement. The dispatch itself was already authorized.
  if (!queued) {
    await ctx.verify()
    ctx.check()
  }
  return { source: ledger.remoteName, id: sourceId, revision, status: 'accepted' }
}
