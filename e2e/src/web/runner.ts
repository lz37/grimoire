import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { createInterface } from 'node:readline'

import { object } from '../harness/arguments.ts'
import { PACKAGE_ROOT } from '../harness/context.ts'
import { isListening } from '../harness/ports.ts'
import { runSync, start } from '../harness/process.ts'
import { homeOf } from '../harness/profile.ts'
import { sleep } from '../harness/wait.ts'
import { endpoint } from '../net/endpoint.ts'

import {
  compose,
  DSH_VERSION,
  fixture,
  installMcp,
  nodeSandbox,
  PROVIDER_PORT,
  seedNode,
  WEB_PORT,
} from './fixture.ts'
import { CHILD_TASK } from './scenarios.ts'

import type { Node } from '../harness/profile.ts'

const HOST = '127.0.0.1'
const WEB_ORIGIN = `http://${HOST}:${WEB_PORT}`
const WEB_ENTRY_LABEL = 'dsh web: '
const PROVIDER = path.join(PACKAGE_ROOT, 'src', 'servers', 'provider.ts')
const TRANSFORMS = path.join(PACKAGE_ROOT, 'src', 'web', 'transforms.ts')

interface Group {
  check(): void
  stop(): Promise<void>
}

function launch(
  command: string,
  args: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  log: string,
  keepStdout?: (line: string) => boolean,
): Group {
  const fd = fs.openSync(log, 'ax', 0o600)
  try {
    // One group per service; the isolated node PID namespaces also own their jobs.
    const child = start(command, args, {
      cwd,
      env,
      detached: true,
      stdio: ['ignore', keepStdout === undefined ? fd : 'pipe', fd],
    })
    if (keepStdout !== undefined && child.stdout) {
      createInterface({ input: child.stdout, crlfDelay: Infinity }).on('line', (line) => {
        if (keepStdout(line)) fs.appendFileSync(log, `${line}\n`)
      })
    }
    const closed = Promise.withResolvers<void>()
    let failed = false
    child.once('error', () => {
      failed = true
    })
    child.once('close', closed.resolve)
    function killGroup(signal: NodeJS.Signals) {
      if (child.pid === undefined) return
      try {
        process.kill(-child.pid, signal)
      } catch (error) {
        if (!object(error) || error.code !== 'ESRCH') throw error
      }
    }
    return {
      check() {
        if (failed || child.exitCode !== null || child.signalCode !== null) {
          throw new Error(`Fixture service stopped; see the private log ${log}`)
        }
      },
      async stop() {
        killGroup('SIGTERM')
        const timer = setTimeout(() => killGroup('SIGKILL'), 2000)
        try {
          await closed.promise
        } finally {
          clearTimeout(timer)
          killGroup('SIGKILL')
        }
      },
    }
  } finally {
    fs.closeSync(fd)
  }
}

async function ready<T>(
  group: Group,
  label: string,
  signal: AbortSignal,
  inspect: () => T | undefined,
): Promise<T> {
  const deadline = Date.now() + 30_000
  while (Date.now() < deadline) {
    signal.throwIfAborted()
    group.check()
    const value = inspect()
    if (value !== undefined) return value
    // oxlint-disable-next-line no-await-in-loop -- Poll the browser fixture before the next wait.
    await sleep(100)
  }
  throw new Error(`Timed out waiting for ${label}; see the private evidence directory`)
}

