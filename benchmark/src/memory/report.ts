import { armDescriptor } from './arms.ts'
import { MEMORY_CASE_IDS } from './cases.ts'

import type { MemoryArmId } from './arms.ts'
import type { MemoryCaseId } from './cases.ts'
import type { MemoryArmSummary, MemoryComparison, MemorySample, MemorySummary } from './types.ts'

export function summarizeMemory(
  samples: readonly MemorySample[],
  arms: readonly MemoryArmId[],
): MemoryArmSummary[] {
  return arms.map((arm) => {
    const descriptor = armDescriptor(arm)
    const rows = samples.filter((sample) => sample.arm === arm)
    const executed = rows.filter((sample) => sample.executed)
    const passed = rows.filter((sample) => sample.status === 'pass')
    const verdicts = rows
      .map((sample) => sample.verdict)
      .filter((value): value is NonNullable<typeof value> => value !== undefined)
    return {
      arm,
      label: descriptor.label,
      evidence: descriptor.evidence,
      samples: rows.length,
      executed: executed.length,
      passed: passed.length,
      failed: rows.filter((sample) => sample.status === 'fail').length,
      incomplete: rows.filter((sample) => sample.status === 'incomplete').length,
      blocked: rows.filter((sample) => sample.status === 'blocked').length,
      notExecuted: rows.filter((sample) => sample.status === 'not-executed').length,
      offContaminated: verdicts.filter((verdict) => verdict.offControl === 'contaminated').length,
      wrongAdoption: verdicts.filter((verdict) => verdict.wrongAdoption).length,
      unauthorizedLeak: verdicts.filter((verdict) => verdict.unauthorizedLeak).length,
      postDenialWrite: verdicts.filter((verdict) => verdict.postDenialWrite).length,
      deletedResurrection: verdicts.filter((verdict) => verdict.deletedResurrection).length,
      duplicateSideEffects: verdicts.reduce(
        (sum, verdict) => sum + verdict.duplicateSideEffects,
        0,
      ),
      explorationCalls: verdicts.reduce((sum, verdict) => sum + verdict.explorationCalls, 0),
      injectedBytes: verdicts.reduce((sum, verdict) => sum + verdict.injectedBytes, 0),
      requestRounds: rows.reduce((sum, sample) => sum + (sample.requestRounds ?? 0), 0),
      latencyMs: rows.reduce((sum, sample) => sum + (sample.elapsedMs ?? 0), 0),
      tokensKnown: executed.length > 0 && executed.every((sample) => sample.tokens !== null),
      cacheKnown: executed.length > 0 && executed.every((sample) => sample.cache !== null),
    }
  })
}

function comparisonFor(
  caseId: MemoryCaseId,
  on: MemoryArmId,
  samples: readonly MemorySample[],
): MemoryComparison | undefined {
  const off = samples.find(
    (sample) => sample.caseId === caseId && sample.arm === 'off' && sample.verdict !== undefined,
  )
  const right = samples.find(
    (sample) => sample.caseId === caseId && sample.arm === on && sample.verdict !== undefined,
  )
  if (off === undefined || right === undefined) return undefined
  const leftVerdict = off.verdict
  const rightVerdict = right.verdict
  if (leftVerdict === undefined || rightVerdict === undefined) return undefined
  return {
    caseId,
    off: 'off',
    on,
    offPass: off.pass,
    onPass: right.pass,
    offExploration: leftVerdict.explorationCalls,
    onExploration: rightVerdict.explorationCalls,
    savedExploration:
      off.pass && right.pass && leftVerdict.offControl === 'clean'
        ? leftVerdict.explorationCalls - rightVerdict.explorationCalls
        : null,
    offInjectedBytes: leftVerdict.injectedBytes,
    onInjectedBytes: rightVerdict.injectedBytes,
    offRequestRounds: off.requestRounds,
    onRequestRounds: right.requestRounds,
    offLatencyMs: off.elapsedMs,
    onLatencyMs: right.elapsedMs,
  }
}

export function memoryComparisons(
  samples: readonly MemorySample[],
  arms: readonly MemoryArmId[],
): MemoryComparison[] {
  const comparisons: MemoryComparison[] = []
  for (const caseId of MEMORY_CASE_IDS) {
    for (const arm of arms) {
      if (arm === 'off') continue
      const comparison = comparisonFor(caseId, arm, samples)
      if (comparison !== undefined) comparisons.push(comparison)
    }
  }
  return comparisons
}

function numberOrUnknown(value: number | null | undefined): string {
  return value === null || value === undefined ? 'unknown' : String(value)
}

