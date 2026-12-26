import type { ToolRow } from 'e2e/harness/events'

import type { MemoryArmId } from './arms.ts'
import type { MemoryCaseId } from './cases.ts'
import type { MemoryVerdict } from './grade.ts'

export type MemorySampleStatus = 'pass' | 'fail' | 'incomplete' | 'blocked' | 'not-executed'

interface MemoryReadback {
  readonly ok: boolean
  readonly rows: readonly ToolRow[]
}

/** Separate scripted sessions, never measured turns or model-supplied confirmations. */
export interface MemoryReadbacks {
  readonly isolation?: MemoryReadback
  readonly forgotten?: MemoryReadback & { readonly outage: boolean }
}

export interface MemoryFixtureSummary {
  readonly calls: number
  readonly routes: Readonly<Record<string, number>>
  readonly unscoped: number
  readonly versionChecks: number
}

export interface MemorySample {
  readonly task: 'memory'
  readonly caseId: MemoryCaseId
  readonly arm: MemoryArmId
  readonly variant: string
  readonly label: string
  readonly evidence: string
  readonly mode: 'smoke' | 'live'
  readonly status: MemorySampleStatus
  readonly pass: boolean
  readonly liveDshTask: boolean
  readonly executed: boolean
  readonly fixtureContract: boolean
  readonly verdict?: MemoryVerdict
  readonly failure?: string
  readonly reasons: readonly string[]
  readonly elapsedMs: number | null
  readonly requestRounds: number | null
  readonly tokens: number | null
  readonly cache: number | null
  readonly output: number | null
  readonly seedRetains: number
  readonly seedRows: number
  readonly probeAttempts: number
  readonly scriptedSessions: number
  readonly compactionEnd: boolean | null
  readonly fixtureStats: MemoryFixtureSummary | null
  readonly transcript: string | null
  readonly auditFile: string | null
  readonly evidenceFile: string | null
}

export interface MemoryArmSummary {
  readonly arm: MemoryArmId
  readonly label: string
  readonly evidence: string
  readonly samples: number
  readonly executed: number
  readonly passed: number
  readonly failed: number
  readonly incomplete: number
  readonly blocked: number
  readonly notExecuted: number
  readonly offContaminated: number
  readonly wrongAdoption: number
  readonly unauthorizedLeak: number
  readonly postDenialWrite: number
  readonly deletedResurrection: number
  readonly duplicateSideEffects: number
  readonly explorationCalls: number
  readonly injectedBytes: number
  readonly requestRounds: number
  readonly latencyMs: number
  readonly tokensKnown: boolean
  readonly cacheKnown: boolean
}

export interface MemoryComparison {
  readonly caseId: MemoryCaseId
  readonly off: MemoryArmId
  readonly on: MemoryArmId
  readonly offPass: boolean | null
  readonly onPass: boolean | null
  readonly offExploration: number | null
  readonly onExploration: number | null
  readonly savedExploration: number | null
  readonly offInjectedBytes: number | null
  readonly onInjectedBytes: number | null
  readonly offRequestRounds: number | null
  readonly onRequestRounds: number | null
  readonly offLatencyMs: number | null
  readonly onLatencyMs: number | null
}

export interface MemorySummary {
  readonly runId: string
  readonly entry: 'memory'
  readonly mode: 'smoke' | 'live'
  readonly model: string
  readonly provenance: {
    readonly identicalBuild: boolean
    readonly baseline: { readonly revision: string | null }
    readonly candidate: {
      readonly revision: string | null
      readonly dirty: readonly string[]
    }
  }
  readonly cases: readonly MemoryCaseId[]
  readonly arms: readonly MemoryArmId[]
  readonly taskLimit: number | undefined
  readonly plannedDshTasks: number
  readonly executedDshTasks: number
  readonly notExecutedArms: readonly MemoryArmId[]
  readonly scriptedSessions: number
  readonly realHindsightConfigured: boolean
  readonly singleTagGuard: boolean
  readonly fixtureEvidenceOnly: boolean
  readonly armSummaries: readonly MemoryArmSummary[]
  readonly comparisons: readonly MemoryComparison[]
  readonly samples: readonly MemorySample[]
  readonly incomplete: readonly {
    readonly caseId: string
    readonly arm: string
    readonly failure: string
  }[]
}
