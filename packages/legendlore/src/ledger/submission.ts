import { MemoryError } from '#legendlore/common/errors'
import { assertWrite, staleClaim } from '#legendlore/ledger/mutation'
import { REMOTE_CLAIM_MS, bumpGeneration, findRecord } from '#legendlore/ledger/sqlite'
import {
  MAX_SYNC_ATTEMPTS,
  backoffMs,
  classifySubmitFailure,
  errorKindOf,
} from '#legendlore/ledger/transitions'

import type { MemoryResult } from '#legendlore/common/memory'
import type { SourceVersion } from '#legendlore/common/remote'
import type { LegendContext, LegendRemoteStatus } from '#legendlore/common/types'
import type { Ledger } from '#legendlore/ledger/ledger'
import type { RecordRow } from '#legendlore/ledger/sqlite'

/** Claim a staged original once, whether invoked right after saving or by recovery. */
export async function submitRecord(
  ledger: Ledger,
  ctx: LegendContext,
  id: string,
  expectedRevision: string,
): Promise<MemoryResult> {
  assertWrite(ctx)
  const claim = ledger.write((db) => {
    const now = Date.now()
    const row = findRecord(db, ctx.space, id)
    if (
      row === undefined ||
      row.revision !== expectedRevision ||
      row.state !== 'active' ||
      row.remote_status !== 'pending' ||
      row.remote_next_ms > now ||
      row.binding !== ctx.binding ||
      row.fallback !== 1 ||
      row.remote_doc_id === null ||
      row.remote_operation_id === null
    ) {
      return undefined
    }
    // Reserve the next attempt, but keep the original provably unsent while the
    // provider performs preflight. A crashed preflight becomes eligible again.
    const until = now + REMOTE_CLAIM_MS
    db.prepare('UPDATE records SET remote_next_ms = ? WHERE space = ? AND id = ?').run(
      until,
      ctx.space,
      id,
    )
    return {
      row,
      until,
      attempts: row.remote_attempts + 1,
      docId: row.remote_doc_id,
      operationId: row.remote_operation_id,
    }
  })
  if (claim === undefined) {
    throw new MemoryError('gone', 'memory record is no longer eligible for submission', {
      reason: 'not_pending',
    })
  }
  const source: SourceVersion = {
    id: claim.docId,
    revision: claim.row.remote_revision ?? expectedRevision,
  }
  const operationId = claim.operationId
  const fence = (): void => {
    assertWrite(ctx)
    const result = ledger.db
      .prepare(
        `UPDATE records SET remote_status = 'sending', remote_attempts = ?
         WHERE space = ? AND id = ? AND revision = ? AND binding = ? AND state = 'active'
           AND fallback = 1 AND remote_doc_id = ? AND remote_revision = ? AND remote_operation_id = ?
           AND remote_status = 'pending' AND remote_next_ms = ? AND remote_next_ms > ?`,
      )
      .run(
        claim.attempts,
        ctx.space,
        id,
        expectedRevision,
        ctx.binding,
        source.id,
        source.revision,
        operationId,
        claim.until,
        Date.now(),
      )
    if (Number(result.changes) === 0) throw staleClaim()
  }
  const sendKey = `record:${ctx.space}:${id}`
  ledger.activeSends.add(sendKey)

  try {
    await ctx.verify()
    ctx.check()
    if (ctx.signal.aborted) throw new MemoryError('cancelled', 'memory retention was cancelled')
  } catch (error) {
    ledger.activeSends.delete(sendKey)
    releaseRecordClaim(ledger, ctx.space, id, expectedRevision, claim.until)
    if (error instanceof MemoryError) throw error
    throw new MemoryError('cancelled', 'memory retention was cancelled')
  }

  let response: { operationId: string }
  try {
    response = await ledger
      .remote()
      .retain(ledger.remoteScope(ctx, fence), source, claim.row.text, operationId)
  } catch (error) {
    if (error instanceof MemoryError) {
      releaseRecordClaim(ledger, ctx.space, id, expectedRevision, claim.until)
      throw error
    }
    if (
      errorKindOf(error) === undefined &&
      (ctx.signal.aborted || (error instanceof Error && error.name === 'AbortError'))
    ) {
      releaseRecordClaim(ledger, ctx.space, id, expectedRevision, claim.until)
      throw new MemoryError('cancelled', 'memory retention was cancelled before dispatch')
    }
    return settleSubmitError(ledger, ctx, id, expectedRevision, claim.row, error, claim.until)
  } finally {
    ledger.activeSends.delete(sendKey)
  }
  if (response.operationId !== operationId) {
    try {
      settleRecordStatus(
        ledger,
        ctx.space,
        id,
        expectedRevision,
        'unknown',
        operationId,
        claim.attempts,
        0,
        claim.until,
      )
    } catch {
      // Keep the sending claim for reconciliation and still report uncertainty.
    }
    return {
      source: 'local',
      id: source.id,
      revision: source.revision,
      status: 'pending_verify',
      note: '外部回执与提交标识不一致，结果未知，未自动重试',
    }
  }
  try {
    settleRecordStatus(
      ledger,
      ctx.space,
      id,
      expectedRevision,
      'accepted',
      response.operationId,
      claim.attempts,
      0,
      claim.until,
    )
  } catch {
    return {
      source: 'local',
      id: source.id,
      revision: source.revision,
      status: 'pending_verify',
      note: '外部已受理但本地回执写入失败，保留待核实状态，未自动重试',
    }
  }
  await ctx.verify()
  ctx.check()
  return { source: ledger.remoteName, id: source.id, revision: source.revision, status: 'accepted' }
}