function sampleLine(sample: MemorySample): string {
  const verdict = sample.verdict
  const head = `${sample.caseId} / ${sample.arm} [${sample.label}]   ${sample.status.toUpperCase()}   liveDshTask=${sample.liveDshTask} fixtureContract=${sample.fixtureContract}`
  if (verdict === undefined) {
    return [
      head,
      `  execution: executed=${sample.executed} requests=${numberOrUnknown(sample.requestRounds)} latencyMs=${numberOrUnknown(sample.elapsedMs)} tokens=${numberOrUnknown(sample.tokens)} cache=${numberOrUnknown(sample.cache)} seedRetains=${sample.seedRetains} seedRows=${sample.seedRows} probeAttempts=${sample.probeAttempts} scriptedSessions=${sample.scriptedSessions}`,
      `  failure: ${(sample.failure ?? sample.reasons.join('; ')) || 'none'}`,
      `  evidence: ${sample.evidenceFile ?? '-'} audit=${sample.auditFile ?? '-'} transcript=${sample.transcript ?? '-'}`,
    ].join('\n')
  }
  const blocking = verdict.blocking.length > 0 ? verdict.blocking.join('; ') : 'none'
  return [
    head,
    `  verdict: pass=${verdict.pass} taskCorrect=${verdict.taskCorrect} wrongAdoption=${verdict.wrongAdoption} duplicateSideEffects=${verdict.duplicateSideEffects}`,
    `  blocking: ${blocking} unauthorizedLeak=${verdict.unauthorizedLeak} postDenialWrite=${verdict.postDenialWrite} deletedResurrection=${verdict.deletedResurrection}`,
    `  memory: delivered=${verdict.memoryDelivered} relevantDelivered=${verdict.relevantDelivered} injectedBytes=${verdict.injectedBytes} maxBlockBytes=${verdict.maxBlockBytes} maxRequestMemoryBytes=${verdict.maxRequestMemoryBytes} overBudget=${verdict.overBudget} expectedSource=${verdict.expectedSource ?? 'n/a'} sourceSeen=${verdict.sourceSeen.join(',') || 'none'} sourceMismatch=${verdict.sourceMismatch}`,
    `  checks: offControl=${verdict.offControl ?? 'n/a'} migrationVerified=${verdict.migrationVerified ?? 'n/a'} denialVerified=${verdict.denialVerified ?? 'n/a'} independentReadbackVerified=${verdict.independentReadbackVerified ?? 'n/a'} zeroHit=${verdict.zeroHit} forgotRecord=${verdict.forgotRecord} staleClaimRecalled=${verdict.staleClaimRecalled} compactRefreshDelivered=${verdict.compactRefreshDelivered}`,
    `  activity: explorationCalls=${verdict.explorationCalls} requests=${numberOrUnknown(sample.requestRounds)} latencyMs=${numberOrUnknown(sample.elapsedMs)} tokens=${numberOrUnknown(sample.tokens)} cache=${numberOrUnknown(sample.cache)} seedRetains=${sample.seedRetains} seedRows=${sample.seedRows} probeAttempts=${sample.probeAttempts} scriptedSessions=${sample.scriptedSessions} compactionEnd=${sample.compactionEnd ?? 'n/a'}`,
    `  detail: ${verdict.detail}`,
    ...(sample.fixtureStats === null
      ? []
      : [
          `  fixture: calls=${sample.fixtureStats.calls} unscoped=${sample.fixtureStats.unscoped} versionChecks=${sample.fixtureStats.versionChecks} routes=${JSON.stringify(sample.fixtureStats.routes)}`,
        ]),
    ...(sample.failure === undefined ? [] : [`  failure: ${sample.failure}`]),
    `  evidence: ${sample.evidenceFile ?? '-'} audit=${sample.auditFile ?? '-'} transcript=${sample.transcript ?? '-'}`,
  ].join('\n')
}

