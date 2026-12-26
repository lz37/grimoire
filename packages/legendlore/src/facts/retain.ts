import { randomUUID } from 'node:crypto'

import { MemoryError } from '#legendlore/common/errors'
import { assertWrite, staleClaim } from '#legendlore/ledger/mutation'
import { bumpGeneration, findSource, isSourceInvalid } from '#legendlore/ledger/sqlite'
import { classifySubmitFailure, errorKindOf, translateError } from '#legendlore/ledger/transitions'

import type { MemoryResult } from '#legendlore/common/memory'
import type { Action } from '#legendlore/common/provider'
import type { SourceVersion } from '#legendlore/common/remote'
import type { LegendContext } from '#legendlore/common/types'
import type { Ledger } from '#legendlore/ledger/ledger'

export async function retain(
  ledger: Ledger,
  ctx: LegendContext,
  request: Action<'retain'>,
): Promise<MemoryResult> {
  const now = Date.now()
  const revision = randomUUID()
  const operationId = randomUUID()
  const sourceId = randomUUID()
  // Pure external mode stores only source metadata, never the body, a
  // recoverable body queue or a log copy.
  ledger.write((db) => {
    db.prepare(
      `INSERT INTO sources (
         id, space, revision, binding, node_id, status, operation_id, attempts, next_ms, time, time_ms
       ) VALUES (?, ?, ?, ?, ?, 'pending', ?, 0, 0, ?, ?)`,
    ).run(
      sourceId,
      ctx.space,
      revision,
      ctx.binding,
      ctx.nodeId ?? null,
      operationId,
      new Date(now).toISOString(),
      now,
    )
    bumpGeneration(db)
  })
  return submitSource(ledger, ctx, sourceId, revision, request.text, operationId)
}

async function submitSource(
  ledger: Ledger,
  ctx: LegendContext,
  sourceId: string,
  revision: string,
  text: string,
  operationId: string,
): Promise<MemoryResult> {
  const claim = ledger.write((db) => {
    const row = findSource(db, ctx.space, sourceId)
    if (
      row === undefined ||
      row.revision !== revision ||
      row.status !== 'pending' ||
      row.binding !== ctx.binding ||
      row.operation_id !== operationId
    ) {
      return undefined
    }
    const attempts = row.attempts + 1
    db.prepare(
      `UPDATE sources SET status = 'sending', attempts = ?
       WHERE space = ? AND id = ? AND status = 'pending'`,
    ).run(attempts, ctx.space, sourceId)
    return attempts
  })
  if (claim === undefined) {
    throw new MemoryError('gone', 'memory source is no longer eligible for submission', {
      reason: 'not_pending',
    })
  }
  const source: SourceVersion = { id: sourceId, revision }
  const fence = (): void => {
    assertWrite(ctx)
    const current = findSource(ledger.db, ctx.space, sourceId)
    if (
      current === undefined ||
      current.revision !== revision ||
      current.operation_id !== operationId ||
      current.status !== 'sending' ||
      current.binding !== ctx.binding ||
      isSourceInvalid(ledger.db, ctx.space, sourceId)
    ) {
      throw staleClaim()
    }
  }
  const discardClaim = (): void => {
    ledger.write((db) => {
      db.prepare(
        "DELETE FROM sources WHERE space = ? AND id = ? AND revision = ? AND status = 'sending'",
      ).run(ctx.space, sourceId, revision)
    })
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
    if (error instanceof MemoryError) {
      discardClaim()
      throw error
    }
    if (
      errorKindOf(error) === undefined &&
      (ctx.signal.aborted || (error instanceof Error && error.name === 'AbortError'))
    ) {
      discardClaim()
      throw new MemoryError('cancelled', 'memory retention was cancelled before dispatch')
    }
    const failure = classifySubmitFailure(error, ctx.signal.aborted)
    if (failure.category === 'unknown') {
      try {
        ledger.write((db) => {
          db.prepare(
            `UPDATE sources SET status = 'unknown', attempts = ?, next_ms = 0
             WHERE space = ? AND id = ? AND status = 'sending'`,
          ).run(claim, ctx.space, sourceId)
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
      db.prepare('DELETE FROM sources WHERE space = ? AND id = ?').run(ctx.space, sourceId)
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
  await ctx.verify()
  ctx.check()
  return { source: ledger.remoteName, id: sourceId, revision, status: 'accepted' }
}
