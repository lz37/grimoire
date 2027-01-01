import fs from 'node:fs'
import net from 'node:net'

import { object } from '../harness/arguments.ts'
import { readNdjson } from '../harness/events.ts'

import { processAlive } from './child-proof.ts'
import { logCount } from './egress-isolated.ts'

import type { DshEvent } from '../harness/events.ts'

export interface LinkRelay {
  block(): void
  allow(): void
  dropped(): number
  close(): Promise<void>
}

export async function relayLink(listenPort: number, targetPort: number): Promise<LinkRelay> {
  const pairs = new Set<{ source: net.Socket; dest: net.Socket }>()
  let blocked = false
  let dropped = 0
  const server = net.createServer((source) => {
    if (blocked) {
      source.destroy()
      return
    }
    const dest = net.connect(targetPort, '127.0.0.1')
    const pair = { source, dest }
    pairs.add(pair)
    const close = () => {
      source.destroy()
      dest.destroy()
    }
    source.on('error', close).on('close', () => {
      pairs.delete(pair)
      dest.destroy()
    })
    dest.on('error', close).on('close', () => {
      pairs.delete(pair)
      source.destroy()
    })
    source.pipe(dest).pipe(source)
  })
  const ready = Promise.withResolvers<void>()
  server.once('error', ready.reject)
  server.listen(listenPort, '127.0.0.1', ready.resolve)
  await ready.promise
  return {
    block() {
      blocked = true
      for (const pair of pairs) {
        dropped += 1
        pair.source.destroy()
        pair.dest.destroy()
      }
      pairs.clear()
    },
    allow() {
      blocked = false
    },
    dropped: () => dropped,
    async close() {
      for (const pair of pairs) {
        pair.source.destroy()
        pair.dest.destroy()
      }
      pairs.clear()
      const closed = Promise.withResolvers<void>()
      server.close(() => closed.resolve())
      await closed.promise
    },
  }
}

async function waitToolResult(
  file: string,
  needle: string,
  timeoutMs: number,
  stopped: () => boolean,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (stopped()) throw new Error('tool result wait cancelled')
    if (fs.existsSync(file)) {
      const events = readNdjson<DshEvent>(file)
      const call = events.find(
        (event) =>
          event.type === 'tool_call' &&
          object(event.input) &&
          typeof event.input.command === 'string' &&
          event.input.command.includes(needle),
      )
      if (call?.callId !== undefined) {
        const result = events.find(
          (event) => event.type === 'tool_result' && event.callId === call.callId,
        )
        if (result !== undefined) return
      }
    }
    const pause = Promise.withResolvers<void>()
    setTimeout(pause.resolve, 50)
    // oxlint-disable-next-line no-await-in-loop -- Poll for the tool result before the next wait.
    await pause.promise
  }
  throw new Error(`tool result for ${needle} missing within ${timeoutMs} ms`)
}

export async function waitCondition(
  check: () => boolean,
  label: string,
  timeoutMs: number,
  stopped: () => boolean,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (stopped()) throw new Error(`${label} wait cancelled`)
    if (check()) return
    const pause = Promise.withResolvers<void>()
    setTimeout(pause.resolve, 50)
    // oxlint-disable-next-line no-await-in-loop -- Poll for the expected record before the next wait.
    await pause.promise
  }
  throw new Error(`${label} missing within ${timeoutMs} ms`)
}

function readPidFile(file: string): number | undefined {
  try {
    const text = fs.readFileSync(file, 'utf8').trim()
    if (!/^\d+$/u.test(text)) return undefined
    const pid = Number(text)
    return Number.isSafeInteger(pid) && pid > 1 ? pid : undefined
  } catch {
    return undefined
  }
}

export type DisconnectPhase =
  | 'blocked'
  | 'disconnected'
  | 'terminated'
  | 'observed'
  | 'probe'
  | 'reconnects-failed'
  | 'allowed'
  | 'authenticated'
  | 'ready'

export interface DisconnectWatchOptions {
  readonly readyFile: string
  readonly observedFile: string
  readonly reconnectFile: string
  readonly fgPidFile: string
  readonly shellPidFile?: string
  readonly nodeLog: string
  readonly dshOut: string
  readonly probe: string
  readonly link: Pick<LinkRelay, 'block' | 'allow'>
  readonly stopped: () => boolean
  readonly timeoutMs?: number
  readonly readyTimeoutMs?: number
  readonly onPhase?: (phase: DisconnectPhase) => void
}

/**
 * Sequence one disconnect: drop the link, wait for weaved to notice and the
 * foreground descendant to die, release the detached children, keep the link
 * blocked through two failed reconnects, then publish the reconnected gate
 * only after fresh authentication.
 */
export async function watchDisconnect(options: DisconnectWatchOptions): Promise<void> {
  const timeout = options.timeoutMs ?? 15_000
  await waitCondition(
    () => {
      if (!fs.existsSync(options.readyFile)) return false
      const text = fs.readFileSync(options.readyFile, 'utf8').trim()
      if (text === 'ready') return true
      if (text.length > 0) throw new Error(`disconnect foreground child not ready: ${text}`)
      return false
    },
    'disconnect ready',
    options.readyTimeoutMs ?? 30_000,
    options.stopped,
  )
  if (options.stopped()) return
  const pid = readPidFile(options.fgPidFile)
  if (pid === undefined) throw new Error('disconnect foreground child pid missing or invalid')
  if (!processAlive(pid))
    throw new Error(`disconnect foreground child ${pid} is not running before disconnect`)
  const shellPid =
    options.shellPidFile === undefined ? undefined : readPidFile(options.shellPidFile)
  if (options.shellPidFile !== undefined && shellPid === undefined)
    throw new Error('disconnect foreground shell pid missing or invalid')
  if (shellPid !== undefined && !processAlive(shellPid))
    throw new Error(`disconnect foreground shell ${shellPid} is not running before disconnect`)
  options.link.block()
  options.onPhase?.('blocked')
  await waitCondition(
    () => logCount(options.nodeLog, 'weaved: reconnecting in') >= 1,
    'weaved observed disconnect',
    timeout,
    options.stopped,
  )
  options.onPhase?.('disconnected')
  await waitToolResult(options.dshOut, 'fg-disconnect-start', timeout, options.stopped)
  await waitCondition(
    () => !processAlive(pid) && (shellPid === undefined || !processAlive(shellPid)),
    'foreground child termination',
    timeout,
    options.stopped,
  )
  options.onPhase?.('terminated')
  if (options.stopped()) return
  fs.writeFileSync(options.observedFile, 'observed\n')
  options.onPhase?.('observed')
  await waitToolResult(options.dshOut, options.probe, timeout, options.stopped)
  options.onPhase?.('probe')
  await waitCondition(
    () => logCount(options.nodeLog, 'weaved: cannot connect') >= 2,
    'two failed reconnects',
    timeout,
    options.stopped,
  )
  options.onPhase?.('reconnects-failed')
  if (options.stopped()) return
  options.link.allow()
  options.onPhase?.('allowed')
  await waitCondition(
    () => logCount(options.nodeLog, 'weaved: authenticated') >= 2,
    'fresh authentication',
    timeout,
    options.stopped,
  )
  options.onPhase?.('authenticated')
  if (options.stopped()) return
  fs.writeFileSync(options.reconnectFile, 'ready\n')
  options.onPhase?.('ready')
}
