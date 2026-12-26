import { randomUUID } from 'node:crypto'

import { MemoryError } from '#legendlore/common/errors'
import { queueRemoteOp } from '#legendlore/ledger/mutation'
import { findRecord, findRecordByRemoteDoc, findRemoteOp } from '#legendlore/ledger/sqlite'
import { LocalRecords } from '#legendlore/providers/local/records'

import type { MemoryItem, MemoryResult } from '#legendlore/common/memory'
import type { Action, DeleteResult, OriginalProvider, Saved } from '#legendlore/common/provider'
import type { SourceVersion } from '#legendlore/common/remote'
import type { LegendContext, LegendRemoteStatus } from '#legendlore/common/types'
import type { Ledger } from '#legendlore/ledger/ledger'
import type { RecordRow } from '#legendlore/ledger/sqlite'

function retiredRecordStatus(status: LegendRemoteStatus): LegendRemoteStatus {
  if (status === 'pending') return 'local'
  return status === 'sending' ? 'unknown' : status
}

function sourceDeleteState(status: LegendRemoteStatus): 'verify' | 'pending' {
  return status === 'sending' ||
    status === 'unknown' ||
    status === 'accepted' ||
    status === 'processing'
    ? 'verify'
    : 'pending'
}

/** Local originals and their durable source credentials. Never touches a remote provider. */
export class LocalProvider implements OriginalProvider {
  readonly ledger: Ledger
  readonly #records: LocalRecords

  constructor(ledger: Ledger) {
    this.ledger = ledger
    this.#records = new LocalRecords(ledger.db)
  }

  recall(ctx: LegendContext, query: string | undefined, limit: number): MemoryResult {
    return { source: 'local', items: this.#localRecall(ctx, query, limit) }
  }

  retain(ctx: LegendContext, request: Action<'retain'>): Saved {
    const dual = this.ledger.mode === 'dual'
    const { id, revision } = this.#records.retain(
      ctx,
      request.text,
      dual
        ? { status: 'pending', docId: randomUUID(), operationId: randomUUID() }
        : { status: 'local' },
    )
    return { source: 'local', id, revision, status: 'saved' }
  }

  edit(ctx: LegendContext, request: Action<'memory_edit'>): Saved {
    const local = findRecord(this.ledger.db, ctx.space, request.id)
    if (local !== undefined) {
      return this.#editLocal(ctx, local.id, request.revision, request.text)
    }
    if (this.ledger.mode === 'local') {
      throw new MemoryError('gone', 'memory record was not found', { reason: 'not_found' })
    }
    if (this.ledger.mode === 'dual') {
      const recordBySource = findRecordByRemoteDoc(this.ledger.db, ctx.space, request.id, false)
      if (recordBySource !== undefined) {
        if (recordBySource.state !== 'active') {
          throw new MemoryError('gone', 'memory record was not found', { reason: 'not_found' })
        }
        if (
          recordBySource.remote_status !== 'pending' &&
          recordBySource.remote_status !== 'local' &&
          recordBySource.remote_status !== 'failed'
        ) {
          throw new MemoryError(
            'scope_invalid',
            'source credentials are not editable facts; edit a recalled fact or the fallback record id',
            { reason: 'source_not_editable' },
          )
        }
        if (request.revision !== recordBySource.revision) {
          throw new MemoryError('precondition_failed', 'memory revision is stale', {
            reason: 'stale_version',
          })
        }
        return this.#editLocal(ctx, recordBySource.id, request.revision, request.text)
      }
    }
    throw new MemoryError('gone', 'memory record was not found', { reason: 'not_found' })
  }

  forget(ctx: LegendContext, request: Action<'forget'>): MemoryResult {
    let local = findRecord(this.ledger.db, ctx.space, request.id)
    if (local === undefined && this.ledger.mode === 'dual') {
      const recordBySource = findRecordByRemoteDoc(this.ledger.db, ctx.space, request.id, false)
      if (recordBySource !== undefined) {
        if (recordBySource.state !== 'active') {
          throw new MemoryError('gone', 'memory record was not found', { reason: 'not_found' })
        }
        if (
          request.revision !== recordBySource.revision &&
          request.revision !== recordBySource.remote_revision
        ) {
          throw new MemoryError('precondition_failed', 'memory revision is stale', {
            reason: 'stale_version',
          })
        }
        local = recordBySource
      }
    }
    if (local !== undefined) {
      this.#records.forget(local, request.revision, retiredRecordStatus)
      return {
        source: 'local',
        id: local.remote_doc_id ?? local.id,
        revision: local.revision,
        status: 'forgotten',
      }
    }
    throw new MemoryError('gone', 'memory record was not found', { reason: 'not_found' })
  }

  delete(ctx: LegendContext, request: Action<'memory_delete'>): DeleteResult {
    const db = this.ledger.db
    const local = findRecord(db, ctx.space, request.id)
    if (local !== undefined) {
      if (this.ledger.mode === 'dual' && request.scope === 'source') {
        throw new MemoryError(
          'scope_invalid',
          'scope source requires the retained sourceId/sourceRevision credential, not a local record id',
          { reason: 'source_reference_required' },
        )
      }
      return this.#deleteLocal(ctx, local.id, request)
    }
    if (this.ledger.mode === 'local') {
      throw new MemoryError('gone', 'memory object was not found', { reason: 'not_found' })
    }

    if (request.scope === 'source') {
      if (this.ledger.mode === 'dual') {
        const recordBySource = findRecordByRemoteDoc(db, ctx.space, request.id, false)
        if (recordBySource !== undefined) {
          return this.#deleteDualSource(ctx, recordBySource, request)
        }
      }
      throw new MemoryError('gone', 'memory source was not found', { reason: 'not_found' })
    }

    if (
      this.ledger.mode === 'dual' &&
      findRecordByRemoteDoc(db, ctx.space, request.id, false) !== undefined
    ) {
      throw new MemoryError(
        'scope_invalid',
        'scope record expects a fact or record id; use scope source for retained source credentials',
        { reason: 'source_reference_required' },
      )
    }
    throw new MemoryError('gone', 'memory object was not found', { reason: 'not_found' })
  }