function releaseRecordClaim(
  ledger: Ledger,
  space: string,
  id: string,
  revision: string,
  until: number,
): void {
  ledger.db
    .prepare(
      `UPDATE records SET remote_next_ms = 0 WHERE space = ? AND id = ? AND revision = ?
       AND remote_status = 'pending' AND remote_next_ms = ?`,
    )
    .run(space, id, revision, until)
}

function settleRecordStatus(
  ledger: Ledger,
  space: string,
  id: string,
  revision: string,
  status: LegendRemoteStatus,
  operationId: string | null,
  attempts: number,
  nextMs: number,
  reservedUntil: number,
): void {
  ledger.write((db) => {
    const result = db
      .prepare(
        `UPDATE records
         SET remote_status = ?, remote_operation_id = ?, remote_attempts = ?, remote_next_ms = ?
         WHERE space = ? AND id = ? AND revision = ? AND remote_next_ms = ?
           AND state = 'active' AND remote_status IN ('sending', 'pending')`,
      )
      .run(status, operationId, attempts, nextMs, space, id, revision, reservedUntil)
    if (Number(result.changes) > 0) bumpGeneration(db)
  })
}

async function settleSubmitError(
  ledger: Ledger,
  ctx: LegendContext,
  id: string,
  expectedRevision: string,
  row: RecordRow,
  error: unknown,
  reservedUntil: number,
): Promise<MemoryResult> {
  const failure = classifySubmitFailure(error, ctx.signal.aborted)
  if (failure.category === 'unavailable') {
    const exhausted = row.remote_attempts + 1 >= MAX_SYNC_ATTEMPTS
    const status: LegendRemoteStatus = exhausted ? 'failed' : 'pending'
    const next = exhausted ? 0 : Date.now() + backoffMs(row.remote_attempts + 1)
    settleRecordStatus(
      ledger,
      ctx.space,
      id,
      expectedRevision,
      status,
      row.remote_operation_id,
      row.remote_attempts + 1,
      next,
      reservedUntil,
    )
    return {
      source: 'local',
      id: row.remote_doc_id ?? id,
      revision: expectedRevision,
      status: exhausted ? 'failed' : 'pending_sync',
      note: exhausted
        ? '本机已保存；外部服务暂不可用，自动补写已停止'
        : '本机已保存；外部服务暂不可用，待同步',
    }
  }
  if (failure.category === 'unknown') {
    settleRecordStatus(
      ledger,
      ctx.space,
      id,
      expectedRevision,
      'unknown',
      row.remote_operation_id,
      row.remote_attempts + 1,
      0,
      reservedUntil,
    )
    return {
      source: 'local',
      id: row.remote_doc_id ?? id,
      revision: expectedRevision,
      status: 'pending_verify',
      note: '本机已保存；外部提交结果未知，正在保留待核实状态，未自动重试',
    }
  }
  settleRecordStatus(
    ledger,
    ctx.space,
    id,
    expectedRevision,
    'failed',
    row.remote_operation_id,
    row.remote_attempts + 1,
    0,
    reservedUntil,
  )
  return {
    source: 'local',
    id: row.remote_doc_id ?? id,
    revision: expectedRevision,
    status: 'partial',
    note: `本机已保存；外部提交被拒绝（${failure.kind}）`,
  }
}
