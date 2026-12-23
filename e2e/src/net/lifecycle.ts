import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { PACKAGE_ROOT } from '../harness/context.ts'
import { finalText, readNdjson, terminalFinal, toolOutcomes } from '../harness/events.ts'
import { isListening, waitPort } from '../harness/ports.ts'
import { start } from '../harness/process.ts'
import { configOf, ensureIdentity, homeOf, stateOf, writeProfile } from '../harness/profile.ts'
import { auditProviderSurface } from '../harness/surface.ts'
import { waitLog } from '../harness/wait.ts'
import { CONTEXT, PROVIDER_PORT, SIGIL_PORT, STANDARD_PATCH } from '../mode/config.ts'
import { headlessPatchBody, writeStandardPatch } from '../mode/patch.ts'

import { processAlive, shellQuote, stopScratchProcesses } from './child-proof.ts'
import { relayLink, waitCondition, watchDisconnect } from './disconnect.ts'
import { logCount } from './egress-isolated.ts'
import { verifyLifecycle, finishChecks } from './lifecycle-checks.ts'
import {
  DISCONNECT_PROBE,
  NODE_ALIAS,
  childSteps,
  childTask,
  parentSteps,
  task,
} from './lifecycle-steps.ts'
import { logRoot } from './profile.ts'

import type { ChildProcess } from 'node:child_process'

import type { DshEvent } from '../harness/events.ts'
import type { Node } from '../harness/profile.ts'

import type { LinkRelay } from './disconnect.ts'
import type { Case } from './profile.ts'

const provider = path.join(PACKAGE_ROOT, 'src', 'servers', 'provider.ts')
const LINK_PORT = 43910
const lifecycleTransforms = fileURLToPath(new URL('./lifecycle-transforms.ts', import.meta.url))

async function stop(proc: ChildProcess | undefined): Promise<void> {
  if (!proc || proc.exitCode !== null || proc.signalCode !== null) return
  const done = Promise.withResolvers<void>()
  proc.once('close', () => done.resolve())
  proc.kill('SIGTERM')
  const timer = setTimeout(() => proc.kill('SIGKILL'), 3000)
  await done.promise
  clearTimeout(timer)
}

function spawnLogged(
  command: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  logFile: string,
): ChildProcess {
  fs.mkdirSync(path.dirname(logFile), { recursive: true })
  const fd = fs.openSync(logFile, 'w')
  try {
    return start(command, args, { cwd, env, stdio: ['ignore', fd, fd] })
  } finally {
    fs.closeSync(fd)
  }
}

function writeNodeConfigWithDirenv(node: Node, url: string, direnvBin: string): void {
  const toml = [
    `name = "${node.alias}"`,
    `sigil = "${url}"`,
    'description = "lifecycle facts"',
    'machine = "lifecycle-lab"',
    'global_shell = true',
    '',
    '[environment]',
    'direnv = true',
    `direnv_bin = ${JSON.stringify(direnvBin)}`,
    'direnv_timeout_ms = 5000',
    '',
    '[shells]',
    `bash = ${JSON.stringify(fs.realpathSync('/bin/bash'))}`,
    `sh = ${JSON.stringify(fs.realpathSync('/bin/sh'))}`,
    '',
  ].join('\n')
  fs.writeFileSync(configOf(node), toml)
}

