import { jsonLines } from './json-lines.ts'

import type { ToolRow } from 'e2e/harness/events'

import type { MemoryArmId } from './arms.ts'

export interface SeedEvidence {
  readonly ok: boolean
  readonly sources: ReadonlyMap<string, string>
  readonly detail?: string
}

interface Receipt {
  readonly source: string
  readonly status: string
  readonly id: string
  readonly revision: string
}

const EXPLICIT_FAILURE = /upstream_error|memory_unavailable|memory service is unavailable/iu

function receiptOf(row: ToolRow): Receipt | undefined {
  return jsonLines(row.result).find(
    (value): value is Record<string, unknown> & Receipt =>
      typeof value.source === 'string' &&
      typeof value.status === 'string' &&
      typeof value.id === 'string' &&
      typeof value.revision === 'string',
  )
}

function failed(row: ToolRow): boolean {
  return (
    row.status === 'error' ||
    row.status !== 'completed' ||
    EXPLICIT_FAILURE.test(row.result.trimStart())
  )
}

/**
 * Validate every scripted seed retain against the arm's expected boundary:
 * local saved, pending durable admission, external accepted with source
 * identity, or an explicit failure with no local fallback copy. A completed
 * SDK tool row alone is not enough.
 */
export function validateSeedReceipts(
  rows: readonly ToolRow[],
  arm: MemoryArmId,
  expectedRetains: number,
): SeedEvidence {
  const retains = rows.filter((row) => row.tool === 'retain')
  if (retains.length !== expectedRetains)
    return {
      ok: false,
      sources: new Map(),
      detail: `expected ${expectedRetains} seed retains, observed ${retains.length}`,
    }
  const sources = new Map<string, string>()
  for (const row of retains) {
    if (arm === 'hindsight-fault') {
      if (!failed(row) || !EXPLICIT_FAILURE.test(row.result))
        return {
          ok: false,
          sources,
          detail: `fault seed retain did not fail explicitly: ${row.status} ${row.result.slice(0, 120)}`,
        }
      if (
        /"source":"(?:local|hindsight)"|"status":"(?:saved|accepted|pending_sync|pending_verify)"/u.test(
          row.result,
        )
      )
        return {
          ok: false,
          sources,
          detail: `fault seed retain reported a stored or deferred receipt: ${row.result.slice(0, 120)}`,
        }
      continue
    }
    if (row.status !== 'completed')
      return { ok: false, sources, detail: 'seed retain tool result was not completed' }
    const receipt = receiptOf(row)
    if (receipt === undefined)
      return { ok: false, sources, detail: 'seed retain receipt was not parseable' }
    if (arm === 'off' || arm === 'text') {
      if (receipt.source !== 'local' || receipt.status !== 'saved')
        return {
          ok: false,
          sources,
          detail: `local seed receipt was ${receipt.source}/${receipt.status}, expected local/saved`,
        }
    } else if (arm === 'hindsight-durable') {
      if (receipt.source !== 'hindsight' || receipt.status !== 'pending_sync')
        return {
          ok: false,
          sources,
          detail: `durable seed receipt was ${receipt.source}/${receipt.status}, expected hindsight/pending_sync`,
        }
    } else if (receipt.source !== 'hindsight' || receipt.status !== 'accepted') {
      return {
        ok: false,
        sources,
        detail: `external seed receipt was ${receipt.source}/${receipt.status}, expected hindsight/accepted`,
      }
    } else {
      sources.set(receipt.id, receipt.revision)
    }
  }
  return { ok: true, sources }
}

/**
 * A real/contract readiness probe must prove a Hindsight-sourced recall of the
 * seeded fact. Where the product exposes source identity, it must match a seed
 * receipt.
 */
export function probeRecallMatches(
  rows: readonly ToolRow[],
  marker: string,
  seedSources: ReadonlyMap<string, string>,
): boolean {
  for (const row of rows) {
    if (row.tool !== 'recall' || row.status !== 'completed') continue
    const values = jsonLines(row.result)
    const receipt = values.find(
      (value) => typeof value.source === 'string' && typeof value.id !== 'string',
    )
    if (receipt?.source !== 'hindsight') continue
    for (const item of values) {
      if (typeof item.id !== 'string' || typeof item.text !== 'string') continue
      if (!item.text.includes(marker)) continue
      const sourceId = typeof item.sourceId === 'string' ? item.sourceId : undefined
      const sourceRevision =
        typeof item.sourceRevision === 'string' ? item.sourceRevision : undefined
      if (sourceId !== undefined) {
        const expected = seedSources.get(sourceId)
        if (expected === undefined) continue
        if (sourceRevision !== undefined && sourceRevision !== expected) continue
      }
      return true
    }
  }
  return false
}
