import type { BenchmarkEntry } from '../runtime/config.ts'
import type { SolveTotals } from '../trace/inference.ts'

import type { AttemptSample, TurnDiagnosis } from './attempt.ts'
import type { Provenance } from './provenance.ts'

export interface IncompleteSample {
  readonly task: string
  readonly variant: string
  readonly failure: string
  readonly artifacts: string[]
  readonly solve?: {
    readonly pass?: boolean
    readonly diagnosis: { readonly category: string | null }
  }
}

function delta(x: unknown, y: unknown) {
  return typeof x === 'number' && typeof y === 'number' ? y - x : 'unknown'
}

function turnDetails(turn: TurnDiagnosis) {
  const notes = [`end=${turn.reason ?? 'unknown'}`, `failure=${turn.category ?? 'none'}`]
  if (turn.sdkFailure)
    notes.push(`SDK=${turn.sdkFailure.code} status=${turn.sdkFailure.status ?? '-'}`)
  for (const item of turn.attempts ?? [])
    notes.push(`attempt step=${item.step ?? '-'} ${item.finish} ${item.failure?.code ?? '-'}`)
  for (const response of turn.responses ?? []) {
    if (!response.failure && response !== turn.responses?.at(-1)) continue
    notes.push(
      `request=${response.index ?? '-'} HTTP=${response.httpStatus ?? '-'} stop=${response.stopReason ?? '-'} message_stop=${response.messageStop ?? '-'} response=${response.failure ?? 'complete'}${response.errorType ? ' ' + response.errorType : ''} incompleteTools=${response.incompleteTools}`,
    )
  }
  for (const { index, tool, ...detail } of turn.toolFailures)
    notes.push(`row=${index} ${tool} ${JSON.stringify(detail)}`)
  return notes.join('; ')
}

