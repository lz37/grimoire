import fs from 'node:fs'
import path from 'node:path'

import { PACKAGE_ROOT } from '../harness/context.ts'
import { finalText, readNdjson, toolOutcomes } from '../harness/events.ts'
import { isListening, waitPort } from '../harness/ports.ts'
import { start } from '../harness/process.ts'
import { configOf, homeOf, stateOf } from '../harness/profile.ts'
import { auditProviderSurface } from '../harness/surface.ts'
import { sleep, waitLog } from '../harness/wait.ts'

import { CONTEXT, NODES, PATCH, PROVIDER_PORT, SIGIL_PORT, STANDARD_PATCH } from './config.ts'
import { seedRoots, seedStandard } from './fixtures.ts'

import type { ChildProcess } from 'node:child_process'

import type { DshEvent } from '../harness/events.ts'
import type { Node } from '../harness/profile.ts'

import type { Scenario, ScenarioInput } from './scenario.ts'

const PROVIDER = path.join(PACKAGE_ROOT, 'src', 'servers', 'provider.ts')

/** Start one weaved node and wait until the plugin authenticated it. */
async function startNode(node: Node, logFile: string, started: ChildProcess[]): Promise<void> {
  const stream = fs.createWriteStream(logFile, { flags: 'a' })
  const child = start(CONTEXT.weaved, ['--config', configOf(node), '--state-dir', stateOf(node)], {
    env: { ...process.env, HOME: homeOf(node) },
  })
  // Register before waiting: a node that stays alive but never authenticates
  // must still be killed by this scenario's finally block.
  started.push(child)
  child.stdout?.pipe(stream)
  child.stderr?.pipe(stream)
  await waitLog(logFile, 'authenticated', node.alias)
}

/**
 * Run one scenario end to end; returns what its check needs.
 *
 * Seed, boot the stub, boot dsh, connect the nodes, open the gate, let the
 * scripted turn finish, then tear everything down.
 */
export async function runScenario(scenario: Scenario): Promise<ScenarioInput> {
  const logDir = path.join(CONTEXT.logRoot, scenario.id)
  fs.rmSync(logDir, { recursive: true, force: true })
  fs.mkdirSync(logDir, { recursive: true })
  seedRoots(logDir)
  if (scenario.standard === true) seedStandard()
  scenario.prepare?.(logDir)

  const scenarioFile = path.join(logDir, 'scenario.json')
  fs.writeFileSync(
    scenarioFile,
    JSON.stringify({ steps: scenario.steps, child: scenario.child }, null, 2),
  )
  const gate = path.join(logDir, 'gate')
  const ndjson = path.join(logDir, 'dsh.stdout.log')
  const dshErr = path.join(logDir, 'dsh.stderr.log')
  const profile = scenario.standard === true ? 'standard' : 'headless'
  const patch = scenario.standard === true ? STANDARD_PATCH : PATCH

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
      env: { ...process.env, E2E_GATE: gate },
    },
  )
  provider.stderr?.pipe(fs.createWriteStream(path.join(logDir, 'provider.stderr.log')))
  await waitPort(PROVIDER_PORT, 'provider')

  const out = fs.createWriteStream(ndjson)
  const err = fs.createWriteStream(dshErr)
  const dsh = start(
    CONTEXT.dsh,
    ['--profile', profile, '--patch', patch, '--json', scenario.task],
    {
      env: {
        ...process.env,
        DSH_HOME: CONTEXT.dshHome,
        TMPDIR: CONTEXT.runRoot,
        DSH_LOCAL_API_KEY: 'stub-token',
      },
    },
  )
  dsh.stdout?.pipe(out)
  dsh.stderr?.pipe(err)
  const exited = Promise.withResolvers<number>()
  dsh.on('close', (code) => exited.resolve(code ?? -1))
  const deadline = setTimeout(() => dsh.kill('SIGKILL'), 600_000)

  const startedNodes: ChildProcess[] = []
  let during: Record<string, unknown> | undefined
  try {
    if (scenario.standard === true) {
      fs.writeFileSync(gate, 'go\n')
    } else {
      await waitPort(SIGIL_PORT, 'dsh webserver')
      for (const key of scenario.nodes) {
        await startNode(NODES[key], path.join(logDir, `weaved-${key}.log`), startedNodes)
      }
      fs.writeFileSync(gate, 'go\n')
    }
    // A scenario that has to touch the live link itself (a raw WebSocket probe,
    // say) does it here: the server is up, every node is authenticated, and the
    // model's turn has not finished yet.
    during = scenario.during === undefined ? undefined : await scenario.during({ logDir })
    const code = await exited.promise
    if (code !== 0) {
      throw new Error(`dsh exited ${code}; see ${dshErr}`)
    }
  } finally {
    // Every exit path frees the two fixed ports, or the next scenario refuses to
    // start: the nodes and the provider are killed, and a dsh that failed mid-turn
    // is killed and reaped rather than left holding the listener.
    clearTimeout(deadline)
    for (const child of startedNodes) child.kill('SIGKILL')
    provider.kill('SIGKILL')
    dsh.kill('SIGKILL')
    await Promise.race([exited.promise, sleep(5000)])
    await sleep(150)
  }

  auditProviderSurface(
    logDir,
    scenario.id,
    scenario.standard === true,
    scenario.steps.length,
    scenario.child?.steps.length ?? 0,
  )
  const events = readNdjson<DshEvent>(ndjson)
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
