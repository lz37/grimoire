import fs from 'node:fs'
import path from 'node:path'

import { object } from 'e2e/harness/arguments'

import { reloadEvidence } from './score.ts'
import { failures, traceCalls } from './trace.ts'

import type { ProviderCall } from 'e2e/harness/arguments'

import type { ReceiverCall } from './blame.ts'
import type { ObservedRow } from './trace.ts'

interface Phase {
  mode: string
  task: string
  variant: string
  runId?: string
  rows: ObservedRow[]
  wire?: { calls?: ProviderCall[]; priorAssistant?: boolean; feedbackVisible?: boolean }
  receiver?: ReceiverCall[]
  session?: string
  dshPid?: number
  workerPid?: number
  turn?: number
  messageId?: string
  endSeq?: number
  tokens?: number | null
  cache?: number | null
  elapsedMs?: number
  verdict?: { pass: boolean }
  reason?: string
}

function isPhase(value: unknown): value is Phase {
  return (
    object(value) &&
    (value.mode === 'live' || value.mode === 'smoke') &&
    typeof value.task === 'string' &&
    typeof value.variant === 'string' &&
    Array.isArray(value.rows) &&
    value.rows.every(
      (row: unknown) =>
        object(row) &&
        typeof row.callId === 'string' &&
        typeof row.tool === 'string' &&
        typeof row.status === 'string' &&
        typeof row.result === 'string',
    ) &&
    (value.receiver === undefined || Array.isArray(value.receiver)) &&
    (value.wire === undefined ||
      (object(value.wire) && (value.wire.calls === undefined || Array.isArray(value.wire.calls))))
  )
}

function phaseEvidence(phase: Phase) {
  return {
    turn: phase.turn ?? null,
    reason: phase.reason ?? null,
    tokens: phase.mode === 'live' ? (phase.tokens ?? null) : null,
    cache: phase.mode === 'live' ? (phase.cache ?? null) : null,
    elapsedMs: phase.elapsedMs ?? null,
    calls: phase.rows.length,
    ...failures(phase.rows),
    trace: traceCalls(phase.rows, phase.wire?.calls, phase.receiver),
  }
}

export function scorePair(solve: Phase, review: Phase) {
  if (
    solve.task !== review.task ||
    solve.variant !== review.variant ||
    solve.mode !== review.mode ||
    solve.runId !== review.runId
  )
    throw new Error('Mismatched solve/review evidence')
  const followup = phaseEvidence(review)
  const reload = reloadEvidence(solve.rows, review.rows, review.receiver, followup.trace)
  const continuity = {
    session: solve.session ? solve.session === review.session : null,
    process: solve.dshPid ? solve.dshPid === review.dshPid : null,
    node: solve.workerPid ? solve.workerPid === review.workerPid : null,
    advanced:
      solve.turn !== undefined &&
      review.turn !== undefined &&
      solve.endSeq !== undefined &&
      review.endSeq !== undefined &&
      solve.messageId &&
      review.messageId
        ? solve.turn < review.turn &&
          solve.endSeq < review.endSeq &&
          solve.messageId !== review.messageId
        : null,
    history: review.wire?.priorAssistant ?? null,
    held: reload.held,
  }
  return {
    runId: solve.runId,
    task: solve.task,
    variant: solve.variant,
    evidence: solve.mode === 'live' ? 'live-model' : 'scripted-calibration',
    independentPass: solve.verdict?.pass ?? null,
    feedbackDuringSolve: solve.wire?.feedbackVisible ?? null,
    continuity,
    continuous: Object.values(continuity).every((v) => v === true),
    solve: phaseEvidence(solve),
    review: followup,
    reload,
  }
}

// Read the paired primary evidence, never the old summary, recorded reload
// verdict or agent's assertion. Deliberately no dependency on run/sdk/provider.
export function rescoreRun(dir: string) {
  function load(file: string): Phase {
    const phase: unknown = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'))
    if (!isPhase(phase)) throw new Error(`Invalid benchmark phase: ${file}`)
    return phase
  }
  const results = fs
    .readdirSync(dir)
    .filter((name) => name.endsWith('-solve.json'))
    .toSorted()
    .map((file) => {
      const solve = load(file)
      const review = load(file.replace(/-solve\.json$/u, '-review.json'))
      if (file !== `${solve.task}-${solve.variant}-solve.json`)
        throw new Error('Artifact name does not match task and variant')
      return scorePair(solve, review)
    })
  if (!results.length || results.some((r) => r.evidence !== results[0].evidence))
    throw new Error('Expected one nonempty benchmark mode')
  return {
    run: path.basename(dir),
    evidence: results[0].evidence,
    samples: results.length,
    reloadSuccess: results.filter((r) => r.continuous && r.reload.reloaded && r.reload.listed)
      .length,
    firstCallSuccess: results.filter((r) => r.reload.firstCall).length,
    finalReceipt: results.filter((r) => r.reload.received).length,
    results,
  }
}

if (import.meta.main) {
  if (process.argv.length !== 3)
    throw new Error('usage: node benchmark/src/rescore.ts <run-directory>')
  console.log(JSON.stringify(rescoreRun(process.argv[2]), null, 2))
}
