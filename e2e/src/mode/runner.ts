import fs from 'node:fs'
import path from 'node:path'

import { PACKAGE_ROOT } from '../harness/context.ts'
import { finalText, readNdjson, toolOutcomes } from '../harness/events.ts'
import { localLiveModel } from '../harness/live-provider.ts'
import { isListening, waitPort } from '../harness/ports.ts'
import { start } from '../harness/process.ts'
import {
  configOf,
  ensureIdentity,
  homeOf,
  sigilUrl,
  stateOf,
  writeNodeConfig,
  writeProfile,
} from '../harness/profile.ts'
import { scriptBranches } from '../harness/scripted.ts'
import { auditProviderSurface } from '../harness/surface.ts'
import { sleep, waitLog } from '../harness/wait.ts'

import { CONTEXT, NODES, PATCH, PROVIDER_PORT, SIGIL_PORT, STANDARD_PATCH } from './config.ts'
import { seedRoots, seedStandard } from './fixtures.ts'
import {
  jointCodeModeConfig,
  kernelBackendOf,
  linkScribeProfile,
  resolveJointStorage,
  scribeControllerEnv,
  scribeProfilePatch,
  writeJointMeta,
} from './joint.ts'
import { COMPACTION_MODEL, COMPACTION_SUMMARY, headlessPatchBody, writePatch } from './patch.ts'
import { driveSdk } from './sdk.ts'

import type { ChildProcess } from 'node:child_process'

import type { DshEvent, ProviderEntry } from '../harness/events.ts'
import type { Node } from '../harness/profile.ts'

import type { NodeKeys, Scenario, ScenarioInput } from './scenario.ts'

const PROVIDER = path.join(PACKAGE_ROOT, 'src', 'servers', 'provider.ts')

/** Start one weaved node and wait until the plugin authenticated it. */
async function startNode(
  node: Node,
  logFile: string,
  started: ChildProcess[],
  env: NodeJS.ProcessEnv,
): Promise<void> {
  const stream = fs.createWriteStream(logFile, { flags: 'a' })
  const child = start(CONTEXT.weaved, ['--config', configOf(node), '--state-dir', stateOf(node)], {
    env: { ...env, HOME: homeOf(node) },
  })
  // Register before waiting: a node that stays alive but never authenticates
  // must still be killed by this scenario's finally block.
  started.push(child)
  child.stdout?.pipe(stream)
  child.stderr?.pipe(stream)
  await waitLog(logFile, 'authenticated', node.alias)
}

async function kill(child: ChildProcess) {
  if (child.exitCode !== null || child.signalCode !== null) return
  const done = Promise.withResolvers<void>()
  child.once('close', done.resolve)
  child.kill('SIGKILL')
  await Promise.race([done.promise, sleep(5000)])
}

/**
 * Run one scenario end to end; returns what its check needs.
 *
 * Seed, boot the stub, boot dsh, connect the nodes, open the gate, let the
 * scripted turn finish, then tear everything down.
 */
