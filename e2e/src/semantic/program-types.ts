import fs from 'node:fs'
import path from 'node:path'

import type { CallContext } from '../../../packages/arcanist/lib/index.js'

export type ProgramContext = NonNullable<CallContext['program']>

export interface ProgramData {
  readonly status: 'complete' | 'partial' | 'limit'
  readonly value?: unknown
  readonly reason?: string
}

export interface Observed {
  readonly isError: boolean
  readonly value: unknown
  readonly program?: ProgramData
  readonly text?: string
}

export interface ProgramResult {
  readonly value: unknown
  readonly program?: unknown
  readonly text?: string
  readonly isError?: boolean
}

export interface Outcome {
  readonly location: { readonly path: string; readonly line: number; readonly column: number }
  readonly read: Observed
  readonly owner: Observed
}

export interface LosslessObservation {
  readonly path: string
  readonly read: Observed
  readonly disk: string | null
}

export interface BindingObservation {
  readonly node: string
  readonly method: string
  readonly agent?: string
  readonly binding: {
    readonly node_id: string
    readonly workspace?: string
    readonly registration?: string
  }
}

export interface BindingEvidence {
  readonly entries: readonly BindingObservation[]
  readonly nodeIds: Readonly<Record<string, string | undefined>>
}

export interface BudgetKeyView {
  readonly running: number
  readonly peak: number
  readonly calls: number
  readonly bytes: number
  readonly cancelled: number
}

export interface BudgetSnapshotView {
  readonly closed: boolean
  readonly aborted: boolean
  readonly timedOut: boolean
  readonly calls: number
  readonly completed: number
  readonly running: number
  readonly queued: number
  readonly queuedPeak: number
  readonly queuedTotal: number
  readonly rejected: number
  readonly cancelled: number
  readonly cancelledQueued: number
  readonly cancelledDispatched: number
  readonly bytes: number
  readonly reservedBytes: number
  readonly maxCalls: number
  readonly maxBytes: number
  readonly agents: Readonly<Record<string, BudgetKeyView>>
  readonly nodes: Readonly<Record<string, BudgetKeyView>>
  readonly services: Readonly<Record<string, BudgetKeyView>>
}

export interface BudgetEvidence {
  readonly shared: BudgetSnapshotView
  readonly maxCalls: {
    readonly first: Observed
    readonly second: Observed
    readonly third: Observed
    readonly snapshot: BudgetSnapshotView
  }
  readonly bytes: {
    readonly first: Observed
    readonly second: Observed
    readonly write: Observed
    readonly ordinaryWrite: Observed
    readonly diskAfterWrite: string | null
    readonly snapshot: BudgetSnapshotView
  }
}

export interface ProgramEvidence {
  readonly budget: number
  readonly budgetRun: BudgetEvidence
  readonly bindings: BindingEvidence
  readonly drift: {
    readonly leftRead: Observed
    readonly rightRead: Observed
    readonly initialWrite: Observed
    readonly diskInitial: string | null
    readonly outRead: Observed
    readonly mutatedRight: Observed
    readonly mutatedRightWrite: Observed
    readonly secondLeftRead: Observed
    readonly secondRightRead: Observed
    readonly editedWrite: Observed
    readonly diskEdited: string | null
    readonly staleWrite: Observed
    readonly diskAfterStale: string | null
    readonly emptyLeftRead: Observed
    readonly emptyRightRead: Observed
    readonly emptyWrite: Observed
    readonly diskEmpty: string | null
    readonly diskAlphaRightDecoy: string | null
    readonly diskBetaLeftDecoy: string | null
    readonly diskAlphaEmptyDecoy: string | null
    readonly diskBetaEmptyDecoy: string | null
  }
  readonly impact: {
    readonly diagnostics: Observed
    readonly references: Observed
    readonly referencesDelta: number
    readonly symbols: Observed
    readonly symbolsDelta: number
    readonly workspaceSymbols: Observed
    readonly workspaceSymbolsDelta: number
    readonly limitReferences: Observed
    readonly slowDiagnostics: Observed
    readonly outcomes: readonly Outcome[]
    readonly submissionIds: readonly string[]
    readonly completionIds: readonly string[]
    readonly batchId: string
    readonly ownerLoopDelta: number
    readonly betaOwner: Observed
    readonly betaRead: Observed
    readonly businessError: Observed
    readonly large: Observed
    readonly limitMcp: Observed
    readonly normalMcp: Observed
    readonly invisibleDenied: Observed
    readonly invisibleMcpBefore: number
    readonly invisibleMcpAfter: number
    readonly revokedRead: Observed
    readonly revokedMcp: Observed
    readonly betaMcpBeforeRevoke: number
    readonly betaMcpAfterRevoke: number
  }
  readonly b2: {
    readonly shell: {
      readonly success: Observed
      readonly nonzero: Observed
      readonly sideEffect: Observed
      readonly sideEffectDisk: string | null
      readonly limit: Observed
      readonly background: Observed
      readonly nonUtf8: Observed
    }
    readonly mcp: {
      readonly owner: Observed
      readonly businessError: Observed
      readonly large: Observed
      readonly largeTraceCalls: number
      readonly limit: Observed
      readonly normal: Observed
      readonly normalProgram: boolean
    }
  }
  readonly b3: {
    readonly lossless: readonly LosslessObservation[]
    readonly limitOnlyRead: Observed
    readonly limitOnlyWrite: Observed
    readonly diskAfterLimitOnlyWrite: string | null
    readonly sameName: {
      readonly alphaA: Observed
      readonly alphaB: Observed
      readonly betaA: Observed
      readonly diskAlphaA: string | null
      readonly diskAlphaB: string | null
      readonly diskBetaA: string | null
    }
    readonly list: Observed
    readonly glob: Observed
    readonly grepContent: Observed
    readonly grepCount: Observed
    readonly grepEmpty: Observed
    readonly grepPartial: Observed
    readonly grepLimit: Observed
    readonly guarded: {
      readonly create: Observed
      readonly diskCreate: string | null
      readonly createExisting: Observed
      readonly diskAfterExisting: string | null
      readonly readCreated: Observed
      readonly edit: Observed
      readonly diskEdit: string | null
      readonly staleEdit: Observed
      readonly diskAfterStaleEdit: string | null
      readonly rereadCreated: Observed
      readonly staleAfterReread: Observed
      readonly diskAfterStaleReread: string | null
      readonly omittedVersion: Observed
      readonly diskAfterOmitted: string | null
      readonly crossAgent: Observed
      readonly diskAfterCrossAgent: string | null
      readonly ownReadAfterCross: Observed
      readonly ownWriteAfterCross: Observed
      readonly diskAfterOwnWrite: string | null
      readonly crossTarget: Observed
      readonly diskBetaBefore: string | null
      readonly diskBetaAfter: string | null
      readonly deleteWithoutVersion: Observed
      readonly diskAfterDeleteExists: boolean
      readonly writeAfterDelete: Observed
      readonly diskAfterDeleteWriteExists: boolean
      readonly readFailure: Observed
      readonly corruptNullWrite: Observed
      readonly corruptVersionWrite: Observed
      readonly diskBinaryAfter: string
      readonly outOfBoundsRead: Observed
      readonly outOfBoundsWrite: Observed
      readonly escapeExists: boolean
      readonly searchProofWrite: Observed
      readonly diskAfterSearchProof: string | null
    }
    readonly syncs: {
      readonly readsBefore: number
      readonly readsAfter: number
      readonly writeAfter: number
      readonly writeReceipts: unknown
      readonly writeDelta: number
    }
  }
  readonly traces: {
    readonly alphaLsp: readonly Record<string, unknown>[]
    readonly alphaMcp: readonly Record<string, unknown>[]
    readonly betaMcp: readonly Record<string, unknown>[]
    readonly slowLsp: readonly Record<string, unknown>[]
    readonly invisibleMcp: readonly Record<string, unknown>[]
  }
}