  #localRecall(ctx: LegendContext, query: string | undefined, limit: number): MemoryItem[] {
    return Array.from(this.#records.recall(ctx.space, query, limit), (row) => {
      const item: MemoryItem = {
        id: row.id,
        revision: row.revision,
        kind: 'record',
        text: row.text,
        time: row.time,
        actions: ['memory_edit', 'forget', 'memory_delete'],
      }
      if (row.remote_doc_id !== null) {
        item.sourceId = row.remote_doc_id
        item.sourceRevision = row.remote_revision ?? row.revision
      }
      if (ctx.nodeId !== undefined && row.node_id !== null && row.node_id !== ctx.nodeId) {
        item.differentEnvironment = true
      }
      return item
    })
  }

  #editLocal(ctx: LegendContext, id: string, revision: string, text: string): Saved {
    const dual = this.ledger.mode === 'dual'
    const newRevision = this.#records.edit(
      ctx,
      id,
      revision,
      text,
      dual
        ? { status: 'pending', docId: randomUUID(), operationId: randomUUID() }
        : { status: 'local' },
    )
    return { source: 'local', id, revision: newRevision, status: 'edited' }
  }

  #deleteLocal(ctx: LegendContext, id: string, request: Action<'memory_delete'>): DeleteResult {
    const previous = this.ledger.write((db) => {
      const current = this.#records.requireActive(db, ctx.space, id, request.revision)
      const docId = current.remote_doc_id
      const status = current.remote_status
      const hideSource =
        request.scope === 'source' ||
        this.ledger.mode !== 'dual' ||
        status === 'pending' ||
        status === 'sending' ||
        status === 'unknown'
      this.#records.delete(db, current, hideSource, retiredRecordStatus(status))
      if (
        docId !== null &&
        this.ledger.mode === 'dual' &&
        request.scope === 'source' &&
        status !== 'pending' &&
        status !== 'local'
      ) {
        queueRemoteOp(
          this.ledger,
          ctx,
          {
            kind: 'delete_source',
            targetId: docId,
            targetRevision: current.remote_revision ?? current.revision,
            metadata: { operationId: current.remote_operation_id ?? undefined },
            state: sourceDeleteState(status),
          },
          db,
        )
      }
      return current
    })
    const { remote_doc_id: oldDoc, remote_status: oldStatus } = previous
    const resultId = request.scope === 'source' && oldDoc !== null ? oldDoc : id

    if (this.ledger.mode !== 'dual' || oldDoc === null) {
      return { source: 'local', id: resultId, revision: request.revision, status: 'deleted' }
    }
    if (request.scope === 'record') {
      const unconfirmed =
        oldStatus === 'pending' || oldStatus === 'sending' || oldStatus === 'unknown'
      return {
        source: 'local',
        id: resultId,
        revision: request.revision,
        status: 'deleted',
        note: unconfirmed
          ? '本地记录与待同步内容已清除；未确认的外部副本已禁止再次投递'
          : '本地记录已清除；外部来源及其事实保持不变（删除来源请使用 scope source）',
      }
    }
    if (oldStatus === 'pending' || oldStatus === 'local') {
      return {
        source: 'local',
        id: resultId,
        revision: request.revision,
        status: 'deleted',
        note: '已清除本地记录与待同步内容',
      }
    }
    const source: SourceVersion = {
      id: oldDoc,
      revision: previous.remote_revision ?? previous.revision,
    }
    return {
      source: 'local',
      id: resultId,
      revision: request.revision,
      cleanup: source,
    }
  }

  #deleteDualSource(
    ctx: LegendContext,
    record: RecordRow,
    request: Action<'memory_delete'>,
  ): DeleteResult {
    if ((record.remote_revision ?? record.revision) !== request.revision) {
      throw new MemoryError('precondition_failed', 'memory revision is stale', {
        reason: 'stale_version',
      })
    }
    if (record.state === 'active') {
      return this.#deleteLocal(ctx, record.id, request)
    }
    const existing = findRemoteOp(this.ledger.db, ctx.space, 'delete_source', request.id)
    const status = record.remote_status
    const needsCleanup = existing !== undefined || (status !== 'pending' && status !== 'local')
    if (existing === undefined) {
      this.ledger.write((db) => {
        this.#records.delete(db, record, true)
        if (!needsCleanup) return
        queueRemoteOp(
          this.ledger,
          ctx,
          {
            kind: 'delete_source',
            targetId: request.id,
            targetRevision: request.revision,
            metadata: { operationId: record.remote_operation_id ?? undefined },
            state: sourceDeleteState(status),
          },
          db,
        )
      })
    }
    if (!needsCleanup) {
      return {
        source: this.ledger.remoteName,
        id: request.id,
        revision: request.revision,
        status: 'deleted',
        note: '原文本地记录已清除；外部来源从未送达',
      }
    }
    return {
      source: this.ledger.remoteName,
      id: request.id,
      revision: request.revision,
      cleanup: { id: request.id, revision: request.revision },
    }
  }
}
