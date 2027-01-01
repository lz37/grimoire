import fs from 'node:fs'
import path from 'node:path'

import { object } from 'e2e/harness/arguments'

import { failures } from './metrics/activity.ts'
import { reloadEvidence } from './review/handoff.ts'
import { gradeComputer } from './tasks/computer.ts'
import { callGaps, traceCalls } from './trace/calls.ts'
import { providerError } from './trace/inference.ts'

import type { ReceiverCall } from './review/blame.ts'
import type { TurnWire } from './runtime/wire.ts'
import type { SdkEvidence } from './trace/inference.ts'
import type { ObservedRow } from './trace/rows.ts'

interface Phase {
  mode: string
  task: string
  variant: string
  runId?: string
  rows: ObservedRow[]
  wire?: TurnWire & { priorAssistant?: boolean; feedbackVisible?: boolean }
  sdk?: SdkEvidence
  pass?: boolean
  ok?: boolean
  receiver?: ReceiverCall[]
  session?: string
  dshPid?: number
  workerPid?: number
  peerPid?: number | null
  seed?: number | null
  callMode?: string | null
  turn?: number
  messageId?: string
  endSeq?: number
  tokens?: number | null
  cache?: number | null
  elapsedMs?: number
  verdict?: { pass: boolean; output?: string }
  reason?: string
}

export function isPhase(value: unknown): value is Phase {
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
    (value.sdk === undefined ||
      (object(value.sdk) &&
        Array.isArray(value.sdk.committed) &&
        Array.isArray(value.sdk.attempts))) &&
    (value.wire === undefined ||
      (object(value.wire) &&
        (value.wire.calls === undefined || Array.isArray(value.wire.calls)) &&
        (value.wire.entries === undefined || Array.isArray(value.wire.entries))))
  )
}

function phaseEvidence(phase: Phase, name: 'solve' | 'review') {
  const { wire, sdk, reason } = phase
  const trace = traceCalls(
    phase.rows,
    wire?.attributionUnknown ? undefined : wire?.calls,
    phase.receiver,
  )
  const gaps = callGaps(phase.rows, wire, name, sdk)
  const error = providerError(wire?.error)
  const requests = wire?.attributionUnknown
    ? undefined
    : wire?.entries?.filter(
        (entry) =>
          !entry.delegated && entry.kind !== 'title' && (!entry.phase || entry.phase === name),
      )
  const last = requests?.at(-1)?.response
  // Only a terminal failure counts against the turn. Keep earlier attempts visible
  // without attributing a later wrong answer to a recovered request.
  function category(): string | null {
    if (phase.ok === true) return name === 'solve' && phase.pass === false ? 'task' : null
    if (
      reason === 'max-tokens' ||
      error === 'request cap reached' ||
      last?.stopReason === 'max_tokens'
    )
      return 'budget'
    if (error && !error.startsWith('gateway ') && error !== 'unknown provider error')
      return 'harness'
    if (
      last?.failure === 'http' ||
      last?.failure === 'connection' ||
      (!last && error?.startsWith('gateway '))
    )
      return 'gateway'
    if (last?.failure) return 'provider-response'
    if (gaps?.some((gap) => gap.boundary !== 'ambiguous')) return 'execution-gap'
    if (sdk?.failure) return 'sdk-error'
    return phase.pass === false || phase.ok === false || reason === 'error' ? 'unknown' : null
  }
  const diagnosis = {
    category: category(),
    reason: reason ?? null,
    sdkFailure: sdk?.failure,
    attempts: sdk?.attempts,
    providerError: error,
    responses: requests?.flatMap(({ index, response }) =>
      response ? [{ index, ...response }] : [],
    ),
    gaps,
    toolFailures: trace.flatMap(({ tool, diagnostic }, index) =>
      diagnostic ? [{ index, tool, ...diagnostic }] : [],
    ),
  }
  return {
    diagnosis,
    turn: phase.turn ?? null,
    reason: phase.reason ?? null,
    tokens: phase.mode === 'live' ? (phase.tokens ?? null) : null,
    cache: phase.mode === 'live' ? (phase.cache ?? null) : null,
    elapsedMs: phase.elapsedMs ?? null,
    calls: phase.rows.length,
    ...failures(phase.rows, phase.wire),
    trace,
  }
}