export interface ProgramTraces {
  readonly alphaLsp: string
  readonly alphaMcp: string
  readonly betaLsp: string
  readonly betaMcp: string
  readonly slowLsp: string
  readonly invisibleMcp: string
}

export interface ProgramExerciseInput {
  readonly roots: { readonly alpha: string; readonly beta: string }
  readonly traces: ProgramTraces
  readonly call: (
    agent: string,
    tool: string,
    args: Record<string, unknown>,
    program?: ProgramContext,
  ) => Promise<ProgramResult>
  readonly revokeBeta: () => Promise<void>
  readonly bindingEvidence: () => BindingEvidence
}

export function observed(produced: ProgramResult): Observed {
  const candidate = produced.program
  const record =
    typeof candidate === 'object' && candidate !== null && !Array.isArray(candidate)
      ? (candidate as Record<string, unknown>)
      : undefined
  const status = record?.['status']
  const program: ProgramData | undefined =
    status === 'complete' || status === 'partial' || status === 'limit'
      ? {
          status: status,
          ...(record !== undefined && Object.hasOwn(record, 'value')
            ? { value: record['value'] }
            : {}),
          ...(typeof record?.['reason'] === 'string' ? { reason: record['reason'] } : {}),
        }
      : undefined
  return {
    isError: produced.isError === true,
    value: produced.value,
    ...(program === undefined ? {} : { program }),
    ...(produced.text === undefined ? {} : { text: produced.text }),
  }
}

export function recordOf(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

export function arrayOf(value: unknown): readonly unknown[] {
  return Array.isArray(value) ? value : []
}

export function trace(file: string): readonly Record<string, unknown>[] {
  if (!fs.existsSync(file)) return []
  const rows: Record<string, unknown>[] = []
  for (const raw of fs.readFileSync(file, 'utf8').split('\n')) {
    if (raw.trim().length === 0) continue
    try {
      const parsed: unknown = JSON.parse(raw)
      const row = recordOf(parsed)
      if (row !== undefined) rows.push(row)
    } catch {
      // Malformed fixture lines are not part of the structural trace evidence.
    }
  }
  return rows
}

export function diskText(root: string, relative: string): string | null {
  const file = path.join(root, relative)
  if (!fs.existsSync(file)) return null
  return fs.readFileSync(file, 'utf8')
}

export function diskExists(root: string, relative: string): boolean {
  return fs.existsSync(path.join(root, relative))
}

export function lineContentOf(fileText: string, lineNumber: number): string {
  const raw = fileText.split('\n')[lineNumber - 1]
  if (raw === undefined) throw new Error(`missing line ${lineNumber}`)
  return raw.endsWith('\r') ? raw.slice(0, -1) : raw
}
