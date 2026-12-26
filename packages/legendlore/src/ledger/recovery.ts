import { MemoryError } from '#legendlore/common/errors'
import {
  REMOTE_CLAIM_MS,
  bumpGeneration,
  claimRemoteOp,
  decodeRemoteOpMetadata,
  findRemoteOp,
  markRemoteOpDispatched,
  nextRecoveryWork,
  reserveReceiptCheck,
  settleReceiptCheck,
  settleRemoteOp,
} from '#legendlore/ledger/sqlite'
import { backoffMs, classifyMutationError, errorKindOf } from '#legendlore/ledger/transitions'

import type { DatabaseSync } from 'node:sqlite'

import type { RemoteScope, SourceVersion } from '#legendlore/common/remote'
import type { LegendContext, RemoteMemory } from '#legendlore/common/types'
import type { RemoteOpClaim, RemoteOpRetry, RemoteOpRow } from '#legendlore/ledger/sqlite'

export interface ReplayHost {
  readonly db: DatabaseSync
  readonly activeSends: Set<string>
  readonly maxAttempts: number
  write<T>(work: (db: DatabaseSync) => T): T
  remote(): RemoteMemory
  remoteScope(ctx: LegendContext): RemoteScope
  submitRecord(ctx: LegendContext, id: string, revision: string): Promise<unknown>
}

type CleanupState = RemoteOpRow['state']

type CleanupResult = {
  status: 'deleted' | 'pending_delete' | 'pending_verify' | 'partial'
  note: string
}

export function cleanupStatus(state: CleanupState, stopped = false): CleanupResult['status'] {
  if (state === 'deleted') return 'deleted'
  if (state === 'failed' || stopped) return 'partial'
  return state === 'pending' ? 'pending_delete' : 'pending_verify'
}

function cleanupResult(state: CleanupState, detail: string, stopped = false): CleanupResult {
  return {
    status: cleanupStatus(state, stopped),
    note: `已禁止再次投递并从召回中排除；外部来源删除未确认（${detail}）`,
  }
}

/** One bounded replay step per authorized root call, scoped to its original binding. */
export class LegendReplay {
  readonly #host: ReplayHost

  constructor(host: ReplayHost) {
    this.#host = host
  }