export function scorePair(solve: Phase, review: Phase) {
  if (
    solve.task !== review.task ||
    solve.variant !== review.variant ||
    solve.mode !== review.mode ||
    solve.seed !== review.seed ||
    solve.callMode !== review.callMode ||
    solve.runId !== review.runId
  )
    throw new Error('Mismatched solve/review evidence')
  const followup = phaseEvidence(review, 'review')
  const reload = reloadEvidence(solve.rows, review.rows, review.receiver, followup.trace)
  const continuity = {
    session: solve.session ? solve.session === review.session : null,
    process: solve.dshPid ? solve.dshPid === review.dshPid : null,
    node: solve.workerPid ? solve.workerPid === review.workerPid : null,
    ...(solve.task === 'drift' &&
    (solve.callMode !== undefined || solve.peerPid !== undefined || review.peerPid !== undefined)
      ? {
          peer:
            reload.peerHeld &&
            typeof solve.peerPid === 'number' &&
            solve.peerPid > 0 &&
            solve.peerPid !== solve.workerPid &&
            solve.peerPid === review.peerPid,
        }
      : {}),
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
    ...(solve.callMode === undefined ? {} : { callMode: solve.callMode, seed: solve.seed }),
    evidence: solve.mode === 'live' ? 'live-model' : 'scripted-calibration',
    independentPass: solve.verdict?.pass ?? null,
    pass: solve.pass ?? null,
    feedbackDuringSolve: solve.wire?.feedbackVisible ?? null,
    continuity,
    continuous: Object.values(continuity).every((v) => v === true),
    solve: phaseEvidence(solve, 'solve'),
    review: followup,
    reload,
  }
}

// Read the paired primary evidence, never the old summary, recorded reload
// verdict or agent's assertion. Deliberately no dependency on run/sdk/provider.
function load(dir: string, file: string): Phase {
  const phase: unknown = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'))
  if (!isPhase(phase)) throw new Error(`Invalid benchmark phase: ${file}`)
  return phase
}

export function savedSolve(dir: string, file: string) {
  const solve = load(dir, file)
  return { pass: solve.pass, diagnosis: phaseEvidence(solve, 'solve').diagnosis }
}

export function rescoreRun(dir: string) {
  const names = fs.readdirSync(dir)
  names.sort()
  const files = new Set(names)
  const incomplete: string[] = []
  const results: (ReturnType<typeof scorePair> & { computerRegrade?: boolean })[] = []
  const modes = new Set<string>()
  for (const file of files) {
    if (!file.endsWith('-solve.json')) continue
    const solve = load(dir, file)
    if (file !== `${solve.task}-${solve.variant}-solve.json`)
      throw new Error('Artifact name does not match task and variant')
    modes.add(solve.mode)
    const review = file.replace(/-solve\.json$/u, '-review.json')
    if (!files.has(review)) {
      incomplete.push(file)
      continue
    }
    const scored = scorePair(solve, load(dir, review))
    // Only Computer retained both the independent submission and the action log.
    // Audit the current rule without overwriting the original grade or pass count.
    if (solve.task === 'computer' && typeof solve.verdict?.output === 'string') {
      const computerRegrade = gradeComputer(solve.verdict.output, solve.rows).pass
      if (computerRegrade && !scored.independentPass && solve.ok === true)
        scored.solve.diagnosis.category = 'grader-disagreement'
      results.push({ ...scored, computerRegrade })
    } else results.push(scored)
  }
  if (modes.size !== 1) throw new Error('Expected one nonempty benchmark mode')
  return {
    run: path.basename(dir),
    evidence: modes.has('live') ? 'live-model' : 'scripted-calibration',
    incomplete,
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