const lifecycleCase = async (test: Case): Promise<void> => {
  const id = test.id
  const dir = test.dir
  const logs = path.join(logRoot, id)
  fs.mkdirSync(logs, { recursive: true })
  const node: Node = { alias: NODE_ALIAS, dir: path.join(dir, 'node') }
  const root = path.join(node.dir, 'root')
  const proj = path.join(root, 'proj')
  const sub = path.join(proj, 'sub')
  const outside = path.join(root, 'outside')
  const childProj = path.join(root, 'childws')
  const direnv = path.join(dir, 'fake-direnv')
  for (const folder of [root, proj, sub, outside, childProj])
    fs.mkdirSync(folder, { recursive: true })
  fs.writeFileSync(
    direnv,
    `#!/bin/sh\nprintf '%s' '{"LIFECYCLE_PROJECT_MARKER":"from-direnv","GRIMOIRE_TARGET":"node:spoofed-by-direnv"}'\n`,
  )
  fs.chmodSync(direnv, 0o755)

  for (const port of [PROVIDER_PORT, SIGIL_PORT, LINK_PORT]) {
    assert(!(await isListening(port)), `busy port ${port}`)
  }

  const url = `ws://127.0.0.1:${LINK_PORT}/sigil`
  const key = await ensureIdentity(node, CONTEXT.weaved, url)
  writeNodeConfigWithDirenv(node, url, direnv)

  const dshHome = path.join(dir, 'dsh-home')
  const config = {
    trusted: [{ name: NODE_ALIAS, key }],
    lsp: { configHints: false },
  }
  writeProfile({
    dshHome,
    name: 'headless',
    bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-headless', 'dsh-grimoire'],
    generator: 'e2e/src/net/lifecycle.ts',
    linkPlugin: true,
    patchBody: `${headlessPatchBody()}\n- id: dsh-grimoire\n  config: ${JSON.stringify(config)}\n`,
  })
  writeStandardPatch()

  const fill = (value: unknown): unknown => {
    if (typeof value === 'string')
      return value
        .replaceAll('CHILD_PROJECT_DIR', childProj)
        .replaceAll('PROJECT_DIR', proj)
        .replaceAll('OUTSIDE_DIR', outside)
        .replaceAll('ROOT_SH', shellQuote(root))
        .replaceAll('ROOT_DIR', root)
    if (Array.isArray(value)) return value.map(fill)
    if (value !== null && typeof value === 'object')
      return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, fill(item)]))
    return value
  }
  const steps = fill(parentSteps) as typeof parentSteps
  const child = fill(childSteps) as typeof childSteps
  const gate = path.join(dir, 'go')
  const script = path.join(dir, 'steps.json')
  const dshOut = path.join(dir, 'dsh.stdout.log')
  const dshErr = path.join(dir, 'dsh.stderr.log')
  fs.writeFileSync(script, JSON.stringify({ steps, child: { task: childTask, steps: child } }))

  const env = { PATH: process.env.PATH, HOME: dir, DSH_TELEMETRY_DISABLED: '1' }
  const nodeLog = path.join(dir, 'weaved.log')
  let providerProc: ChildProcess | undefined
  let dshProc: ChildProcess | undefined
  let nodeProc: ChildProcess | undefined
  let link: LinkRelay | undefined
  let watcherError: unknown
  let disconnectWatcher: Promise<void> | undefined
  let cancelled = false
  const cleanup = () => stopScratchProcesses(root)
  process.once('exit', cleanup)
  try {
    providerProc = spawnLogged(
      CONTEXT.nodeBin,
      [provider, script, dir, id, String(PROVIDER_PORT), lifecycleTransforms],
      dir,
      { ...env, E2E_GATE: gate },
      path.join(dir, 'provider.log'),
    )
    await waitPort(PROVIDER_PORT, 'scripted provider')

    const outFd = fs.openSync(dshOut, 'w')
    const errFd = fs.openSync(dshErr, 'w')
    try {
      dshProc = start(
        CONTEXT.dsh,
        ['--profile', 'headless', '--patch', STANDARD_PATCH, '--json', task],
        {
          cwd: dir,
          timeout: 120_000,
          killSignal: 'SIGKILL',
          stdio: ['ignore', outFd, errFd],
          env: {
            ...env,
            DSH_HOME: dshHome,
            TMPDIR: dir,
            DSH_LOCAL_API_KEY: 'stub-token',
          },
        },
      )
    } finally {
      fs.closeSync(outFd)
      fs.closeSync(errFd)
    }
    const exited = Promise.withResolvers<number | null>()
    dshProc.once('close', exited.resolve)
    await waitPort(SIGIL_PORT, 'dsh sigil')

    link = await relayLink(LINK_PORT, SIGIL_PORT)
    nodeProc = spawnLogged(
      CONTEXT.weaved,
      ['--config', configOf(node), '--state-dir', stateOf(node)],
      dir,
      {
        PATH: process.env.PATH,
        HOME: homeOf(node),
        LIFECYCLE_DAEMON_ONLY: 'daemon-only-marker',
        GRIMOIRE_TARGET: 'daemon-spoof',
      },
      nodeLog,
    )
    await waitLog(nodeLog, 'authenticated', `${NODE_ALIAS} authenticated`)

    const activeLink = link
    disconnectWatcher = watchDisconnect({
      readyFile: path.join(proj, 'disconnect-ready.txt'),
      observedFile: path.join(root, 'disconnect-observed'),
      reconnectFile: path.join(root, 'reconnect-ready'),
      fgPidFile: path.join(proj, 'disconnect-fg.pid'),
      shellPidFile: path.join(proj, 'disconnect-fg-group.pid'),
      nodeLog,
      dshOut,
      probe: DISCONNECT_PROBE,
      link: activeLink,
      stopped: () => cancelled,
    })
    disconnectWatcher.catch((error: unknown) => {
      if (!cancelled) {
        watcherError = error
        dshProc?.kill('SIGKILL')
      }
    })

    fs.writeFileSync(gate, 'go')
    const code = await exited.promise
    await disconnectWatcher.catch(() => undefined)
    if (watcherError !== undefined) throw watcherError
    assert.notEqual(code, null, `${id}: dsh killed`)
    assert.equal(code, 0, `${id}: dsh failed`)
    const events = readNdjson<DshEvent>(dshOut)
    const rows = toolOutcomes(events)
    assert(terminalFinal(events), `${id}: no committed final`)
    assert.equal(finalText(events), 'lifecycle complete')
    auditProviderSurface(dir, id, false, steps.length, child.length)

    const nodeAlive = nodeProc.exitCode === null && nodeProc.signalCode === null
    const authLines = logCount(nodeLog, 'weaved: authenticated')
    const { checks, evidence } = verifyLifecycle({
      id,
      dir,
      rows,
      nodeLog,
      nodeAlive,
      authLines,
      dropped: activeLink.dropped(),
    })
    fs.writeFileSync(
      path.join(dir, 'tool-calls.jsonl'),
      rows.map((row) => JSON.stringify(row)).join('\n') + '\n',
    )
    fs.writeFileSync(logs + '/lifecycle-evidence.json', `${JSON.stringify(evidence, null, 2)}\n`)
    finishChecks(checks, logs)
  } finally {
    cancelled = true
    try {
      await Promise.all([stop(dshProc), stop(nodeProc), stop(providerProc)])
      await disconnectWatcher?.catch(() => undefined)
      await link?.close()
    } finally {
      process.off('exit', cleanup)
      const stopped = cleanup()
      await waitCondition(
        () => stopped.every((pid) => !processAlive(pid)),
        'scratch cleanup',
        1000,
        () => false,
      )
    }
    for (const file of fs.readdirSync(dir)) {
      if (
        !file.endsWith('.log') &&
        !file.endsWith('.ndjson') &&
        !file.startsWith(`${id}-request`) &&
        !['surface.json', 'tool-calls.jsonl'].includes(file)
      )
        continue
      fs.copyFileSync(path.join(dir, file), path.join(logs, file))
    }
  }
}

/** R3 cases for the registered net CLI. */
export const lifecycleCases: Record<string, (test: Case) => Promise<void>> = {
  lifecycle: lifecycleCase,
}
