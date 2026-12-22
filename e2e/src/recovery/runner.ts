import assert from 'node:assert/strict'
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

import { createContext } from '../harness/context.ts'
import { start } from '../harness/process.ts'
import {
  configOf,
  ensureIdentity,
  homeOf,
  rootOf,
  sigilUrl,
  stateOf,
  writeNodeConfig,
} from '../harness/profile.ts'

import { RECOVERY_PROFILE, writeRecoveryProfile } from './profile.ts'
import { startRelay } from './relay.ts'

import type { ChildProcess } from 'node:child_process'

async function freePort(): Promise<number> {
  const server = net.createServer()
  const ready = Promise.withResolvers<void>()
  server.once('error', ready.reject)
  server.listen(0, '127.0.0.1', ready.resolve)
  await ready.promise
  const address = server.address()
  assert(address && typeof address !== 'string')
  server.close()
  return address.port
}

async function stop(child: ChildProcess | undefined): Promise<void> {
  if (!child || child.exitCode !== null || child.signalCode !== null) return
  const done = Promise.withResolvers<void>()
  child.once('exit', () => done.resolve())
  child.kill('SIGKILL')
  const timer = setTimeout(() => done.reject(new Error(`cannot reap ${String(child.pid)}`)), 5000)
  try {
    await done.promise
  } finally {
    clearTimeout(timer)
  }
}

/** One real node behind a cuttable local link, and three separate dsh hosts. */
export async function runRecovery(): Promise<number> {
  const { runRoot, dshHome, logRoot, dsh, weaved } = createContext('recovery')
  const node = { alias: 'recovery-node', dir: path.join(runRoot, 'node') }
  const root = rootOf(node)
  fs.mkdirSync(root, { recursive: true })
  fs.writeFileSync(path.join(root, 'hello.txt'), 'holder survived\n')
  fs.mkdirSync(logRoot, { recursive: true })
  const file = (name: string) => path.join(logRoot, `${name}.json`)
  const env = {
    PATH: process.env.PATH,
    HOME: runRoot,
    DSH_HOME: dshHome,
    DSH_TELEMETRY_DISABLED: '1',
    RECOVERY_ROOT: root,
    RECOVERY_LOG: logRoot,
  }
  const launch = (command: string, args: string[], label: string, vars: NodeJS.ProcessEnv) => {
    const fd = fs.openSync(path.join(logRoot, `${label}.log`), 'w')
    try {
      return start(command, args, { cwd: runRoot, env: vars, stdio: ['ignore', fd, fd] })
    } finally {
      fs.closeSync(fd)
    }
  }
  const hostPort = await freePort()
  const relay = await startRelay()
  let host: ChildProcess | undefined
  let daemon: ChildProcess | undefined
  const pids: number[] = []
  const storage = path.join(dshHome, 'storages', 'grimoire_releases.json')
  const checkpoint = async (name: string) => {
    const deadline = Date.now() + 40_000
    while (!fs.existsSync(file(name))) {
      if (fs.existsSync(file('failure'))) throw new Error(fs.readFileSync(file('failure'), 'utf8'))
      for (const child of [daemon, host]) {
        if (child?.exitCode !== null || child.signalCode !== null)
          throw new Error(`process exited before ${name}`)
      }
      if (Date.now() >= deadline) throw new Error(`timeout before ${name}`)
      await sleep(50)
    }
    console.log(`PASS ${name}: ${fs.readFileSync(file(name), 'utf8')}`)
  }
  try {
    const url = sigilUrl(relay.port)
    const key = await ensureIdentity(node, weaved, url)
    writeNodeConfig(node, {
      url,
      description: 'restart verification',
      machine: 'loopback',
    })
    writeRecoveryProfile({ dshHome, hostPort, key, nodeAlias: node.alias })
    daemon = launch(weaved, ['--config', configOf(node), '--state-dir', stateOf(node)], 'weaved', {
      ...env,
      HOME: homeOf(node),
    })
    for (const boot of [1, 2, 3]) {
      host = launch(dsh, ['--profile', RECOVERY_PROFILE, 'recovery-no-model'], `host-${boot}`, {
        ...env,
        RECOVERY_BOOT: String(boot),
      })
      assert(host.pid)
      pids.push(host.pid)
      if (boot !== 1) await checkpoint(`restored-${boot}`)
      relay.open(hostPort)
      if (boot === 1) {
        await checkpoint('shared')
        relay.close()
        await checkpoint('offline')
      } else {
        await checkpoint(`verified-${boot}`)
        relay.close()
      }
      // A process kill (not graceful unload) tests the *committed* journal,
      // without disposing the surviving host's other live Agent.
      await stop(host)
      fs.copyFileSync(storage, file(`storage-${boot}`))
      assert.equal(daemon.exitCode, null)
      assert.equal(daemon.signalCode, null)
    }
    const summary = { weaved: daemon.pid, hosts: pids, links: relay.stats().bridged }
    fs.writeFileSync(file('summary'), JSON.stringify(summary) + '\n')
    console.log('PASS recovery', summary)
    return 0
  } finally {
    await Promise.all([stop(host), stop(daemon), relay.stop()])
    console.log(`artifact: ${logRoot}`)
  }
}
