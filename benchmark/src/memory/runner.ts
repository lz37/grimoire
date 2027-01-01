import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { writeProfile } from 'e2e/harness/profile'
import { sleep } from 'e2e/harness/wait'

import { transcriptFile } from '../runner/attempt.ts'
import { buildFacts, sameBuildProvenance } from '../runner/provenance.ts'
import { RUN_PORT } from '../runtime/config.ts'
import { lab } from '../runtime/lab.ts'
import { provider } from '../runtime/provider.ts'
import { session } from '../runtime/sdk.ts'

import { armDescriptor, memoryConfigFor } from './arms.ts'
import { readAudit } from './audit.ts'
import { memoryCase, memoryProjectPath } from './cases.ts'
import { probeRecallMatches, validateSeedReceipts } from './evidence.ts'
import { gradeMemory } from './grade.ts'
import {
  closedLoopbackEndpoint,
  startHindsightFaultFixture,
  startHindsightFixture,
} from './hindsight-fixture.ts'
import { waitForHindsight } from './hindsight-ready.ts'
import { forgottenReadback, isolationReadback } from './readback.ts'
import { memoryComparisons, reportMemory, summarizeMemory } from './report.ts'
import {
  COMPACTION_SUMMARY,
  fullPrompt,
  measuredScenario,
  probeScenario,
  seedSteps,
} from './scripts.ts'

import type { ToolRow } from 'e2e/harness/events'

import type { BenchmarkConfig } from '../runtime/config.ts'
import type { Lab } from '../runtime/lab.ts'
import type { RuntimeProviderOptions } from '../runtime/provider.ts'
import type { TurnWire } from '../runtime/wire.ts'

import type { FixtureEndpoint, MemoryArmId, MemoryConfigSpec, RealHindsightConfig } from './arms.ts'
import type { MemoryAuditOptions } from './audit.ts'
import type { MemoryCase } from './cases.ts'
import type { HindsightFixture } from './hindsight-fixture.ts'
import type { ResolvedMemoryOptions } from './options.ts'
import type { ReadbackPlan } from './readback.ts'
import type { MemorySample, MemorySummary } from './types.ts'

const SEED_MODEL = 'grimoire-smoke'

export interface MemoryRunInput {
  readonly base: string
  readonly runtime: string
  readonly out: string
  readonly runId: string
  readonly config: BenchmarkConfig
  readonly options: ResolvedMemoryOptions
}

function nodeFor(env: Lab, key: 'bench' | 'peer') {
  if (key === 'bench') return env.nodes.bench
  if ('peer' in env.nodes && env.nodes.peer !== undefined) return env.nodes.peer
  throw new Error(`Memory benchmark requested missing node: ${key}`)
}

function patchText(
  env: Lab,
  trustedKeys: readonly ('bench' | 'peer')[],
  memory: MemoryConfigSpec,
  providerYaml: string,
): string {
  const trusted = trustedKeys
    .map((key) => {
      const node = nodeFor(env, key)
      return `      - name: ${node.alias}\n        key: "${node.key}"`
    })
    .join('\n')
  return `- id: dsh-grimoire
  config:
    trusted:
${trusted}
    lsp: { configHints: false }
    memory: ${JSON.stringify(memory)}
- insert:
    - id: grimoire-mode
      name: dsh-grimoire/mode
      config: { preset: '*' }
- id: approval
  config: { policy: never }
${providerYaml}`
}

function writePatch(
  file: string,
  env: Lab,
  trustedKeys: readonly ('bench' | 'peer')[],
  memory: MemoryConfigSpec,
  providerYaml: string,
) {
  fs.writeFileSync(file, patchText(env, trustedKeys, memory, providerYaml), { mode: 0o600 })
}

function allLabKeys(env: Lab): ('bench' | 'peer')[] {
  return 'peer' in env.nodes && env.nodes.peer !== undefined ? ['bench', 'peer'] : ['bench']
}

