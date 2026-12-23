import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test, { after } from 'node:test'

import { CONTEXT } from '../mode/config.ts'

import {
  childProofProven,
  childReadyCheckShell,
  childTerminationShell,
  parseChildProof,
  parseReadyPid,
  shellQuote,
  processAlive,
  stopScratchProcesses,
} from './child-proof.ts'
import { watchDisconnect } from './disconnect.ts'

import type { DisconnectPhase } from './disconnect.ts'

after(() => {
  fs.rmSync(CONTEXT.runRoot, { recursive: true, force: true })
})

async function raceWatcher(phase: Promise<void>, watcher: Promise<void>): Promise<void> {
  await Promise.race([
    phase,
    watcher.then(
      () => {
        throw new Error('disconnect watcher settled before phase')
      },
      (error: unknown) => {
        throw error
      },
    ),
  ])
}

function phaseTracker() {
  const waiters = new Map<DisconnectPhase, () => void>()
  return {
    wait(phase: DisconnectPhase): Promise<void> {
      const { promise, resolve } = Promise.withResolvers<void>()
      waiters.set(phase, resolve)
      return promise
    },
    onPhase(phase: DisconnectPhase): void {
      waiters.get(phase)?.()
      waiters.delete(phase)
    },
  }
}

void test('shellQuote keeps spaces and single quotes as one shell word', () => {
  const raw = "/tmp/lifecycle dir/it's-root"
  const quoted = shellQuote(raw)
  assert.equal(quoted, "'/tmp/lifecycle dir/it'\\''s-root'")
  const result = spawnSync('/bin/bash', ['-c', `printf '%s' ${quoted}`], {
    encoding: 'utf8',
  })
  assert.equal(result.status, 0)
  assert.equal(result.stdout, raw)
})

void test('child proof rejects stale readiness, missing PIDs and stalled survivors', () => {
  assert.equal(
    childProofProven(
      'job-late-pid=123\njob-late-ready=yes\njob-late-dead=yes\njob-late-absent\n',
      'job-late',
    ),
    true,
  )
  assert.equal(
    childProofProven(
      'job-late-pid=123\njob-late-ready=yes\njob-late-dead=no\njob-late-absent\n',
      'job-late',
    ),
    false,
  )
  assert.equal(
    childProofProven('job-late-ready=yes\njob-late-dead=yes\njob-late-absent\n', 'job-late'),
    false,
  )
  assert.equal(
    childProofProven(
      'job-late-pid=123\njob-late-ready=yes\njob-late-dead=no\njob-late-present\n',
      'job-late',
    ),
    false,
  )
  assert.equal(parseReadyPid('[exit 0]\njob-ready pid=321', 'job-ready'), 321)
  assert.equal(parseReadyPid('[exit 0]\njob-not-ready', 'job-ready'), undefined)
  assert.equal(parseChildProof('job-late-pid=0\njob-late-ready=yes', 'job-late').pid, undefined)
})

void test('cleanup stops detached waiters but ignores stale PID files for processes outside the root', async (t) => {
  const root = fs.mkdtempSync(path.join(CONTEXT.runRoot, 'ownership-'))
  const outside = spawn('sleep', ['15'], { stdio: 'ignore', cwd: CONTEXT.runRoot, detached: true })
  const inside = spawn('sleep', ['15'], { stdio: 'ignore', cwd: root, detached: true })
  t.after(() => {
    outside.kill('SIGKILL')
    inside.kill('SIGKILL')
  })
  assert.ok(inside.pid && outside.pid)
  fs.writeFileSync(path.join(root, 'stale.pid'), String(outside.pid))
  const exited = new Promise<NodeJS.Signals | null>((resolve) => {
    inside.once('exit', (_, signal) => resolve(signal))
  })
  assert.deepEqual(stopScratchProcesses(root), [inside.pid])
  assert.equal(await exited, 'SIGKILL')
  assert.ok(processAlive(outside.pid))
})

