import { createSharedBudget, runBudgetDenials } from './program-budget.ts'
import { runDriftExercise } from './program-drift.ts'
import { runFilesExercise } from './program-files.ts'
import { PROGRAM_BYTES } from './program-fixtures.ts'
import { runGuardedExercise } from './program-guarded.ts'
import { runImpactExercise } from './program-impact.ts'
import { runShellExercise } from './program-shell.ts'
import { observed, trace } from './program-types.ts'

import type { ProgramContext, ProgramEvidence, ProgramExerciseInput } from './program-types.ts'

export { observed } from './program-types.ts'
export type {
  BindingEvidence,
  BindingObservation,
  BudgetEvidence,
  BudgetKeyView,
  BudgetSnapshotView,
  LosslessObservation,
  Observed,
  Outcome,
  ProgramContext,
  ProgramData,
  ProgramEvidence,
  ProgramResult,
} from './program-types.ts'

/** Run the trusted two-workspace program exercise beside the L3 facts rehearsal. */
export async function runProgramExercise(input: ProgramExerciseInput): Promise<ProgramEvidence> {
  const { traces, call, revokeBeta } = input
  const sharedBudget = createSharedBudget()
  const programCall = (
    tool: string,
    args: Record<string, unknown>,
    program: ProgramContext = { maxBytes: PROGRAM_BYTES },
  ) =>
    call('program', tool, args, {
      ...program,
      budget: program.budget ?? sharedBudget,
    })
  const setupCall = (tool: string, args: Record<string, unknown>) => call('setup', tool, args)
  const semanticCall = (
    tool: string,
    args: Record<string, unknown>,
    program: ProgramContext = { maxBytes: PROGRAM_BYTES },
  ) => call('semantic', tool, args, program)

  const alphaStart = trace(traces.alphaLsp).length
  const alphaMcpStart = trace(traces.alphaMcp).length
  const betaMcpStart = trace(traces.betaMcp).length
  const slowLspStart = trace(traces.slowLsp).length
  const invisibleMcpStart = trace(traces.invisibleMcp).length

  const drift = await runDriftExercise({
    roots: input.roots,
    programCall,
    setupCall,
  })
  const impactResult = await runImpactExercise({
    roots: input.roots,
    traces,
    programCall,
    call,
    semanticCall,
  })
  const shell = await runShellExercise({ root: input.roots.alpha, programCall })
  const files = await runFilesExercise({
    roots: input.roots,
    traces,
    programCall,
  })
  const guarded = await runGuardedExercise({
    roots: input.roots,
    programCall,
    setupCall,
    call,
  })

  // Denied/revoked paths stay after all permitted work; no downstream arrival.
  const invisibleMcpBefore = trace(traces.invisibleMcp).length
  const invisibleDenied = observed(
    await programCall('read', { target: 'ws:invisible-b', path: 'src/registry.mjs' }),
  )
  const invisibleMcpAfter = trace(traces.invisibleMcp).length
  const probeLocation = impactResult.impact.outcomes[0]?.location
  const probeContent = probeLocation
    ? (String(impactResult.impact.outcomes[0]?.read.program?.value).split('\n')[
        probeLocation.line - 1
      ] ?? '')
    : ''
  const betaMcpBeforeRevoke = trace(traces.betaMcp).length
  await revokeBeta()
  const revokedRead = observed(
    await programCall('read', { target: 'ws:beta', path: 'alias-a/same.mjs' }),
  )
  const revokedMcp = observed(
    await programCall('mcp_tool_call', {
      target: 'ws:beta',
      server: 'owner',
      tool: 'owner',
      arguments: { text: probeContent },
      timeout_ms: 5_000,
    }),
  )
  const betaMcpAfterRevoke = trace(traces.betaMcp).length

  const sharedSnapshot = sharedBudget.snapshot()
  const denials = await runBudgetDenials(call, input.roots.alpha)
  const impact: ProgramEvidence['impact'] = {
    ...impactResult.impact,
    invisibleDenied,
    invisibleMcpBefore,
    invisibleMcpAfter,
    revokedRead,
    revokedMcp,
    betaMcpBeforeRevoke,
    betaMcpAfterRevoke,
  }
  return {
    budget: PROGRAM_BYTES,
    budgetRun: { shared: sharedSnapshot, ...denials },
    bindings: input.bindingEvidence(),
    drift,
    impact,
    b2: { shell, mcp: impactResult.mcp },
    b3: { ...files, guarded },
    traces: {
      alphaLsp: trace(traces.alphaLsp).slice(alphaStart),
      alphaMcp: trace(traces.alphaMcp).slice(alphaMcpStart),
      betaMcp: trace(traces.betaMcp).slice(betaMcpStart),
      slowLsp: trace(traces.slowLsp).slice(slowLspStart),
      invisibleMcp: trace(traces.invisibleMcp).slice(invisibleMcpStart),
    },
  }
}