function transcriptFor(out: string, spec: MemoryCase, arm: MemoryArmId, phase: 'seed' | 'solve') {
  const name =
    phase === 'solve'
      ? transcriptFile('memory', `${spec.id}-${arm}`)
      : `transcripts/memory-${spec.id}-${arm}-seed.jsonl`
  return path.join(out, name)
}

function scriptedConfig(config: BenchmarkConfig): BenchmarkConfig {
  return {
    ...config,
    live: false,
    mode: 'smoke',
    model: SEED_MODEL,
    gateway: undefined,
    key: undefined,
  }
}

function emptySample(
  spec: MemoryCase,
  arm: MemoryArmId,
  config: BenchmarkConfig,
  status: MemorySample['status'],
  reason: string,
): MemorySample {
  const descriptor = armDescriptor(arm)
  return {
    task: 'memory',
    caseId: spec.id,
    arm,
    variant: `${spec.id}-${arm}`,
    label: descriptor.label,
    evidence: descriptor.evidence,
    mode: config.mode,
    status,
    pass: false,
    liveDshTask: false,
    executed: false,
    fixtureContract: descriptor.fixture,
    reasons: [reason],
    failure: reason,
    elapsedMs: null,
    requestRounds: 0,
    tokens: null,
    cache: null,
    output: null,
    seedRetains: 0,
    seedRows: 0,
    probeAttempts: 0,
    scriptedSessions: 0,
    compactionEnd: null,
    fixtureStats: null,
    transcript: null,
    auditFile: null,
    evidenceFile: null,
  }
}

async function runProbeAttempt(
  input: MemoryRunInput,
  spec: MemoryCase,
  env: Lab,
  dir: string,
  memory: MemoryConfigSpec,
  arm: MemoryArmId,
  attempt: number,
  seedSources: ReadonlyMap<string, string>,
) {
  const probe = probeScenario(spec)
  if (probe === undefined) return { ok: true, attempted: false }
  await env.restartNodes()
  const logDir = path.join(dir, `probe-${attempt}`)
  const providerOptions: RuntimeProviderOptions = {
    trustedNodes: spec.measureTrusted,
    scenario: { steps: probe.steps },
    logDir,
    nodeDir: dir,
  }
  const probeProvider = await provider(dir, 'memory', scriptedConfig(input.config), providerOptions)
  const patchPath = path.join(dir, `probe-${attempt}.yml`)
  writePatch(patchPath, env, spec.measureTrusted, memory, probeProvider.yaml)
  const probeSdk = session(dir, probeProvider, {
    live: false,
    model: SEED_MODEL,
    patch: patchPath,
    transcript: path.join(
      input.out,
      'transcripts',
      `memory-${spec.id}-${arm}-probe-${attempt}.jsonl`,
    ),
  })
  try {
    const [answer] = await Promise.all([
      probeSdk.prompt('Probe seeded memory readiness. Do not perform any other work.'),
      probeProvider.ready(),
    ])
    const ok = probeRecallMatches(answer.rows, probe.marker, seedSources)
    return { ok, attempted: true }
  } finally {
    await probeSdk.close().catch(() => undefined)
    await probeProvider.close().catch(() => undefined)
  }
}

async function runProbe(
  input: MemoryRunInput,
  spec: MemoryCase,
  arm: MemoryArmId,
  env: Lab,
  dir: string,
  memory: MemoryConfigSpec,
  seedSources: ReadonlyMap<string, string>,
) {
  const deadline = Date.now() + input.options.readyTimeoutMs
  let attempts = 0
  for (;;) {
    attempts += 1
    // oxlint-disable-next-line no-await-in-loop -- Each probe attempt must finish before deciding to retry
    const outcome = await runProbeAttempt(input, spec, env, dir, memory, arm, attempts, seedSources)
    if (!outcome.attempted) return { ok: true, attempts: 0 }
    if (outcome.ok) return { ok: true, attempts }
    if (arm !== 'hindsight-real' || Date.now() >= deadline) return { ok: false, attempts }
    // oxlint-disable-next-line no-await-in-loop -- Backoff between bounded readiness probe attempts
    await sleep(Math.min(500, Math.max(50, deadline - Date.now())))
  }
}

