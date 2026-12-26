import { MemoryError } from '#legendlore/common/errors'
import { cleanupStatus } from '#legendlore/ledger/recovery'
import {
  bumpGeneration,
  findRecord,
  findRecordByRemoteDoc,
  findRemoteOp,
  findSource,
  setRecordRemoteStatus,
  setSourceStatus,
} from '#legendlore/ledger/sqlite'
import { MAX_SYNC_ATTEMPTS, errorKindOf, translateError } from '#legendlore/ledger/transitions'

import type { MemoryResult } from '#legendlore/common/memory'
import type { LegendContext, LegendRemoteStatus } from '#legendlore/common/types'
import type { Ledger } from '#legendlore/ledger/ledger'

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
  await ctx.verify()
  ctx.check()
  if (ctx.signal.aborted) throw new MemoryError('cancelled', 'memory status check was cancelled')

  if (ledger.mode === 'local') {
    const record = findRecord(ledger.db, ctx.space, id)
    if (record === undefined) {
      throw new MemoryError('gone', 'memory record was not found', { reason: 'not_found' })
    }
    if (revision !== undefined && record.revision !== revision) {
      throw new MemoryError('precondition_failed', 'memory revision is stale', {
        reason: 'stale_version',
      })
    }
    const status =
      record.state === 'active' ? 'saved' : record.state === 'forgotten' ? 'forgotten' : 'deleted'
    return { source: 'local', id: record.id, revision: record.revision, status }
  }

  const record =
    ledger.mode === 'dual'
      ? (findRecord(ledger.db, ctx.space, id) ??
        findRecordByRemoteDoc(ledger.db, ctx.space, id, false))
      : undefined
  const cleanup = findRemoteOp(ledger.db, ctx.space, 'delete_source', record?.remote_doc_id ?? id)
  if (cleanup) {
    if (revision !== undefined && cleanup.target_revision !== revision) {
      throw new MemoryError('precondition_failed', 'memory revision is stale', {
        reason: 'stale_version',
      })
    }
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
  if (record) {
    const savedRevision = record.remote_revision ?? record.revision
    if (revision !== undefined && revision !== record.revision && revision !== savedRevision) {
      throw new MemoryError('precondition_failed', 'memory revision is stale', {
        reason: 'stale_version',
      })
    }
    // Deleting only the local record does not delete a submitted source.
    if (
      record.state === 'forgotten' ||
      (record.state === 'deleted' && (id === record.id || record.remote_status === 'local'))
    ) {
      return {
        source: 'local',
        id: record.remote_doc_id ?? record.id,
        revision: savedRevision,
        status: record.state === 'forgotten' ? 'forgotten' : 'deleted',
      }
    }
    if (
      record.remote_doc_id === null ||
      record.remote_operation_id === null ||
      record.remote_status === 'local'
    ) {
      return {
        source: 'local',
        id: record.remote_doc_id ?? record.id,
        revision: savedRevision,
        status: 'saved',
      }
    }
    if (record.remote_status === 'pending') {
      return {
        source: 'local',
        id: record.remote_doc_id,
        revision: savedRevision,
        status: 'pending_sync',
      }
    }
    if (record.remote_status === 'failed') {
      return {
        source: 'local',
        id: record.remote_doc_id,
        revision: savedRevision,
        status: 'failed',
      }
    }
    return pollRemoteStatus(
      ledger,
      ctx,
      record.remote_doc_id,
      savedRevision,
      record.remote_operation_id,
      record.remote_status,
      (status) => {
        if (ctx.canWrite && status !== 'unknown') {
          ledger.write((db) => {
            if (setRecordRemoteStatus(db, ctx.space, record.id, record.revision, status)) {
              bumpGeneration(db)
            }
          })
        }
      },
    )
  }

  const source = findSource(ledger.db, ctx.space, id)
  if (source === undefined) {
    throw new MemoryError('gone', 'memory source was not found', { reason: 'not_found' })
  }
  if (revision !== undefined && source.revision !== revision) {
    throw new MemoryError('precondition_failed', 'memory revision is stale', {
      reason: 'stale_version',
    })
  }
  if (source.status === 'pending') {
    return {
      source: ledger.remoteName,
      id: source.id,
      revision: source.revision,
      status: 'pending_sync',
    }
  }
  if (source.status === 'failed') {
    return {
      source: ledger.remoteName,
      id: source.id,
      revision: source.revision,
      status: 'failed',
    }
  }
  return pollRemoteStatus(
    ledger,
    ctx,
    source.id,
    source.revision,
    source.operation_id,
    source.status,
    (status) => {
      if (ctx.canWrite && status !== 'unknown') {
        ledger.write((db) => {
          if (setSourceStatus(db, ctx.space, source.id, status)) bumpGeneration(db)
        })
      }
    },
  )
}

async function pollRemoteStatus(
  ledger: Ledger,
  ctx: LegendContext,
  id: string,
  revision: string,
  operationId: string,
  stored: LegendRemoteStatus,
  update: (status: LegendRemoteStatus) => void,
): Promise<MemoryResult> {
  try {
    const status = await ledger
      .remote()
      .status(ledger.remoteScope(ctx), { id, revision }, operationId)
    update(status)
    return { source: ledger.remoteName, id, revision, status }
  } catch (error) {
    const kind = errorKindOf(error)
    if (kind === 'unavailable' || kind === 'unknown' || ctx.signal.aborted) {
      return {
        source: ledger.remoteName,
        id,
        revision,
        status: stored === 'accepted' ? 'accepted' : 'unknown',
        note: '外部状态暂时无法核实',
      }
    }
    throw translateError(error)
  }
}
