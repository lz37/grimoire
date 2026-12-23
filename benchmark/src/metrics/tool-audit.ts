import { toolLabel } from '../trace/rows.ts'

import type { ProviderSurface, ToolAudit } from 'e2e/harness/events'

type ResultEntry = ToolAudit['resultEntry']

export interface DefinitionSummary {
  readonly known: boolean
  readonly count: number | null
  readonly bytes: number | null
  readonly names: string[]
  readonly resultEntry: ResultEntry | 'unknown'
  readonly audit: ToolAudit | null
  readonly reason: string | null
}

export function summarizeDefinitions(
  surface: readonly ProviderSurface[] | undefined,
  tools: ToolAudit | undefined,
): DefinitionSummary {
  const known = surface !== undefined || tools !== undefined
  if (!known) {
    return {
      known: false,
      count: null,
      bytes: null,
      names: [],
      resultEntry: 'unknown',
      audit: null,
      reason: 'provider tool definitions were not captured',
    }
  }
  const rawNames = surface?.map((item) => item.name) ?? []
  const fromNames: ResultEntry = rawNames.some(
    (name) => name === 'result_read' || name === 'result_ls',
  )
    ? 'legacy'
    : rawNames.includes('read')
      ? 'read'
      : 'none'
  const names = [...new Set(rawNames.map(toolLabel))].toSorted()
  return {
    known: true,
    count: surface?.length ?? tools?.toolCount ?? null,
    bytes: surface === undefined ? null : surface.reduce((total, item) => total + item.bytes, 0),
    names,
    resultEntry: tools?.resultEntry ?? fromNames,
    audit: tools ?? null,
    reason: surface === undefined ? 'tool surface bytes were not captured' : null,
  }
}