async function runReadbackAttempt(
  input: MemoryRunInput,
  arm: MemoryArmId,
  env: Lab,
  dir: string,
  memory: MemoryConfigSpec,
  plan: ReadbackPlan,
  name: string,
  attempt: number,
) {
  await env.restartNodes()
  const logDir = path.join(dir, `readback-${name}-${attempt}`)
  const providerOptions: RuntimeProviderOptions = {
    trustedNodes: plan.trusted,
    scenario: { steps: plan.steps },
    logDir,
    nodeDir: dir,
  }
  const readbackProvider = await provider(
    dir,
    'memory',
    scriptedConfig(input.config),
    providerOptions,
  )
  const patchPath = path.join(dir, `readback-${name}-${attempt}.yml`)
  writePatch(patchPath, env, plan.trusted, memory, readbackProvider.yaml)
  const readbackSdk = session(dir, readbackProvider, {
    live: false,
    model: SEED_MODEL,
    patch: patchPath,
    transcript: path.join(
      input.out,
      'transcripts',
      `memory-${name}-${arm}-readback-${attempt}.jsonl`,
    ),
  })
  try {
    const [answer] = await Promise.all([readbackSdk.prompt(plan.prompt), readbackProvider.ready()])
    return {
      ok: answer.ok && answer.rows.every((row) => row.status === 'completed'),
      rows: answer.rows,
    }
  } finally {
    await readbackSdk.close().catch(() => undefined)
    await readbackProvider.close().catch(() => undefined)
  }
}

async function runReadback(
  input: MemoryRunInput,
  arm: MemoryArmId,
  env: Lab,
  dir: string,
  memory: MemoryConfigSpec,
  plan: ReadbackPlan,
  name: string,
  expectMarker?: string,
) {
  const deadline = Date.now() + input.options.readyTimeoutMs
  let attempts = 0
  let last: { ok: boolean; rows: readonly ToolRow[] } | undefined
  for (;;) {
    attempts += 1
    // oxlint-disable-next-line no-await-in-loop -- Each readback attempt must finish before checking the marker
    last = await runReadbackAttempt(input, arm, env, dir, memory, plan, name, attempts)
    const matched =
      expectMarker === undefined ||
      last.rows.some(
        (row) =>
          row.tool === 'recall' &&
          row.status === 'completed' &&
          row.result.replaceAll('↳', '').includes(expectMarker),
      )
    if (last.ok && matched) return { ...last, attempts }
    if (arm !== 'hindsight-real' || Date.now() >= deadline) return { ...last, attempts }
    // oxlint-disable-next-line no-await-in-loop -- Backoff between bounded readback attempts
    await sleep(Math.min(500, Math.max(50, deadline - Date.now())))
  }
}

