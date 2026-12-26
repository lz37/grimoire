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

function receiptOf(row: ToolRow): Receipt | undefined {
  const values = jsonLines(row.result)
  const receipt = values.find(
    (value) =>
      typeof value.source === 'string' &&
      typeof value.status === 'string' &&
      typeof value.id === 'string' &&
      typeof value.revision === 'string',
  )
  if (receipt === undefined) return undefined
  return {
    source: receipt.source as string,
    status: receipt.status as string,
    id: receipt.id as string,
    revision: receipt.revision as string,
  }
}

/**
 * Validate every scripted seed retain receipt against the arm's expected mode:
 * local saved, dual pending_sync under the 503 fault, or external accepted with
 * document/source identity. A completed SDK tool row alone is not enough.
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
    } else if (arm === 'fallback') {
      if (receipt.source !== 'local' || receipt.status !== 'pending_sync')
        return {
          ok: false,
          sources,
          detail: `fallback seed receipt was ${receipt.source}/${receipt.status}, expected local/pending_sync under the 503 fault`,
        }
    } else if (arm === 'hindsight-contract' || arm === 'hindsight-real') {
      if (receipt.source !== 'hindsight' || receipt.status !== 'accepted')
        return {
          ok: false,
          sources,
          detail: `external seed receipt was ${receipt.source}/${receipt.status}, expected hindsight/accepted`,
        }
      sources.set(receipt.id, receipt.revision)
    } else if (receipt.source !== 'hindsight' || receipt.status !== 'accepted') {
      return {
        ok: false,
        sources,
        detail: `strict external seed receipt was ${receipt.source}/${receipt.status}, expected hindsight/accepted`,
      }
    }
  }
  return { ok: true, sources }
}

/**
 * A real/contract readiness probe must prove a Hindsight-sourced recall of the
 * seeded fact, never a local fallback copy that happens to contain the marker.
 * Where the product exposes source identity, it must match a seed receipt.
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
