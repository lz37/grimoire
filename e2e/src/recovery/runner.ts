import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as sleep } from 'node:timers/promises'

import { createContext } from '../harness/context.ts'
import { runSync, start } from '../harness/process.ts'
import { configOf, homeOf, rootOf, sigilUrl, stateOf, writeNodeConfig } from '../harness/profile.ts'

import { breakLocalJournal, localReleases, removeLocalAccess } from './local.ts'
import { PostgresRecovery } from './postgres.ts'
import { FIXTURE_DIR, RECOVERY_PROFILE, writeRecoveryProfile } from './profile.ts'
import { startRelay } from './relay.ts'

import type { ChildProcess } from 'node:child_process'

import type { RecoveryBackend } from './options.ts'

const MARKER = 'grimoire-releases-required'

async function freePort(): Promise<number> {
  const server = net.createServer()
  const ready = Promise.withResolvers<void>()
  server.once('error', ready.reject)
  server.listen(0, '127.0.0.1', ready.resolve)
  await ready.promise
  const address = server.address()
  assert(address && typeof address !== 'string')
  const closed = Promise.withResolvers<void>()
  server.close((error) => (error ? closed.reject(error) : closed.resolve()))
  await closed.promise
  return address.port
}

function alive(child: ChildProcess): boolean {
  return child.pid !== undefined && child.exitCode === null && child.signalCode === null
}

