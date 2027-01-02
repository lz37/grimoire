import { sdk } from '@vectorize-io/hindsight-client'

import {
  listedFact,
  page,
  sameProvenance,
  sameSource,
} from '#legendlore/providers/hindsight/provenance'

import type { ListMemoryUnitsResponse } from '@vectorize-io/hindsight-client'

import type { SourceVersion } from '#legendlore/common/remote'
import type { BankSession } from '#legendlore/providers/hindsight/bank'
import type { TagScope } from '#legendlore/providers/hindsight/policy'
import type { ListedFact } from '#legendlore/providers/hindsight/provenance'

export const PAGE_SIZE = 100

export async function* memoryPages(
  call: BankSession,
  limit: number | (() => number),
  {
    filter = call.selection,
    documentId,
    state = 'valid',
  }: {
    filter?: TagScope
    documentId?: string
    state?: 'valid' | 'invalidated'
  } = {},
): AsyncGenerator<ListMemoryUnitsResponse> {
  for (let offset = 0; ;) {
    const size = typeof limit === 'function' ? limit() : limit
    // oxlint-disable-next-line no-await-in-loop -- Advance by the actual page length, even on a short page.
    const { data } = await sdk.listMemories({
      ...call.read,
      path: call.path,
      query: {
        ...filter,
        limit: size,
        offset,
        state,
        time_field: 'created_at',
        document_id: documentId,
      },
    })
    const parsed = page(data, size, offset)
    yield parsed
    offset += parsed.items.length
    if (offset >= parsed.total) return
  }
}

/** A document filter is not authority: verify exact scope and source on the returned units. */
export async function documentFacts(
  call: BankSession,
  filter: TagScope,
  source: SourceVersion,
): Promise<Map<string, ListedFact> | undefined> {
  const rows = new Map<string, ListedFact>()
  let expectedTotal: number | undefined
  for await (const { items, total } of memoryPages(call, PAGE_SIZE, {
    filter,
    documentId: source.id,
  })) {
    expectedTotal ??= total
    if (total !== expectedTotal) return undefined
    for (const entry of items) {
      const row = listedFact(entry, filter, call.domain)
      if (
        row === undefined ||
        !sameSource(row.source, source) ||
        !sameProvenance(row.source, source) ||
        rows.has(row.id)
      )
        return undefined
      rows.set(row.id, row)
    }
  }
  return rows.size === expectedTotal ? rows : undefined
}
