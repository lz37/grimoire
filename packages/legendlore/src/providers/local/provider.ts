import { MemoryError } from '#legendlore/common/errors'
import { memorySpace, memoryTags } from '#legendlore/common/spaces'
import { LocalRecords } from '#legendlore/providers/local/records'

import type { MemoryItem, MemoryResult } from '#legendlore/common/memory'
import type { Action, MemoryProvider } from '#legendlore/common/provider'
import type { LegendContext } from '#legendlore/common/types'
import type { Ledger } from '#legendlore/ledger/ledger'

/** The standalone plain-text provider. */
export class LocalProvider implements MemoryProvider {
  readonly ledger: Ledger
  readonly #records: LocalRecords

  constructor(ledger: Ledger) {
    this.ledger = ledger
    this.#records = new LocalRecords(ledger.db)
  }

  recall(ctx: LegendContext, query: string | undefined, limit: number): MemoryResult {
    const space = memorySpace(memoryTags(ctx.space))
    const match = ctx.match ?? 'any'
    const items = Array.from(
      this.#records.recall(ctx.space, match, query, limit),
      (row): MemoryItem => {
        const item: MemoryItem = {
          id: row.id,
          revision: row.revision,
          kind: 'record',
          text: row.text,
          time: row.time,
          actions:
            ctx.canWrite && row.space === space ? ['memory_edit', 'forget', 'memory_delete'] : [],
        }
        if (ctx.nodeId !== undefined && row.node_id !== null && row.node_id !== ctx.nodeId) {
          item.differentEnvironment = true
        }
        return item
      },
    )
    return { source: 'local', items }
  }

  retain(ctx: LegendContext, request: Action<'retain'>): MemoryResult {
    const { id, revision } = this.#records.retain(ctx, request.text)
    return { source: 'local', id, revision, status: 'saved' }
  }

  edit(ctx: LegendContext, request: Action<'memory_edit'>): MemoryResult {
    const { id } = request
    const revision = this.#records.edit(ctx, id, request.revision, request.text)
    return { source: 'local', id, revision, status: 'edited' }
  }

  forget(ctx: LegendContext, request: Action<'forget'>): MemoryResult {
    const { id, revision } = request
    this.#records.forget(ctx, id, revision)
    return { source: 'local', id, revision, status: 'forgotten' }
  }

  delete(ctx: LegendContext, request: Action<'memory_delete'>): MemoryResult {
    if (request.scope === 'source') {
      throw new MemoryError('scope_invalid', 'Local memory supports record deletion only')
    }
    const { id, revision } = request
    this.#records.delete(ctx, id, revision)
    return { source: 'local', id, revision, status: 'deleted' }
  }
}