void test('child gates do not publish readiness before fork or pass a surviving child', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lifecycle-gates-'))
  try {
    const ready = path.join(dir, 'job-ready.txt')
    const pidFile = path.join(dir, 'job-late.pid')
    const trigger = path.join(dir, 'cancel-observed')
    const marker = path.join(dir, 'job-late.txt')
    fs.writeFileSync(ready, 'ready\n')
    const readyScript = (attempts: number) =>
      childReadyCheckShell({
        label: 'job-ready',
        missing: 'job-not-ready',
        readyFile: shellQuote(ready),
        pidFile: shellQuote(pidFile),
        attempts,
        interval: '0.01',
      })
    let run = spawnSync('/bin/bash', ['-c', readyScript(2)], { encoding: 'utf8' })
    assert.equal(run.status, 0)
    assert.equal(run.stdout.trim(), 'job-not-ready')
    assert.equal(parseReadyPid(run.stdout, 'job-ready'), undefined)

    fs.writeFileSync(pidFile, `${process.pid}\n`)
    run = spawnSync('/bin/bash', ['-c', readyScript(2)], { encoding: 'utf8' })
    assert.equal(run.status, 0)
    assert.equal(parseReadyPid(run.stdout, 'job-ready'), process.pid)
    assert.equal(run.stdout.trim(), `job-ready pid=${process.pid}`)

    const termination = (attempts: number) =>
      childTerminationShell({
        label: 'job-late',
        trigger: shellQuote(trigger),
        pidFile: shellQuote(pidFile),
        readyFile: shellQuote(ready),
        markerFile: shellQuote(marker),
        attempts,
        interval: '0.01',
      })
    run = spawnSync('/bin/bash', ['-c', termination(3)], { encoding: 'utf8' })
    assert.equal(run.status, 0)
    assert.equal(fs.existsSync(trigger), true)
    assert.equal(parseChildProof(run.stdout, 'job-late').dead, false)
    assert.equal(childProofProven(run.stdout, 'job-late'), false)

    const exited = spawnSync(process.execPath, ['-e', 'process.exit(0)'])
    assert(exited.pid > 0)
    fs.writeFileSync(pidFile, `${exited.pid}\n`)
    run = spawnSync('/bin/bash', ['-c', termination(3)], { encoding: 'utf8' })
    assert.equal(run.status, 0)
    assert.equal(parseChildProof(run.stdout, 'job-late').ready, true)
    assert.equal(parseChildProof(run.stdout, 'job-late').dead, true)
    assert.equal(childProofProven(run.stdout, 'job-late'), true)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

void test('disconnect waits for observed EOF, foreground death, failed reconnects and fresh auth', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lifecycle-watch-'))
  const child = spawn(process.execPath, ['-e', 'process.stdin.resume()'], {
    stdio: ['pipe', 'ignore', 'ignore'],
  })
  const childPid = child.pid
  assert(childPid !== undefined)
  const closed = Promise.withResolvers<void>()
  child.once('close', () => closed.resolve())
  const ready = path.join(dir, 'disconnect-ready.txt')
  const observed = path.join(dir, 'disconnect-observed')
  const reconnect = path.join(dir, 'reconnect-ready')
  const pidFile = path.join(dir, 'disconnect-fg.pid')
  const nodeLog = path.join(dir, 'weaved.log')
  const dshOut = path.join(dir, 'dsh.stdout.log')
  let blockCalls = 0
  let allowCalls = 0
  const link = {
    block() {
      blockCalls += 1
    },
    allow() {
      allowCalls += 1
    },
  }
  try {
    fs.writeFileSync(ready, 'ready\n')
    fs.writeFileSync(pidFile, `${childPid}\n`)
    fs.writeFileSync(nodeLog, 'weaved: authenticated; heartbeat ping 1 ms / pong timeout 2 ms\n')
    fs.writeFileSync(dshOut, '')
    const tracker = phaseTracker()
    const blocked = tracker.wait('blocked')
    const disconnected = tracker.wait('disconnected')
    const terminated = tracker.wait('terminated')
    const observedPhase = tracker.wait('observed')
    const probePhase = tracker.wait('probe')
    const reconnectsFailed = tracker.wait('reconnects-failed')
    const allowed = tracker.wait('allowed')
    const authenticated = tracker.wait('authenticated')
    const readyPhase = tracker.wait('ready')
    const watcher = watchDisconnect({
      readyFile: ready,
      observedFile: observed,
      reconnectFile: reconnect,
      fgPidFile: pidFile,
      nodeLog,
      dshOut,
      probe: 'lifecycle-offline-probe',
      link,
      stopped: () => false,
      timeoutMs: 5000,
      onPhase: (phase) => tracker.onPhase(phase),
    })
    await raceWatcher(blocked, watcher)
    assert.equal(blockCalls, 1)
    assert.equal(fs.existsSync(observed), false)

    fs.appendFileSync(
      dshOut,
      `${JSON.stringify({
        type: 'tool_call',
        callId: 'fg',
        tool: 'shell',
        input: { command: "printf 'fg-disconnect-start\\n'" },
      })}\n${JSON.stringify({
        type: 'tool_result',
        callId: 'fg',
        status: 'completed',
        result: 'node_offline: link lost',
      })}\n`,
    )
    assert.equal(fs.existsSync(observed), false)

    fs.appendFileSync(
      nodeLog,
      'weaved: sigil dropped the socket without a close frame\nweaved: reconnecting in 1000 ms\n',
    )
    await raceWatcher(disconnected, watcher)
    assert.equal(fs.existsSync(observed), false)

    child.kill('SIGKILL')
    await closed.promise
    await raceWatcher(terminated, watcher)
    await raceWatcher(observedPhase, watcher)
    assert.equal(fs.existsSync(observed), true)

    fs.appendFileSync(
      dshOut,
      `${JSON.stringify({
        type: 'tool_call',
        callId: 'probe',
        tool: 'shell',
        input: { command: "printf 'lifecycle-offline-probe\\n'" },
      })}\n${JSON.stringify({
        type: 'tool_result',
        callId: 'probe',
        status: 'completed',
        result: 'node_offline: link lost',
      })}\n`,
    )
    await raceWatcher(probePhase, watcher)
    fs.appendFileSync(
      nodeLog,
      'weaved: cannot connect to ws://127.0.0.1:43910/sigil: refused\nweaved: reconnecting in 2000 ms\n',
    )
    assert.equal(allowCalls, 0)
    fs.appendFileSync(
      nodeLog,
      'weaved: cannot connect to ws://127.0.0.1:43910/sigil: refused\nweaved: reconnecting in 4000 ms\n',
    )
    await raceWatcher(reconnectsFailed, watcher)
    await raceWatcher(allowed, watcher)
    assert.equal(allowCalls, 1)
    assert.equal(fs.existsSync(reconnect), false)

    fs.appendFileSync(nodeLog, 'weaved: authenticated; heartbeat ping 1 ms / pong timeout 2 ms\n')
    await raceWatcher(authenticated, watcher)
    await raceWatcher(readyPhase, watcher)
    await watcher
    assert.equal(blockCalls, 1)
    assert.equal(allowCalls, 1)
    assert.equal(fs.readFileSync(reconnect, 'utf8').trim(), 'ready')
  } finally {
    child.kill('SIGKILL')
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

void test('disconnect refuses to block without a ready child PID', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lifecycle-ready-'))
  const ready = path.join(dir, 'disconnect-ready.txt')
  const observed = path.join(dir, 'disconnect-observed')
  const reconnect = path.join(dir, 'reconnect-ready')
  const pidFile = path.join(dir, 'disconnect-fg.pid')
  const shellPidFile = path.join(dir, 'disconnect-fg-group.pid')
  const nodeLog = path.join(dir, 'weaved.log')
  const dshOut = path.join(dir, 'dsh.stdout.log')
  let blockCalls = 0
  const link = {
    block() {
      blockCalls += 1
    },
    allow() {},
  }
  const options = {
    readyFile: ready,
    observedFile: observed,
    reconnectFile: reconnect,
    fgPidFile: pidFile,
    shellPidFile,
    nodeLog,
    dshOut,
    probe: 'lifecycle-offline-probe',
    link,
    stopped: () => false,
    timeoutMs: 500,
  }
  try {
    fs.writeFileSync(ready, 'missing-child\n')
    await assert.rejects(watchDisconnect(options), /child not ready/u)
    assert.equal(blockCalls, 0)

    fs.writeFileSync(ready, 'ready\n')
    await assert.rejects(watchDisconnect(options), /pid missing or invalid/u)
    assert.equal(blockCalls, 0)

    fs.writeFileSync(pidFile, `${process.pid}\n`)
    await assert.rejects(watchDisconnect(options), /shell pid missing or invalid/u)
    assert.equal(blockCalls, 0)
    assert.equal(fs.existsSync(observed), false)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