async function stop(child: ChildProcess | undefined): Promise<void> {
  if (child === undefined || !alive(child)) return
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

async function until(label: string, probe: () => boolean): Promise<void> {
  const deadline = Date.now() + 40_000
  while (!probe()) {
    if (Date.now() >= deadline) throw new Error(`timeout before ${label}`)
    // oxlint-disable-next-line no-await-in-loop -- Poll the probe before the next backoff.
    await sleep(50)
  }
}

function clone(home: string, destination: string): string {
  fs.cpSync(home, destination, {
    recursive: true,
    verbatimSymlinks: true,
    errorOnExist: true,
    force: false,
  })
  return destination
}

function redactUrls(env: NodeJS.ProcessEnv): (line: string) => string {
  const credentials = new Set<string>()
  for (const value of [env.SCRIBE_POSTGRES_URL, env.SCRIBE_REDIS_URL]) {
    if (!value) continue
    credentials.add(value)
    const password = URL.parse(value)?.password
    if (password) {
      credentials.add(password)
      credentials.add(decodeURIComponent(password))
    }
  }
  return (line) => {
    for (const credential of credentials) line = line.replaceAll(credential, '<redacted>')
    return line
  }
}

/** A disposable profile using the same real dsh/weaved assertions on either medium. */
export async function runRecovery(backend: RecoveryBackend): Promise<number> {
  if (backend === 'scribe' && process.platform !== 'linux') {
    throw new Error('The Scribe recovery drill requires Linux process fencing signals')
  }
  const context = createContext('recovery')
  const { runRoot, dshHome, dsh, weaved } = context
  const logRoot = path.resolve(context.logRoot)
  const node = { alias: 'recovery-node', dir: path.join(runRoot, 'node') }
  const root = rootOf(node)
  const finishJob = () => {
    if (fs.existsSync(root)) fs.writeFileSync(path.join(root, 'finish-job'), '')
  }
  const deployment = `recovery-${randomUUID()}`
  const direnvBin = process.platform === 'linux' ? path.join(runRoot, 'recovery-direnv') : undefined
  const direnvLog = direnvBin === undefined ? undefined : path.join(logRoot, 'direnv.log')
  const env = {
    PATH: process.env.PATH,
    HOME: runRoot,
    TMPDIR: process.env.TMPDIR,
    DSH_TELEMETRY_DISABLED: '1',
    ...(direnvLog === undefined ? {} : { RECOVERY_DIRENV_LOG: direnvLog }),
  }
  const credentials =
    backend === 'scribe'
      ? {
          SCRIBE_POSTGRES_URL: process.env.SCRIBE_POSTGRES_URL,
          SCRIBE_REDIS_URL: process.env.SCRIBE_REDIS_URL,
        }
      : {}
  const redact = redactUrls(credentials)
  const artifact = (name: string) => path.join(logRoot, `${name}.json`)
  const save = (name: string, value: unknown) =>
    fs.writeFileSync(artifact(name), `${JSON.stringify(value)}\n`, { mode: 0o600, flag: 'wx' })
  const read = (name: string): unknown =>
    JSON.parse(fs.readFileSync(artifact(name), 'utf8')) as unknown
  const launch = (command: string, args: string[], label: string, vars: NodeJS.ProcessEnv) => {
    const log = path.join(logRoot, `${label}.log`)
    fs.writeFileSync(log, '', { mode: 0o600, flag: 'wx' })
    const child = start(command, args, { cwd: runRoot, env: vars })
    for (const stream of [child.stdout, child.stderr]) {
      if (stream === null) continue
      createInterface({ input: stream }).on('line', (line) =>
        fs.appendFileSync(log, `${redact(line)}\n`),
      )
    }
    child.on('error', (error) => fs.appendFileSync(log, `${redact(error.message)}\n`))
    return child
  }

  const relay = await startRelay()
  let daemon: ChildProcess | undefined
  let succeeded = false
  try {
    fs.mkdirSync(path.dirname(logRoot), { recursive: true })
    fs.mkdirSync(logRoot, { mode: 0o700 })
    fs.mkdirSync(root, { recursive: true })
    process.once('exit', finishJob)
    fs.writeFileSync(path.join(root, 'hello.txt'), 'holder survived\n')
    fs.writeFileSync(path.join(root, '.envrc'), 'export RECOVERY_ENV=v1\n')
    if (direnvBin !== undefined) {
      fs.copyFileSync(path.join(FIXTURE_DIR, 'direnv.sh'), direnvBin)
      fs.chmodSync(direnvBin, 0o755)
    }
    const pg =
      backend === 'scribe' ? new PostgresRecovery(deployment, process.env, runRoot) : undefined
    const hostPort = await freePort()
    const url = sigilUrl(relay.port)
    const state = stateOf(node)
    const nodeHome = homeOf(node)
    fs.mkdirSync(state, { recursive: true })
    fs.mkdirSync(nodeHome, { recursive: true })
    // The shared identity helper inherits the caller's environment. The node
    // initializer must not receive the controller's Scribe credentials.
    const init = await runSync(
      weaved,
      ['init', '--sigil', url, '--name', node.alias, '--state-dir', state],
      {
        cwd: runRoot,
        env: { ...env, HOME: nodeHome },
        timeout: 30_000,
        killSignal: 'SIGKILL',
      },
    )
    assert.equal(init.code, 0, `weaved init failed: ${init.stderr}`)
    const identity = fs.readFileSync(path.join(state, 'identity.toml'), 'utf8')
    const key = /public_key\s*=\s*"([^"]+)"/u.exec(identity)?.[1]
    assert(key, 'synthetic node identity has no public key')
    writeNodeConfig(node, {
      url,
      description: 'restart verification',
      machine: 'loopback',
      ...(direnvBin === undefined ? {} : { direnvBin }),
    })
    const prepare = (home: string, storageBackend = backend, port = hostPort) =>
      writeRecoveryProfile({
        dshHome: home,
        hostPort: port,
        key,
        nodeAlias: node.alias,
        ...(storageBackend === 'scribe'
          ? { scribe: { deployment, cache: Boolean(credentials.SCRIBE_REDIS_URL) } }
          : {}),
      })
    prepare(dshHome)
    save('initial', { backend, deployment, postgresSchemaPresent: pg?.schemaPresent() })

    const launchNode = (label: string) =>
      launch(weaved, ['--config', configOf(node), '--state-dir', stateOf(node)], label, {
        ...env,
        HOME: homeOf(node),
      })
    daemon = launchNode('weaved')
    const originalNode = daemon
    const hosts: Partial<Record<string, number>> = {}
    const journal = (home: string, phase: string, expected: unknown) => {
      const records = pg === undefined ? localReleases(home) : pg.releases()
      assert.deepEqual(records, expected, `durable journal after ${phase}`)
      save(`storage-${phase}`, records)
    }
    const effectPath = path.join(root, 'effect.log')
    const assertOneEffect = () => assert.equal(fs.readFileSync(effectPath, 'utf8'), 'committed\n')
    const boot = async (
      phase: string,
      home: string,
      exercise: (
        waitFor: (checkpoint: string) => Promise<void>,
        child: ChildProcess,
      ) => Promise<void>,
      storageBackend = backend,
    ) => {
      const child = launch(
        dsh,
        ['--profile', RECOVERY_PROFILE, 'recovery-no-model'],
        `host-${phase}`,
        {
          ...env,
          ...(storageBackend === 'scribe' ? credentials : {}),
          HOME: home,
          DSH_HOME: home,
          RECOVERY_BACKEND: storageBackend,
          RECOVERY_LOG: logRoot,
          RECOVERY_ROOT: root,
          RECOVERY_BOOT: phase,
        },
      )
      const failure = artifact(`failure-${phase}`)
      const check = () => {
        if (fs.existsSync(failure)) throw new Error(redact(fs.readFileSync(failure, 'utf8')))
        assert(alive(child), `controller exited during ${phase}; see host-${phase}.log`)
        assert(daemon && alive(daemon), `weaved exited during ${phase}`)
      }
      try {
        const waitFor = async (checkpoint: string) => {
          await until(checkpoint, () => {
            check()
            return fs.existsSync(artifact(checkpoint))
          })
          const facts = read(checkpoint)
          assert(facts && typeof facts === 'object' && 'pid' in facts && facts.pid === child.pid)
          console.log(`PASS ${backend} ${checkpoint}`)
        }
        assert(child.pid, `could not start ${phase}`)
        assert(!Object.values(hosts).includes(child.pid), 'expected a fresh controller process')
        hosts[phase] = child.pid
        await exercise(waitFor, child)
        check()
      } finally {
        relay.close()
        await stop(child)
        if (storageBackend === 'scribe' && pg !== undefined)
          await until('Scribe writer disconnect', () => !pg.writerActive())
      }
    }
    const reconnect = (phase: string, home: string, storageBackend = backend) =>
      boot(
        phase,
        home,
        async (waitFor) => {
          await waitFor(`ready-${phase}`)
          relay.open(hostPort)
          await waitFor(`verified-${phase}`)
        },
        storageBackend,
      )
    await boot('seed', dshHome, async (waitFor) => {
      await waitFor('mounted-seed')
      relay.open(hostPort)
      await waitFor('shared')
      await until(
        'independently observed side effect',
        () => (fs.statSync(effectPath, { throwIfNoEntry: false })?.size ?? 0) > 0,
      )
      assertOneEffect()
      relay.close()
      await waitFor('offline')
      const shared = read('shared')
      assert(shared && typeof shared === 'object' && 'a' in shared && 'nodeId' in shared)
      assert(typeof shared.a === 'string' && typeof shared.nodeId === 'string')
      journal(dshHome, 'before-crash', [
        [
          JSON.stringify([shared.a, shared.nodeId]),
          { agent: shared.a, node: node.alias, nodeId: shared.nodeId, paused: false },
        ],
      ])
    })
    assert.equal(daemon, originalNode)
    const shared = read('shared')
    assert(
      shared &&
        typeof shared === 'object' &&
        'managed' in shared &&
        typeof shared.managed === 'string',
    )
    const managed = shared.managed
    const expected = read('storage-before-crash')
    journal(dshHome, 'after-crash', expected)
    const snapshot = pg?.snapshot()
    if (snapshot !== undefined)
      fs.writeFileSync(artifact('synthetic-pg-backup'), `${snapshot}\n`, {
        mode: 0o600,
        flag: 'wx',
      })
    const originalHome = path.join(runRoot, 'synthetic-original-volume')
    fs.renameSync(dshHome, originalHome)
    const copy = (phase: string) => clone(originalHome, path.join(runRoot, phase))
    const fault = async (phase: string, exercise: () => Promise<void>) => {
      try {
        await exercise()
      } finally {
        if (pg !== undefined && snapshot !== undefined) pg.restore(snapshot)
      }
      assertOneEffect()
      assert(alive(originalNode), 'the node must survive controller and storage failures')
      if (pg !== undefined) journal(originalHome, `rollback-${phase}`, expected)
    }

    await fault('journal-unavailable', async () => {
      const home = copy('journal-unavailable')
      if (pg === undefined) breakLocalJournal(home)
      else pg.breakJournal()
      await reconnect('journal-unavailable', home)
      journal(home, 'journal-unavailable', expected)
      // The broken journal fences workspace discovery too. Inspect the node
      // through a separate read-only probe that never owns the release intent.
      const observerHome = path.join(runRoot, 'journal-inspect')
      prepare(observerHome, 'local')
      await reconnect('journal-inspect', observerHome, 'local')
    })
    await fault('access-missing', async () => {
      const home = copy('access-missing')
      if (pg === undefined) removeLocalAccess(home, managed)
      else pg.removeAccess(managed)
      await boot('access-missing', home, (waitFor) => waitFor('verified-access-missing'))
      journal(home, 'access-missing', expected)
    })
    if (pg !== undefined) {
      await fault('writer-fence', async () => {
        const replacementHome = path.join(runRoot, 'writer-new')
        await boot('writer-old', copy('writer-old'), async (waitOld, old) => {
          await waitOld('ready-writer-old')
          assert(old.kill('SIGSTOP'), 'could not pause the isolated writer')
          pg.disconnectWriter()
          await until('old Scribe connection fenced', () => !pg.writerActive())
          // The paused process still owns its HTTP listener, not its PG session.
          prepare(replacementHome, backend, await freePort())
          await boot('writer-new', replacementHome, async (waitNew) => {
            await waitNew('verified-writer-new')
            const committed = pg.globalFiles()
            assert(committed.includes('synthetic replacement writer'))
            assert(old.kill('SIGCONT'), 'could not resume the isolated writer')
            save('writer-takeover', { old: old.pid, replacement: true })
            await waitOld('verified-writer-old')
            assert.equal(pg.globalFiles(), committed, 'late writer changed committed Global files')
          })
        })
      })
    }

    const partial = pg === undefined ? 'marker-missing' : 'pg-only'
    const partialHome = path.join(runRoot, partial)
    if (pg === undefined) {
      clone(originalHome, partialHome)
      fs.rmdirSync(path.join(partialHome, MARKER))
    } else {
      prepare(partialHome)
    }
    assert(
      !fs.existsSync(path.join(partialHome, MARKER)),
      'partial restore unexpectedly includes marker',
    )
    save(`before-${partial}`, { marker: false })
    await fault(partial, async () => {
      await boot(partial, partialHome, (waitFor) => waitFor(`verified-${partial}`))
      journal(partialHome, partial, expected)
    })

    const evicted = pg?.clearCache()
    clone(originalHome, dshHome)
    assert(
      fs.statSync(path.join(dshHome, MARKER)).isDirectory(),
      'copy journal and marker together',
    )
    await reconnect('replay', dshHome)
    journal(dshHome, 'replay', [])
    if (evicted !== undefined) {
      const receipt = read('ready-replay')
      assert(receipt && typeof receipt === 'object' && 'cache' in receipt)
      const { cache } = receipt
      assert(
        cache &&
          typeof cache === 'object' &&
          'misses' in cache &&
          'postgresChunks' in cache &&
          typeof cache.misses === 'number' &&
          cache.misses > 0 &&
          typeof cache.postgresChunks === 'number' &&
          cache.postgresChunks > 0,
        'evicted history must be read from PG',
      )
    }
    await reconnect('stale', dshHome)
    journal(dshHome, 'stale', [])
    assertOneEffect()
    assert(alive(originalNode), 'controller crash must not be conflated with node restart')

    finishJob()
    await stop(originalNode)
    daemon = launchNode('weaved-restarted')
    assert(daemon.pid && daemon.pid !== originalNode.pid)
    await reconnect('node-restart', dshHome)
    journal(dshHome, 'node-restart', [])
    assertOneEffect()
    save('summary', {
      backend,
      deployment,
      weaved: originalNode.pid,
      restartedWeaved: daemon.pid,
      hosts,
      links: relay.stats().bridged,
      effects: 1,
      evictedHistoryChunks: evicted,
    })
    console.log(`PASS ${backend} recovery`)
    succeeded = true
    return 0
  } finally {
    relay.close()
    finishJob()
    process.off('exit', finishJob)
    await Promise.all([stop(daemon), relay.stop()])
    if (succeeded) fs.rmSync(runRoot, { recursive: true, force: true })
    else console.log(`preserved synthetic scratch: ${runRoot}`)
    console.log(`artifact: ${logRoot}`)
  }
}