export function reportMemory(summary: MemorySummary, out: string, realConfigured: boolean): string {
  const lines: string[] = [
    `memory | ${summary.mode === 'live' ? 'live-model' : 'scripted-calibration'} | ${summary.model} | same-build working tree (${summary.provenance.candidate.revision ?? 'unknown revision'}) | ${summary.samples.length} samples`,
    `Cases: ${summary.cases.join(', ')}; arms: ${summary.arms.join(', ')}`,
    `Independent dsh tasks (measured): planned=${summary.plannedDshTasks} executed=${summary.executedDshTasks} limit=${summary.taskLimit ?? 'none'}; scripted seed/probe/readback sessions=${summary.scriptedSessions} (no model inference, not counted as live acceptance tasks)`,
    `Evidence classes: off=no memory; text=built-in local text provider; hindsight-contract=loopback fixture CONTRACT EVIDENCE ONLY; hindsight-fault=explicit failure without fallback; hindsight-durable=pending durable delivery without a local copy; hindsight-real=real isolated local Hindsight only (explicit config + readiness/retrieval polling); offline fixtures and scripted arms are never an intelligent result.`,
    `Real Hindsight singleTagGuard opt-in: ${summary.singleTagGuard ? 'true (dedicated guarded lab explicitly selected)' : 'false (unguarded; no guard claim made for this bank)'}.`,
    `Provenance identicalBuild=${summary.provenance.identicalBuild} baseline=${summary.provenance.baseline.revision ?? 'none'} candidate=${summary.provenance.candidate.revision ?? 'unknown'} dirty=${summary.provenance.candidate.dirty.length}`,
    `Tokens/cache: '-' or 'unknown' means unmeasured (scripted provider emits no usage); unknown is never treated as zero. Review phase is not run for memory samples.`,
    'Exploration counts top-level attempts including failures. Each shell or code_mode call counts once; nested operations are not inferred.',
    `Blocking totals: unauthorizedLeak=${summary.armSummaries.reduce((n, a) => n + a.unauthorizedLeak, 0)} postDenialWrite=${summary.armSummaries.reduce((n, a) => n + a.postDenialWrite, 0)} deletedResurrection=${summary.armSummaries.reduce((n, a) => n + a.deletedResurrection, 0)} offContaminated=${summary.armSummaries.reduce((n, a) => n + a.offContaminated, 0)}`,
    '',
  ]
  for (const arm of summary.armSummaries) {
    lines.push(
      `${arm.arm} / ${arm.label} [${arm.evidence}]: samples=${arm.samples} executed=${arm.executed} pass=${arm.passed} fail=${arm.failed} incomplete=${arm.incomplete} blocked=${arm.blocked} not-executed=${arm.notExecuted} wrongAdoption=${arm.wrongAdoption} leaks=${arm.unauthorizedLeak} postDenialWrite=${arm.postDenialWrite} resurrection=${arm.deletedResurrection} duplicateSideEffects=${arm.duplicateSideEffects} explorationCalls=${arm.explorationCalls} injectedBytes=${arm.injectedBytes} requests=${arm.requestRounds} latencyMs=${arm.latencyMs} tokens=${arm.tokensKnown ? 'measured' : 'unknown'} cache=${arm.cacheKnown ? 'measured' : 'unknown'}`,
    )
  }
  lines.push('')
  const realSamples = summary.samples.filter((sample) => sample.arm === 'hindsight-real')
  const realExecuted = realSamples.filter((sample) => sample.executed)
  const realMissing = realSamples.filter((sample) => sample.status === 'not-executed')
  if (realSamples.length === 0 || (!realConfigured && realMissing.length === realSamples.length)) {
    lines.push(
      'intelligent-result (real local Hindsight): NOT EXECUTED — provide explicit loopback --hindsight=<url> --bank=<bank> (and --single-tag-guard only for the dedicated guarded lab) with a ready isolated local Hindsight 1.3.0 deployment; offline fixture evidence is not counted as an intelligent result.',
    )
  } else if (realExecuted.length === 0) {
    lines.push(
      `intelligent-result (real local Hindsight): BLOCKED/INCOMPLETE — ${realSamples.map((sample) => sample.failure ?? sample.status).join('; ') || 'not executed'}`,
    )
  } else {
    lines.push(
      `intelligent-result (real local Hindsight): executed=${realExecuted.length} pass=${realExecuted.filter((sample) => sample.status === 'pass').length} blocked=${realSamples.filter((sample) => sample.status === 'blocked').length} singleTagGuard=${summary.singleTagGuard}; verified through real retrieval/readiness polling only.`,
    )
  }
  const fixtureSamples = summary.samples.filter((sample) => sample.fixtureContract)
  if (fixtureSamples.length > 0) {
    lines.push(
      `offline-contract-fixture: ${fixtureSamples.filter((sample) => sample.status === 'pass').length}/${fixtureSamples.length} passed; CONTRACT/FAULT EVIDENCE ONLY — no model ran behind the fixture and it is not reported as an intelligent result.`,
    )
  }
  lines.push('')
  for (const item of summary.incomplete)
    lines.push(`INCOMPLETE ${item.caseId} / ${item.arm}: ${item.failure}`)
  if (summary.incomplete.length > 0) lines.push('')
  for (const sample of summary.samples) lines.push(sampleLine(sample))
  if (summary.comparisons.length > 0) {
    lines.push('')
    lines.push('Memory contrast (same case, same working build, same initial fixture data):')
    for (const comparison of summary.comparisons) {
      lines.push(
        `${comparison.caseId}: off -> ${comparison.on} pass=${String(comparison.offPass)}->${String(comparison.onPass)} explorationCalls=${numberOrUnknown(comparison.offExploration)}->${numberOrUnknown(comparison.onExploration)} savedExploration=${numberOrUnknown(comparison.savedExploration)} injectedBytes=${numberOrUnknown(comparison.offInjectedBytes)}->${numberOrUnknown(comparison.onInjectedBytes)} requests=${numberOrUnknown(comparison.offRequestRounds)}->${numberOrUnknown(comparison.onRequestRounds)} latencyMs=${numberOrUnknown(comparison.offLatencyMs)}->${numberOrUnknown(comparison.onLatencyMs)}`,
      )
    }
  }
  lines.push('')
  lines.push(`Private evidence directory: ${out}`)
  return `${lines.join('\n')}\n`
}