export async function runWeb(scratch: string, signal: AbortSignal) {
  const ports = [WEB_PORT, PROVIDER_PORT]
  const occupied = (await Promise.all(ports.map(isListening))).findIndex(Boolean)
  if (occupied !== -1) throw new Error(`Fixture port ${ports[occupied]} is already in use`)
  const layout = fixture(scratch)
  const { hostHome, dshHome, runtime, a, b, projects, control, evidence } = layout
  const dsh = process.env.DSH_BIN ?? 'dsh'
  const env = { PATH: process.env.PATH, HOME: hostHome, TMPDIR: runtime, LANG: 'C.UTF-8' }
  const version = await runSync(dsh, ['--version'], {
    cwd: hostHome,
    env: { ...env, DSH_HOME: dshHome },
    timeout: 10_000,
    killSignal: 'SIGKILL',
  })
  if (version.code !== 0 || version.stdout.trim() !== DSH_VERSION) {
    throw new Error(`Use the pinned dsh ${DSH_VERSION} from the project devshell`)
  }
  signal.throwIfAborted()
  const sandbox = nodeSandbox()
  const nodes = await Promise.all(
    [a, b].map((node) => seedNode(node, sandbox.weaved, { ...env, HOME: homeOf(node) })),
  )
  compose(dshHome, nodes)
  const scenario = path.join(runtime, 'scenario.json')
  // Use the existing wire/capture server; the transform chooses the turn from its history.
  const steps = Array.from({ length: 256 }, () => ({ transform: 'web' }))
  fs.writeFileSync(scenario, JSON.stringify({ steps, child: { task: CHILD_TASK, steps } }))

  let provider: Group | undefined
  let host: Group | undefined
  let first: Group | undefined
  let second: Group | undefined
  let secondAttempt = 0
  const peer = await endpoint(path.join(evidence, 'receiver.ndjson'), 'web_handoff', 'json')
  const providerGate = path.join(runtime, 'nodes-ready')
  const offline = path.join(control, 'web-b.offline')
  const webLog = path.join(evidence, 'dsh.log')
  const firstLog = path.join(evidence, 'web-a.log')
  const providerLog = path.join(evidence, 'provider.log')
  function bootNode(node: Node, log: string) {
    return launch(
      'bwrap',
      sandbox.argv(node),
      homeOf(node),
      {
        HOME: homeOf(node),
        TMPDIR: '/tmp',
        PATH: '/bin',
        LANG: env.LANG,
        ...(node === a ? { [peer.variable]: peer.secret } : {}),
      },
      log,
    )
  }
  const authenticated = (node: Group, log: string) =>
    ready(node, 'weaved authentication', signal, () =>
      fs.readFileSync(log, 'utf8').includes('weaved: authenticated;') ? true : undefined,
    )
  const bootSecond = () => {
    const log = path.join(evidence, `web-b-${String(++secondAttempt)}.log`)
    const node = bootNode(b, log)
    second = node
    return authenticated(node, log)
  }
  try {
    signal.throwIfAborted()
    installMcp(projects.alpha.path, peer)
    provider = launch(
      process.execPath,
      [PROVIDER, scenario, evidence, 'web', String(PROVIDER_PORT), TRANSFORMS],
      hostHome,
      { ...env, E2E_GATE: providerGate, E2E_WEB_CONTROL: control },
      providerLog,
    )
    await ready(provider, 'loopback provider', signal, () =>
      fs.readFileSync(providerLog, 'utf8').includes(`provider listening on ${PROVIDER_PORT} (`)
        ? true
        : undefined,
    )
    let publishedUrl: URL | null | undefined
    host = launch(
      dsh,
      ['--profile', 'web', '--host', HOST, '--port', String(WEB_PORT), '--no-open'],
      hostHome,
      { ...env, DSH_HOME: dshHome, DSH_LOCAL_API_KEY: randomUUID(), DSH_TELEMETRY_DISABLED: '1' },
      webLog,
      (line) => {
        if (!line.startsWith(WEB_ENTRY_LABEL)) return true
        publishedUrl = URL.parse(line.slice(WEB_ENTRY_LABEL.length))
        return false
      },
    )
    const browserUrl = await ready(host, 'authenticated Web launch', signal, () => {
      if (publishedUrl === undefined) return undefined
      if (
        publishedUrl?.origin !== WEB_ORIGIN ||
        publishedUrl.pathname !== '/' ||
        !publishedUrl.searchParams.get('token')
      ) {
        throw new Error('dsh did not publish a loopback authenticated browser URL')
      }
      return publishedUrl.href
    })
    first = bootNode(a, firstLog)
    await Promise.all([authenticated(first, firstLog), bootSecond()])
    signal.throwIfAborted()
    provider.check()
    host.check()
    fs.writeFileSync(providerGate, 'go\n')

    const readyFile = path.join(layout.scratch, 'ready.json')
    fs.writeFileSync(
      `${readyFile}.new`,
      JSON.stringify(
        { browserUrl, dshVersion: DSH_VERSION, hostHome, projects, nodes, evidence, control },
        null,
        2,
      ) + '\n',
      { mode: 0o600, flag: 'wx' },
    )
    fs.renameSync(`${readyFile}.new`, readyFile)
    console.log(`Web fixture ready; read ${readyFile} privately. Ctrl-C stops the fixture.`)

    while (!signal.aborted) {
      provider.check()
      host.check()
      first.check()
      const down = fs.existsSync(offline)
      if (down && second !== undefined) {
        // oxlint-disable-next-line no-await-in-loop -- Stop the offline second node before polling again.
        await second.stop()
        second = undefined
      } else if (!down && second === undefined) {
        // oxlint-disable-next-line no-await-in-loop -- Boot the second node before polling health again.
        await bootSecond()
      } else {
        second?.check()
      }
      // oxlint-disable-next-line no-await-in-loop -- Poll the offline marker before the next interval.
      await sleep(150)
    }
  } finally {
    // Give the host a chance to release its real leases while the nodes are live.
    try {
      await host?.stop()
    } finally {
      try {
        await Promise.all([first?.stop(), second?.stop(), provider?.stop()])
      } finally {
        peer.close()
      }
    }
  }
}