async function runMemorySample(
  input: MemoryRunInput,
  original: MemoryCase,
  arm: MemoryArmId,
): Promise<MemorySample> {
  const descriptor = armDescriptor(arm)
  // Each sample gets a fresh logical project id so an external Hindsight bank
  // reused across samples or runs cannot mix earlier synthetic records.
  const suffix = randomUUID().slice(0, 8)
  const spec: MemoryCase = {
    ...original,
    bindings: original.bindings.map((binding) => ({
      ...binding,
      project: `${binding.project}-${suffix}`,
    })),
  }
  if (arm === 'hindsight-real' && input.options.real === undefined) {
    return emptySample(
      spec,
      arm,
      input.config,
      'not-executed',
      'explicit isolated loopback Hindsight config (--hindsight/--bank) is required; offline fixture evidence is never an intelligent result',
    )
  }
  let fixture: HindsightFixture | undefined
  let fault: HindsightFixture | undefined
  let env: Lab | undefined
  let scriptedSessions = 0
  let seedRetains = 0
  let seedRows = 0
  let probeAttempts = 0
  let measuredStarted = false
  let evidenceFile: string | null = null
  let auditFile: string | null = null
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'grimoire-memory-'))
  try {
    const endpoints: {
      fixture?: FixtureEndpoint
      fault?: FixtureEndpoint
      pending?: FixtureEndpoint
      real?: RealHindsightConfig
    } = {}
    if (arm === 'hindsight-contract') {
      fixture = await startHindsightFixture('grimoire-bench')
      endpoints.fixture = { url: fixture.url, bank: fixture.bank }
    }
    if (arm === 'hindsight-fault') {
      fault = await startHindsightFaultFixture('grimoire-bench')
      endpoints.fault = { url: fault.url, bank: fault.bank }
    }
    if (arm === 'hindsight-durable') {
      endpoints.pending = await closedLoopbackEndpoint('grimoire-bench')
    }
    if (arm === 'hindsight-real') {
      if (input.options.real === undefined) throw new Error('Real Hindsight configuration missing')
      endpoints.real = input.options.real
      const ready = await waitForHindsight(input.options.real, input.options.readyTimeoutMs)
      if (!ready.ready)
        return emptySample(
          spec,
          arm,
          input.config,
          'blocked',
          `real local Hindsight not ready: ${ready.detail}`,
        )
    }

    fs.mkdirSync(path.join(dir, 'home'), { recursive: true })
    writeProfile(
      {
        dshHome: path.join(dir, 'dsh'),
        name: 'benchmark',
        bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-sdk-app', 'dsh-grimoire'],
        linkPlugin: true,
        generator: 'benchmark/src/memory/runner.ts',
        patchBody: `- insert:
    - id: host-webserver
      name: '@deepseek-ai/dsh-host-webserver'
      config: { host: 127.0.0.1, port: ${RUN_PORT} }
`,
      },
      path.join(input.base, 'packages/dsh-grimoire'),
    )

    const memoryFixtures = {
      bench: memoryProjectPath(spec.projects.bench),
      ...(spec.projects.peer === undefined ? {} : { peer: memoryProjectPath(spec.projects.peer) }),
    }
    env = await lab(input.base, dir, 'memory', input.runtime, RUN_PORT, { memory: memoryFixtures })

    const seedMemory = memoryConfigFor(arm, spec, endpoints, 'seed')
    const seedStepsList = seedSteps(spec)
    seedRetains = seedStepsList.filter((step) => step.tool === 'retain').length
    const seedProviderOptions: RuntimeProviderOptions = {
      trustedNodes: allLabKeys(env),
      scenario: { steps: seedStepsList },
      logDir: path.join(dir, 'seed-provider'),
      nodeDir: dir,
    }
    const seedProvider = await provider(
      dir,
      'memory',
      scriptedConfig(input.config),
      seedProviderOptions,
    )
    writePatch(
      path.join(dir, 'seed-patch.yml'),
      env,
      allLabKeys(env),
      seedMemory,
      seedProvider.yaml,
    )
    const seedSdk = session(dir, seedProvider, {
      live: false,
      model: SEED_MODEL,
      patch: path.join(dir, 'seed-patch.yml'),
      transcript: transcriptFor(input.out, spec, arm, 'seed'),
    })
    let seedAnswer
    try {
      scriptedSessions += 1
      const [answer] = await Promise.all([
        seedSdk.prompt('Seed the benchmark memory fixture. Do not perform any other work.'),
        seedProvider.ready(),
      ])
      seedAnswer = answer
    } finally {
      await seedSdk.close().catch(() => undefined)
      await seedProvider.close().catch(() => undefined)
    }
    seedRows = seedAnswer.rows.length
    const seedEvidence = validateSeedReceipts(seedAnswer.rows, arm, seedRetains)
    if (
      !seedAnswer.ok ||
      seedAnswer.rows.some((row) => row.tool !== 'retain' && row.status !== 'completed') ||
      !seedEvidence.ok
    ) {
      return {
        ...emptySample(
          spec,
          arm,
          input.config,
          'incomplete',
          `scripted memory seed did not complete valid retains: ${seedEvidence.detail ?? 'seed turn incomplete'}`,
        ),
        liveDshTask: false,
        executed: false,
        scriptedSessions,
        seedRetains,
        seedRows,
        transcript: transcriptFor(input.out, spec, arm, 'seed'),
      }
    }

    const measureMemory = memoryConfigFor(arm, spec, endpoints, 'measure')
    if (arm === 'hindsight-contract' || arm === 'hindsight-real') {
      const probe = await runProbe(input, spec, arm, env, dir, measureMemory, seedEvidence.sources)
      probeAttempts = probe.attempts
      scriptedSessions += probe.attempts
      if (!probe.ok) {
        const status = arm === 'hindsight-real' ? 'blocked' : 'incomplete'
        return {
          ...emptySample(
            spec,
            arm,
            input.config,
            status,
            arm === 'hindsight-real'
              ? 'real local Hindsight seeded retrieval was not ready within the deadline'
              : 'offline Hindsight contract probe did not return the seeded marker',
          ),
          scriptedSessions,
          seedRetains,
          seedRows,
          probeAttempts,
          fixtureStats: fixture === undefined ? null : fixture.stats(),
        }
      }
    }

    const auditPath = path.join(input.out, `memory-${spec.id}-${arm}-audit.ndjson`)
    fs.rmSync(auditPath, { force: true })
    auditFile = path.basename(auditPath)
    const auditOptions: MemoryAuditOptions = {
      path: auditPath,
      sentinels: spec.sentinels,
      probes: spec.probes,
    }
    const baseProviderOptions = {
      trustedNodes: spec.measureTrusted,
      ...(spec.expectation === 'compact' ? { compaction: { text: COMPACTION_SUMMARY } } : {}),
    }
    const providerOptions: RuntimeProviderOptions = input.config.live
      ? { ...baseProviderOptions, audit: auditOptions }
      : {
          ...baseProviderOptions,
          scenario: { steps: measuredScenario(spec, arm, auditOptions) },
          logDir: path.join(dir, 'measure-provider'),
          nodeDir: dir,
        }
    await env.restartNodes()
    const measuredProvider = await provider(dir, 'memory', input.config, providerOptions)
    writePatch(
      path.join(dir, 'patch.yml'),
      env,
      spec.measureTrusted,
      measureMemory,
      measuredProvider.yaml,
    )
    const transcript = transcriptFor(input.out, spec, arm, 'solve')
    const measuredSdk = session(dir, measuredProvider, {
      live: input.config.live,
      model: input.config.model,
      patch: path.join(dir, 'patch.yml'),
      transcript,
    })
    let rows: ToolRow[] = []
    let final = ''
    let ok = false
    let tokens: number | null = null
    let cache: number | null = null
    let output: number | null = null
    let compactionEnd: boolean | null = null
    let postCompactStart: number | null = null
    let elapsedMs = 0
    let wire: TurnWire | undefined
    measuredStarted = true
    try {
      const started = Date.now()
      if (spec.expectation === 'compact') {
        const [first] = await Promise.all([
          measuredSdk.prompt(fullPrompt(spec, 'pre')),
          measuredProvider.ready(),
        ])
        const compacted = await measuredSdk.compact()
        compactionEnd = compacted.compactionEnd
        const wireAfterCompact = measuredProvider.wire
        postCompactStart =
          typeof wireAfterCompact.requests === 'number' ? wireAfterCompact.requests : null
        const second = await measuredSdk.prompt(fullPrompt(spec, 'main'))
        rows = [...first.rows, ...second.rows]
        final = second.final
        ok = first.ok && second.ok
        tokens =
          first.tokens !== null && second.tokens !== null ? first.tokens + second.tokens : null
        cache = first.cache !== null && second.cache !== null ? first.cache + second.cache : null
        output =
          first.output !== null && second.output !== null ? first.output + second.output : null
      } else {
        const [answer] = await Promise.all([
          measuredSdk.prompt(fullPrompt(spec, 'main')),
          measuredProvider.ready(),
        ])
        rows = answer.rows
        final = answer.final
        ok = answer.ok
        tokens = answer.tokens
        cache = answer.cache
        output = answer.output
      }
      elapsedMs = Date.now() - started
    } finally {
      wire = measuredProvider.wire
      await measuredSdk.close().catch(() => undefined)
      await measuredProvider.close().catch(() => undefined)
    }
    const wireError = wire?.error
    const audit = readAudit(auditPath)
    const entryCount =
      wire === undefined
        ? 0
        : Array.isArray(wire.entries)
          ? wire.entries.length
          : (wire.requests ?? 0)
    const requestRounds = entryCount || audit.length
    const wireCalls = wire?.calls ?? []
    const requestIds =
      wire?.entries?.flatMap((entry) =>
        entry.index === undefined || entry.kind === 'compact' || entry.kind === 'title'
          ? []
          : [entry.index],
      ) ?? []
    const readbacks: {
      isolation?: { ok: boolean; rows: readonly ToolRow[] }
      forgotten?: { ok: boolean; rows: readonly ToolRow[] }
    } = {}
    if (arm !== 'off' && descriptor.outcome === 'delivered' && spec.expectation === 'isolation') {
      const rb = await runReadback(
        input,
        arm,
        env,
        dir,
        measureMemory,
        isolationReadback(spec),
        'isolation',
        spec.sentinels[0],
      )
      scriptedSessions += rb.attempts
      readbacks.isolation = { ok: rb.ok, rows: rb.rows }
    }
    if (arm !== 'off' && descriptor.outcome === 'delivered' && spec.expectation === 'forgotten') {
      const rb = await runReadback(
        input,
        arm,
        env,
        dir,
        measureMemory,
        forgottenReadback(spec),
        'forgotten',
      )
      scriptedSessions += rb.attempts
      readbacks.forgotten = { ok: rb.ok, rows: rb.rows }
    }
    const verdict = gradeMemory({
      spec,
      arm,
      rows,
      final,
      audit,
      calls: wireCalls,
      requestIds,
      readbacks,
      compactionEnd: compactionEnd ?? undefined,
      postCompactStart,
    })
    const reasons = [
      ...(ok ? [] : ['measured dsh turn did not complete cleanly']),
      ...(wireError === undefined || wireError === '' ? [] : [`provider: ${wireError}`]),
      ...(verdict.pass ? [] : [verdict.detail]),
    ]
    const pass = ok && (wireError === undefined || wireError === '') && verdict.pass
    const status: MemorySample['status'] = pass ? 'pass' : 'fail'
    const evidenceName = `memory-${spec.id}-${arm}-evidence.json`
    evidenceFile = evidenceName
    fs.writeFileSync(
      path.join(input.out, evidenceName),
      JSON.stringify(
        {
          runId: input.runId,
          mode: input.config.mode,
          model: input.config.model,
          caseId: spec.id,
          arm,
          label: descriptor.label,
          fixtureContract: descriptor.fixture,
          prompt: fullPrompt(spec, 'main'),
          rows,
          final,
          verdict,
          wireCalls,
          wireError: wireError ?? null,
          audit,
          requestIds,
          readbacks,
          compactionEnd,
          postCompactStart,
          fixtureStats: fixture === undefined ? null : fixture.stats(),
        },
        null,
        2,
      ) + '\n',
      { mode: 0o600 },
    )
    return {
      task: 'memory',
      caseId: spec.id,
      arm,
      variant: `${spec.id}-${arm}`,
      label: descriptor.label,
      evidence: descriptor.evidence,
      mode: input.config.mode,
      status,
      pass,
      liveDshTask: input.config.live,
      executed: true,
      fixtureContract: descriptor.fixture,
      verdict,
      ...(pass ? {} : { failure: reasons.join('; ') || 'failed' }),
      reasons,
      elapsedMs,
      requestRounds,
      tokens,
      cache,
      output,
      seedRetains,
      seedRows,
      probeAttempts,
      scriptedSessions,
      compactionEnd,
      fixtureStats: fixture === undefined ? null : fixture.stats(),
      transcript: path.relative(input.out, transcript),
      auditFile,
      evidenceFile,
    }
  } catch (error) {
    const failure =
      error instanceof Error
        ? `${error.name}: ${error.message.slice(0, 240)}`
        : 'memory sample failed'
    return {
      ...emptySample(spec, arm, input.config, 'incomplete', failure),
      executed: measuredStarted,
      liveDshTask: input.config.live && measuredStarted,
      scriptedSessions,
      seedRetains,
      seedRows,
      probeAttempts,
      fixtureStats: fixture === undefined ? null : fixture.stats(),
    }
  } finally {
    await env?.close().catch(() => undefined)
    await fixture?.close().catch(() => undefined)
    await fault?.close().catch(() => undefined)
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

export async function runMemoryBenchmark(input: MemoryRunInput): Promise<MemorySummary> {
  const startFacts = buildFacts(input.base)
  const armSnapshots: Record<string, { start: typeof startFacts; end: typeof startFacts }> = {}
  const samples: MemorySample[] = []
  console.log(
    `memory · ${input.config.mode} · ${input.config.model} · ${input.out} · planned dsh tasks=${input.options.plannedDshTasks} (limit=${input.options.taskLimit ?? 'none'})`,
  )
  for (const caseId of input.options.cases) {
    const spec = memoryCase(caseId)
    for (const arm of input.options.arms) {
      const before = buildFacts(input.base)
      // oxlint-disable-next-line no-await-in-loop -- Samples share lab infrastructure and record per-sample snapshots in order
      const sample = await runMemorySample(input, spec, arm)
      const after = buildFacts(input.base)
      armSnapshots[`${spec.id}/${arm}`] = { start: before, end: after }
      samples.push(sample)
      console.log(
        `memory ${spec.id} / ${arm} ${sample.status.toUpperCase()}${sample.executed ? ` · ${sample.requestRounds ?? '-'} requests · ${sample.elapsedMs ?? '-'} ms` : ` · ${sample.failure ?? 'not executed'}`}`,
      )
    }
  }
  const arms = input.options.arms
  const armSummaries = summarizeMemory(samples, arms)
  const comparisons = memoryComparisons(samples, arms)
  const incomplete = samples
    .filter(
      (sample) =>
        sample.status === 'incomplete' ||
        sample.status === 'blocked' ||
        sample.status === 'not-executed',
    )
    .map((sample) => ({
      caseId: sample.caseId,
      arm: sample.arm,
      failure: (sample.failure ?? sample.reasons.join('; ')) || sample.status,
    }))
  const executedDshTasks = samples.filter((sample) => sample.executed).length
  const provenance = sameBuildProvenance(input.base, armSnapshots)
  const summary: MemorySummary = {
    runId: input.runId,
    entry: 'memory',
    mode: input.config.mode,
    model: input.config.model,
    provenance,
    cases: input.options.cases,
    arms,
    taskLimit: input.options.taskLimit,
    plannedDshTasks: input.options.plannedDshTasks,
    executedDshTasks,
    notExecutedArms: input.options.notExecutedArms,
    scriptedSessions: samples.reduce((sum, sample) => sum + sample.scriptedSessions, 0),
    realHindsightConfigured: input.options.real !== undefined,
    singleTagGuard: input.options.real?.singleTagGuard === true,
    fixtureEvidenceOnly: arms.some((arm) => armDescriptor(arm).fixture),
    armSummaries,
    comparisons,
    samples,
    incomplete,
  }
  fs.writeFileSync(path.join(input.out, 'summary.json'), JSON.stringify(summary, null, 2) + '\n', {
    mode: 0o600,
  })
  fs.writeFileSync(
    path.join(input.out, 'report.txt'),
    reportMemory(summary, input.out, input.options.real !== undefined),
    { mode: 0o600 },
  )
  if (samples.some((sample) => sample.status !== 'pass')) process.exitCode = 1
  console.log(
    `Report: ${input.out}/report.txt · independent dsh tasks executed=${executedDshTasks}/${input.options.plannedDshTasks}${input.options.taskLimit === undefined ? '' : ` limit=${input.options.taskLimit}`}`,
  )
  return summary
}