export async function runScenario(scenario: Scenario, keys: NodeKeys): Promise<ScenarioInput> {
  const live =
    scenario.live === undefined ? undefined : { ...localLiveModel(), prompt: scenario.live }
  const logDir = path.join(CONTEXT.logRoot, scenario.id)
  fs.rmSync(logDir, { recursive: true, force: true })
  fs.mkdirSync(logDir, { recursive: true })
  seedRoots(logDir)
  if (scenario.standard === true) seedStandard()
  scenario.prepare?.(logDir)

  const jointStorage =
    scenario.joint === undefined ? undefined : resolveJointStorage(scenario.joint.scribe === true)
  const jointCodeMode = scenario.joint === undefined ? undefined : jointCodeModeConfig()

  const scenarioFile = path.join(logDir, 'scenario.json')
  const sdk = scenario.turns !== undefined
  const compact = scenario.turns?.some((turn) => turn.compact) ?? false
  fs.writeFileSync(
    scenarioFile,
    JSON.stringify(
      {
        steps: scenario.steps,
        child: scenario.child,
        ...(live === undefined ? {} : { live }),
        ...(compact ? { compaction: { model: COMPACTION_MODEL, text: COMPACTION_SUMMARY } } : {}),
      },
      null,
      2,
    ),
  )
  const gate = path.join(logDir, 'gate')
  const ndjson = path.join(logDir, 'dsh.stdout.log')
  const dshErr = path.join(logDir, 'dsh.stderr.log')
  const profile = scenario.standard === true ? 'standard' : 'headless'
  const isolated = scenario.memory !== undefined || sdk || scenario.joint !== undefined
  const cwd = isolated ? path.join(CONTEXT.runRoot, scenario.id) : CONTEXT.runRoot
  const dshHome = isolated ? path.join(cwd, 'dsh-home') : CONTEXT.dshHome
  const patch = isolated
    ? path.join(cwd, 'patch.yml')
    : scenario.standard === true
      ? STANDARD_PATCH
      : PATCH
  if (isolated) {
    const transport = sdk ? '@deepseek-ai/dsh-sdk-app' : '@deepseek-ai/dsh-headless'
    const bundles =
      jointStorage?.mode === 'scribe'
        ? ['@deepseek-ai/dsh-base', 'dsh-scribe', transport, 'dsh-grimoire']
        : ['@deepseek-ai/dsh-base', transport, 'dsh-grimoire']
    const scribePatch = jointStorage === undefined ? '' : scribeProfilePatch(jointStorage)
    writeProfile({
      dshHome,
      name: profile,
      bundles,
      generator: 'e2e/src/mode/runner.ts',
      linkPlugin: true,
      patchBody: `${headlessPatchBody(sdk)}${scribePatch}`,
    })
    if (jointStorage?.mode === 'scribe') linkScribeProfile(dshHome, profile)
    writePatch(keys, {
      file: patch,
      memory: scenario.memory,
      compact,
      ...(jointCodeMode === undefined ? {} : { codeMode: jointCodeMode }),
    })
  }
  if (jointStorage !== undefined) {
    writeJointMeta(logDir, {
      storage: jointStorage.mode,
      deployment: jointStorage.deployment ?? null,
      redis: jointStorage.redisUrl !== undefined,
      kernelBackend: kernelBackendOf(jointCodeMode),
    })
  }
  const baseEnv = {
    PATH: process.env.PATH,
    HOME: cwd,
    DSH_HOME: dshHome,
    TMPDIR: cwd,
    DSH_LOCAL_API_KEY: 'stub-token',
    DSH_TELEMETRY_DISABLED: '1',
    LANG: 'C.UTF-8',
  }
  const controllerEnv = { ...baseEnv, ...scribeControllerEnv(jointStorage) }
  const scenarioNodeEnv = scenario.joint?.nodeEnv?.(logDir)
  const weavedEnv =
    scenarioNodeEnv === undefined ? { ...baseEnv } : { ...baseEnv, ...scenarioNodeEnv }

  if (await isListening(PROVIDER_PORT)) throw new Error(`port ${PROVIDER_PORT} is already in use`)
  if (scenario.standard !== true && (await isListening(SIGIL_PORT)))
    throw new Error(`port ${SIGIL_PORT} is already in use`)

  const provider = start(
    CONTEXT.nodeBin,
    [
      PROVIDER,
      scenarioFile,
      logDir,
      scenario.id,
      String(PROVIDER_PORT),
      ...(scenario.transforms === undefined ? [] : [scenario.transforms]),
    ],
    {
      env: { ...baseEnv, E2E_GATE: gate },
    },
  )
  provider.stderr?.pipe(fs.createWriteStream(path.join(logDir, 'provider.stderr.log')))
  const startedNodes: ChildProcess[] = []
  const nodes = { ...NODES }
  let during: Record<string, unknown> | undefined
  let events: DshEvent[]
  const hostReady = async (boot: number) => {
    if (scenario.standard !== true) {
      await waitPort(SIGIL_PORT, 'dsh webserver')
      for (const proc of startedNodes.splice(0)) {
        // oxlint-disable-next-line no-await-in-loop -- Stop old fixture nodes in startup order.
        await kill(proc)
      }
      for (const key of scenario.nodes) {
        const logFile = path.join(logDir, `weaved-${key}${boot === 1 ? '' : `-${boot}`}.log`)
        // oxlint-disable-next-line no-await-in-loop -- Authenticate each node before starting the next.
        await startNode(nodes[key], logFile, startedNodes, weavedEnv)
      }
    }
    fs.writeFileSync(gate, 'go\n')
  }
  const args = ['--profile', profile, '--patch', patch]
  const originalNodeConfigs = new Map<string, string>()
  const jointOptions = scenario.joint
  try {
    if (
      jointOptions !== undefined &&
      (jointOptions.direnvBin !== undefined || jointOptions.nodeConfigAppend !== undefined)
    ) {
      for (const key of scenario.nodes) {
        const node = nodes[key]
        const file = configOf(node)
        if (fs.existsSync(file)) originalNodeConfigs.set(file, fs.readFileSync(file, 'utf8'))
        writeNodeConfig(node, {
          url: sigilUrl(SIGIL_PORT),
          description: `field e2e node ${node.alias}`,
          machine: 'e2e-lab',
          ...(jointOptions.direnvBin === undefined ? {} : { direnvBin: jointOptions.direnvBin }),
        })
        if (jointOptions.nodeConfigAppend !== undefined)
          fs.appendFileSync(file, jointOptions.nodeConfigAppend)
      }
    }
    await waitPort(PROVIDER_PORT, 'provider')
    if (scenario.turns !== undefined) {
      events = await driveSdk({
        command: CONTEXT.dsh,
        args,
        env: controllerEnv,
        cwd,
        logDir,
        turns: [{ prompt: scenario.task }, ...scenario.turns],
        async beforeBoot({ replaceNode }) {
          if (replaceNode === undefined) return
          for (const proc of startedNodes.splice(0)) {
            // oxlint-disable-next-line no-await-in-loop -- Stop old nodes in order before replacing their identity fixture.
            await kill(proc)
          }
          const { alias } = nodes[replaceNode]
          const url = sigilUrl(SIGIL_PORT)
          const replacement = { alias, dir: path.join(cwd, `replacement-${replaceNode}`) }
          const key = await ensureIdentity(replacement, CONTEXT.weaved, url)
          writeNodeConfig(replacement, {
            url,
            machine: 'e2e-lab',
            description: 'trusted replacement node',
          })
          writePatch({ ...keys, [alias]: key }, { file: patch, memory: scenario.memory, compact })
          nodes[replaceNode] = replacement
        },
        hostReady,
      })
    } else {
      const stdout = fs.openSync(ndjson, 'w')
      const stderr = fs.openSync(dshErr, 'w')
      let dsh: ChildProcess
      try {
        dsh = start(CONTEXT.dsh, [...args, '--json', scenario.task], {
          cwd,
          env: controllerEnv,
          stdio: ['ignore', stdout, stderr],
          timeout: 90_000,
          killSignal: 'SIGKILL',
        })
      } finally {
        fs.closeSync(stdout)
        fs.closeSync(stderr)
      }
      const exited = Promise.withResolvers<number | null>()
      dsh.once('close', exited.resolve)
      try {
        await hostReady(1)
        during = await scenario.during?.({ logDir })
        const code = await exited.promise
        if (code !== 0) throw new Error(`dsh exited ${code}; see ${dshErr}`)
      } finally {
        await kill(dsh)
      }
      events = readNdjson<DshEvent>(ndjson)
    }
  } finally {
    await Promise.all([...startedNodes, provider].map(kill))
    for (const [file, text] of originalNodeConfigs) fs.writeFileSync(file, text)
  }

  const liveRequests =
    live === undefined
      ? 0
      : readNdjson<ProviderEntry>(path.join(logDir, `${scenario.id}-requests.ndjson`)).filter(
          ({ kind }) => kind === 'live',
        ).length
  auditProviderSurface(
    logDir,
    scenario.id,
    scenario.standard === true,
    scenario.steps.length + liveRequests,
    scriptBranches(scenario.child).reduce((total, child) => total + child.steps.length, 0),
    { memoryEnabled: scenario.memory?.enabled !== false, presentation: sdk },
  )
  const rows = toolOutcomes(events)
  fs.writeFileSync(
    path.join(logDir, 'tool-calls.jsonl'),
    rows.length === 0 ? '' : `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`,
  )
  return {
    events,
    rows,
    during,
    traceDir: logDir,
    logDir,
    scenarioFile,
    text: finalText(events),
  }
}