export function reportText(input: {
  readonly rows: readonly AttemptSample[]
  readonly seed: number | null
  readonly totals: SolveTotals
  readonly incomplete: readonly IncompleteSample[]
  readonly live: boolean
  readonly model: string
  readonly provenance: Provenance
  readonly entry?: BenchmarkEntry
}): string {
  const { rows, seed, totals, incomplete, live, model, provenance } = input
  const entry = input.entry ?? 'baseline'
  const header = [
    `${entry} | ${live ? 'live-model' : 'scripted-calibration'} | ${model} | ${provenance.baseline.revision ?? 'unknown baseline'} vs working build (${provenance.candidate.revision ?? 'unknown revision'}) | ${rows.length} samples`,
    ...Object.entries(totals).map(
      ([variant, total]) =>
        `Raw solve ${variant}: ${total.passed}/${total.attempted} (including ${total.incomplete} incomplete); failures by observed boundary: ${JSON.stringify(total.failedBy)}`,
    ),
    `Build hashes identical: ${provenance.identicalBuild}; ${entry === 'paired' ? 'same-build paired entry (direct vs code-mode / command bridge); ' : ''}baseline=${JSON.stringify(provenance.baseline)}; candidate=${JSON.stringify(provenance.candidate)}`,
    `Seed: ${seed ?? 'n/a'}. Solve elapsed includes dsh startup. Review is separate. Tokens include cache reads; - means unmeasured. maxTokens is the configured output cap per response, not usage.`,
  ]
  const lines = [
    ...header,
    ...incomplete.map(
      (r) =>
        'INCOMPLETE ' +
        r.task +
        ' / ' +
        r.variant +
        ': ' +
        r.failure +
        ' (' +
        r.artifacts.join(', ') +
        ')',
    ),
  ]
  for (const r of rows) {
    const { solve, review } = r.metrics
    const targets = r.targets.map((target) => `${target.node}:${target.path}`).join(', ')
    const verdict = r.verdict
    const bytes = solve.bytes
    const bytesLine = bytes.known
      ? `fullRequest=${bytes.fullRequest} toolDefinitions=${bytes.toolDefinitions} firstAppendedResult=${bytes.firstAppendedResult} appendedResults=${bytes.appendedResults} retransmittedHistory=${bytes.retransmittedHistory} retransmittedResults=${bytes.retransmittedResults} dedupKey=${bytes.dedupKey ?? '-'}`
      : `unknown (${bytes.reason})`
    const overlap = solve.overlap
    const overlapLine = overlap.known
      ? `pairs=${overlap.pairs} maxConcurrent=${overlap.maxConcurrent} any=${overlap.any} scope=${overlap.scope}`
      : `unknown (SDK intervals unavailable); remote execution: unknown (${overlap.remoteExecution.reason})`
    const reads = solve.calls.reads
    const args = solve.arguments
    const recovery = solve.recovery
    const arrival = solve.arrival
    const definitions = solve.provider.definitions
    const definitionsLine = definitions.known
      ? `count=${definitions.count ?? 'unknown'} bytes=${definitions.bytes ?? 'unknown'} resultEntry=${definitions.resultEntry} names=${definitions.names.join(',') || '-'} audit=${definitions.audit ? JSON.stringify(definitions.audit) : 'n/a'} wire=${JSON.stringify(solve.provider.wire)}${definitions.reason ? ` (${definitions.reason})` : ''}`
      : `unknown (${definitions.reason ?? 'not captured'})`
    lines.push(
      [
        `\n${r.task} / ${r.variant}   ${r.pass ? 'PASS' : 'FAIL'} (independent: ${r.independentPass})   ${r.calls} calls, ${r.errors} failed, ${r.ms} ms, maxTokens=${r.maxTokens}/response, ${r.tokens ?? '-'} tokens (${r.cached ?? '-'} cached)   entry=${r.entry} path=${r.path ?? 'n/a'} callMode=${r.callMode ?? 'n/a'} seed=${r.seed ?? 'n/a'}`,
        `  ${r.trace.join(' -> ')}`,
        `  Solve diagnostics: ${turnDetails(r.diagnosis.solve)}`,
        `  Review diagnostics: ${turnDetails(r.diagnosis.review)}`,
        `  Targets: ${targets || 'none'}   Nodes: ${r.nodes.map((node) => `${node.alias}:${node.pid ?? 'none'}`).join(', ') || 'none'}`,
        `  Verdict: pass=${verdict.pass} criterion=${verdict.criterion ?? 'unknown'} detail=${verdict.detail ?? '-'} resultBytes=${verdict.resultBytes ?? 'unknown (not exposed)'}`,
        `  Round trips: solve=${solve.roundTrips ?? 'unknown'} [main=${solve.roundTripDetail.main ?? 'unknown'} subagent=${solve.roundTripDetail.subagent ?? 'unknown'} title=${solve.roundTripDetail.title ?? 'unknown'} feedback=${solve.roundTripDetail.feedback ?? 'unknown'} review=${solve.roundTripDetail.review ?? 'unknown'}] responsesWithMultipleCalls=${solve.responsesWithMultipleCalls ?? 'unknown'} maxCallsPerResponse=${solve.maxCallsPerResponse ?? 'unknown'} callModeSatisfied=${solve.callModeSatisfied ?? 'n/a'}; review=${review.roundTrips ?? 'unknown'}`,
        `  Provider requests used/limit: solve=${solve.provider.wire.requests ?? 'unknown'}/${solve.provider.wire.requestLimit ?? 'unknown'} review=${review.provider.wire.requests ?? 'unknown'}/${review.provider.wire.requestLimit ?? 'unknown'}`,
        `  Execution: planned=${solve.calls.planned ?? 'unknown'} subagentPlanned=${solve.calls.subagentPlanned ?? 'unknown'} feedbackPlanned=${solve.calls.feedbackPlanned ?? 'unknown'} dshObserved=${solve.calls.dshObserved ?? 'unknown'} (${solve.calls.dshObservedScope}; carrier arrival unknown: ${solve.calls.carrierArrivedReason}) ok=${solve.calls.succeeded} errors=${solve.calls.errors} refused=${solve.calls.refused} cancelled=${solve.calls.cancelled} pending=${solve.calls.pending} unknown=${solve.calls.unknown} firstAttempts=${solve.calls.firstAttempts} retries=${solve.calls.retries} continuations=${solve.calls.continuations} repeated=${solve.calls.repeated} missing=${solve.calls.missing ?? 'unknown'} unmatched=${solve.calls.unmatchedRows ?? 'unknown'} duplicateProviderIds=${solve.calls.duplicateProviderIds ?? 'unknown'} duplicateRowIds=${solve.calls.duplicateRowIds}`,
        `  Arrival: known=${arrival.known} observed=${arrival.observed ?? 'unknown'} unknown=${arrival.unknown ?? 'unknown'} complete=${arrival.complete ?? 'unknown'} scope=${arrival.scope}${arrival.reason ? `; ${arrival.reason}` : ''}`,
        `  Reads: file=${reads.file} resultList=${reads.resultList} resultFirst=${reads.resultFirst} resultContinuation=${reads.resultContinuation} resultRepeat=${reads.resultRepeat} resultInvalid=${reads.resultInvalid} legacyList=${reads.legacyResultList} legacyFirst=${reads.legacyResultFirst} legacyContinuation=${reads.legacyResultContinuation} legacyRepeat=${reads.legacyResultRepeat}`,
        `  Arguments: invalid=${args.invalidCalls} firstMissing=${args.firstMissingCalls} corrected=${args.correctedCalls} missing=${JSON.stringify(args.missingFields)}`,
        `  Recovery: failed=${recovery.failed} retried=${recovery.retried} recovered=${recovery.recovered} corrected=${recovery.corrected}`,
        `  Result calibration: ${r.resultCalibration ? `${r.resultCalibration.pass ? 'PASS' : 'FAIL'} contract=${r.resultCalibration.contract} checks=${JSON.stringify(r.resultCalibration.checks)}${r.resultCalibration.reason ? ` reason=${r.resultCalibration.reason}` : ''}` : 'n/a'}`,
        `  Definitions: ${definitionsLine}`,
        `  Overlap: ${overlapLine}`,
        `  Bytes: ${bytesLine}`,
        `  Solve first failure: ${r.firstFailure ? `${r.firstFailure.tool}: ${r.firstFailure.result}; successful retry: ${r.recovered}` : 'none'}`,
        `  MCP: ${r.reload.path} on ${r.reload.target ?? '-'}; continuous: ${r.continuous}; pending hint: ${r.reload.pendingHint}; visible before reload: ${r.reload.visibleBefore ?? 'unknown'}; reload running: ${r.reload.reloaded}; listed: ${r.reload.listed}; desktop PID retained: ${r.reload.desktopRetained ?? '-'}; list_apps: ${r.reload.desktop ?? 'not run'}`,
        ...(r.entry === 'paired'
          ? [
              `  Traced dispatches (solve): inner=${r.effects?.innerCalls ?? 'unknown'} owner=${r.effects?.ownerCalls ?? 'unknown'} references=${r.effects?.referenceCalls ?? 'unknown'} partial=${r.effects?.partialCalls ?? 'unknown'} successfulWrites=${r.effects?.successfulWrites ?? 'unknown'} duplicateWrites=${r.effects?.duplicateWrites ?? 'unknown'}`,
            ]
          : []),
        `  Review: ${r.reviewCalls} calls, ${r.reviewTokens ?? '-'} tokens (${r.reviewCached ?? '-'} cached), ${r.reviewMs} ms; end: ${r.reviewReason}`,
        `  Review first failure: ${r.reviewFailure ? `${r.reviewFailure.tool}: ${r.reviewFailure.result}` : 'none'}; first blame success: ${r.reload.firstCall ?? 'not attempted'}; retries: ${r.reload.retries}; recovered: ${r.reload.recovered}; receipt: ${r.reload.received}`,
        ...(r.blame
          ? [
              `  Issues: ${r.blame.issues}`,
              `  Harness: ${r.blame.limitations}`,
              `  Suggestions: ${r.blame.suggestions}`,
            ]
          : [
              r.reload.received
                ? '  Validated blame receipt; content omitted.'
                : '  No validated blame receipt.',
            ]),
        `  Unknowns: ${r.unknowns.join('; ') || 'none'}`,
        `  Failure reasons: ${r.failureReasons.join('; ') || 'none'}`,
        `  Evidence: ${r.evidenceIndex.solve}, ${r.evidenceIndex.review}, ${r.evidenceIndex.transcript}`,
      ].join('\n'),
    )
  }
  for (const right of rows) {
    if (right.entry === 'paired' && right.variant !== 'direct') {
      const left = rows.find(
        (row) =>
          row.entry === 'paired' &&
          row.task === right.task &&
          row.seed === right.seed &&
          row.variant === 'direct',
      )
      if (left === undefined) continue
      const l = left.metrics.solve
      const r = right.metrics.solve
      lines.push(
        `Paired delta ${right.task} ${right.variant} vs direct: pass=${left.pass}->${right.pass} calls=${delta(left.calls, right.calls)} solveTrips=${delta(l.roundTrips, r.roundTrips)} dshObserved=${delta(l.calls.dshObserved, r.calls.dshObserved)} fullRequest=${delta(l.bytes.fullRequest, r.bytes.fullRequest)} toolDefinitions=${delta(l.bytes.toolDefinitions, r.bytes.toolDefinitions)} appendedResults=${delta(l.bytes.appendedResults, r.bytes.appendedResults)} retransmittedHistory=${delta(l.bytes.retransmittedHistory, r.bytes.retransmittedHistory)} resultBytes=${delta(left.resultBytes, right.resultBytes)} elapsedMs=${delta(left.ms, right.ms)} toolCount=${delta(l.provider.definitions.count, r.provider.definitions.count)} repeated=${delta(l.calls.repeated, r.calls.repeated)} retries=${delta(l.calls.retries, r.calls.retries)} errors=${delta(left.errors, right.errors)}`,
      )
      continue
    }
    if (!right.callMode) continue
    for (const left of rows) {
      if (left.task !== right.task || left.seed !== right.seed) continue
      const a = left.variant.split('-')[0]
      const b = right.variant.split('-')[0]
      if (
        !(a === 'before' && b === 'after' && left.callMode === right.callMode) &&
        !(a === b && left.callMode === 'serial' && right.callMode === 'multi')
      )
        continue
      const l = left.metrics.solve
      const r = right.metrics.solve
      lines.push(
        'Delta ' +
          right.task +
          ' ' +
          right.variant +
          ' minus ' +
          left.variant +
          ': solveTrips=' +
          delta(l.roundTrips, r.roundTrips) +
          ' dshObserved=' +
          delta(l.calls.dshObserved, r.calls.dshObserved) +
          ' fullRequest=' +
          delta(l.bytes.fullRequest, r.bytes.fullRequest) +
          ' toolDefinitions=' +
          delta(l.bytes.toolDefinitions, r.bytes.toolDefinitions) +
          ' appendedResults=' +
          delta(l.bytes.appendedResults, r.bytes.appendedResults) +
          ' retransmittedHistory=' +
          delta(l.bytes.retransmittedHistory, r.bytes.retransmittedHistory) +
          ' resultBytes=' +
          delta(left.resultBytes, right.resultBytes) +
          ' elapsedMs=' +
          delta(left.ms, right.ms) +
          ' toolCount=' +
          delta(l.provider.definitions.count, r.provider.definitions.count) +
          ' definitionsResultEntry=' +
          `${l.provider.definitions.resultEntry}->${r.provider.definitions.resultEntry}` +
          ' resultContinuations=' +
          delta(l.calls.continuations, r.calls.continuations) +
          ' retries=' +
          delta(l.calls.retries, r.calls.retries) +
          ' firstMissing=' +
          delta(l.arguments.firstMissingCalls, r.arguments.firstMissingCalls) +
          ' recovered=' +
          delta(l.recovery.recovered, r.recovery.recovered) +
          ' arrivalObserved=' +
          delta(l.arrival.observed, r.arrival.observed),
      )
    }
  }
  return lines.join('\n') + '\n'
}