  async recoverOne(ctx: LegendContext): Promise<void> {
    if (!ctx.canWrite || ctx.signal.aborted) return
    await ctx.verify()
    ctx.check()
    if (!ctx.canWrite || ctx.signal.aborted) return
    const now = Date.now()
    const { db, maxAttempts, activeSends } = this.#host
    const remote = this.#host.remote()
    const work = nextRecoveryWork(
      db,
      ctx.space,
      ctx.binding,
      now,
      maxAttempts,
      activeSends,
      remote.isForgotten !== undefined,
    )
    if (work === undefined) return
    const { kind, id, revision } = work

    switch (kind) {
      case 'retain':
        await this.#host.submitRecord(ctx, id, revision)
        return
      case 'verify_record':
      case 'verify_source': {
        const receipt = this.#host.write((inner) =>
          reserveReceiptCheck(
            inner,
            kind,
            ctx.space,
            ctx.binding,
            id,
            revision,
            now,
            maxAttempts,
            backoffMs,
          ),
        )
        if (receipt === undefined) return
        const status = await remote.status(
          this.#host.remoteScope(ctx),
          receipt.source,
          receipt.operationId,
        )
        if (status !== 'unknown') {
          this.#host.write((inner) => {
            if (settleReceiptCheck(inner, receipt, status)) bumpGeneration(inner)
          })
        }
        return
      }
      case 'delete_source':
      case 'forget_record': {
        const claim = this.#host.write((inner) => {
          const op = findRemoteOp(inner, ctx.space, kind, id)
          if (op?.binding !== ctx.binding || op.target_revision !== revision) return undefined
          return claimRemoteOp(inner, op, now, maxAttempts)
        })
        if (claim !== undefined) await this.#runCleanup(ctx, claim)
      }
    }
  }

  async deleteSource(ctx: LegendContext, source: SourceVersion): Promise<CleanupResult> {
    if (!ctx.canWrite) {
      throw new MemoryError('target_denied', 'memory access is read-only', {
        reason: 'read_only',
      })
    }
    ctx.check()
    ctx.signal.throwIfAborted()
    const { state, claim } = this.#host.write((db) => {
      const op = findRemoteOp(db, ctx.space, 'delete_source', source.id)
      if (op === undefined) {
        throw new MemoryError('gone', 'memory source was not found', { reason: 'not_found' })
      }
      if (op.binding !== ctx.binding) {
        throw new MemoryError('target_denied', 'source cleanup belongs to another target binding')
      }
      if (op.target_revision !== source.revision) {
        throw new MemoryError('precondition_failed', 'memory revision is stale', {
          reason: 'stale_version',
        })
      }
      return {
        state: op.state,
        claim: claimRemoteOp(db, op, Date.now(), this.#host.maxAttempts, true),
      }
    })
    if (state === 'deleted') return { status: 'deleted', note: '外部输入来源已删除' }
    if (claim === undefined) {
      return cleanupResult(state === 'failed' ? 'pending' : state, '已有删除尝试尚未完成')
    }
    const result = await this.#runCleanup(ctx, claim)
    await ctx.verify()
    ctx.check()
    return result
  }

  async #runCleanup(ctx: LegendContext, claim: RemoteOpClaim): Promise<CleanupResult> {
    const { maxAttempts } = this.#host
    const metadata = decodeRemoteOpMetadata(claim.metadata)
    const uncertain = claim.kind === 'delete_source' ? 'verify' : 'unknown'
    const verify = claim.state === 'verify' || claim.state === 'unknown'
    const initial = verify ? uncertain : claim.state
    const scope = this.#host.remoteScope(ctx)
    const signal = AbortSignal.any([scope.signal, AbortSignal.timeout(REMOTE_CLAIM_MS)])
    let dispatched = false
    const effectScope: RemoteScope = {
      ...scope,
      signal,
      beforeWrite: () => {
        const marked = this.#host.write((db) => markRemoteOpDispatched(db, claim, Date.now()))
        if (!marked) throw new MemoryError('gone', 'memory cleanup claim is no longer current')
        dispatched = true
      },
    }

    const retry = (state: CleanupState, detail: string, stop = false): CleanupResult => {
      const attempts = stop ? maxAttempts : state === uncertain && !verify ? 1 : claim.attempts
      return this.#settleCleanup(
        claim,
        { state, attempts, nextMs: Date.now() + backoffMs(attempts) },
        cleanupResult(state, detail, attempts >= maxAttempts),
      )
    }
    try {
      await ctx.verify()
      ctx.check()
      signal.throwIfAborted()
    } catch (error) {
      retry(initial, '目标授权或取消状态已改变')
      throw error
    }

    const remote = this.#host.remote()
    const source = { id: claim.target_id, revision: claim.target_revision }
    const reference = metadata.ref
    let checking = verify
    try {
      if (claim.kind === 'delete_source') {
        if (verify) {
          const status = await remote.status(effectScope, source, metadata.operationId)
          if (status !== 'ready' && status !== 'no_facts' && status !== 'failed') {
            return retry('verify', '来源状态仍待核实')
          }
        }
        checking = false
        await remote.deleteSource(effectScope, source)
      } else {
        if (reference === undefined) return retry(initial, '缺少外部记录引用', true)
        if (verify) {
          if (!(await remote.isForgotten?.(effectScope, reference))) {
            return retry('unknown', '外部遗忘结果未知')
          }
        } else {
          checking = false
          await remote.forget(effectScope, reference)
        }
      }
    } catch (error) {
      const kind = errorKindOf(error)
      if (checking)
        return retry(uncertain, kind ?? 'unknown', kind === 'rejected' || kind === 'contract')
      if (!dispatched && (error instanceof MemoryError || signal.aborted) && kind !== 'unknown') {
        return retry(initial, kind ?? 'cancelled')
      }
      const outcome = classifyMutationError(error, dispatched && signal.aborted)
      return retry(
        outcome.state === 'verify' || verify ? uncertain : outcome.state,
        outcome.kind,
        outcome.state === 'failed',
      )
    }
    return this.#settleCleanup(claim, null, {
      status: 'deleted',
      note: claim.kind === 'delete_source' ? '外部输入来源已删除' : '外部遗忘已确认',
    })
  }

  #settleCleanup(
    claim: RemoteOpClaim,
    retry: RemoteOpRetry | null,
    result: CleanupResult,
  ): CleanupResult {
    try {
      if (this.#host.write((db) => settleRemoteOp(db, claim, retry))) return result
    } catch {
      // The pre-dispatch marker is durable even if acknowledging the result fails.
    }
    return cleanupResult('verify', '当前尝试的回执无法确认')
  }
}
