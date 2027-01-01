import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

import { isBridgeResponse } from '#omp-legendlore/protocol'

import type { ChildProcessWithoutNullStreams } from 'node:child_process'

import type { BridgeCallRequest, BridgeRequest, BridgeResult } from '#omp-legendlore/protocol'

export class BridgeClientError extends Error {
  readonly code: string

  constructor(code: string, message: string) {
    super(message)
    this.name = 'BridgeClientError'
    this.code = code
  }
}

interface Pending {
  resolve(result: BridgeResult): void
  reject(error: BridgeClientError): void
  timer?: NodeJS.Timeout
  cleanup?: () => void
}

function dispose(pending: Pending): void {
  clearTimeout(pending.timer)
  pending.cleanup?.()
}

const BRIDGE_PATH = fileURLToPath(new URL('./bridge.js', import.meta.url))

function nodeExecutable(): string {
  const override = process.env.OMP_LEGENDLORE_NODE
  return typeof override === 'string' && override.trim() !== '' ? override.trim() : 'node'
}

export class BridgeClient {
  readonly #configPath: () => string | undefined
  readonly #warn: (message: string) => void
  #child: ChildProcessWithoutNullStreams | undefined
  #buffer = ''
  #nextId = 1
  #pending = new Map<number, Pending>()
  #closing: Promise<void> | undefined

  constructor(configPath: () => string | undefined, warn: (message: string) => void) {
    this.#configPath = configPath
    this.#warn = warn
  }

  #failAll(error: BridgeClientError): void {
    for (const pending of this.#pending.values()) {
      dispose(pending)
      pending.reject(error)
    }
    this.#pending.clear()
  }

  #spawn(): ChildProcessWithoutNullStreams {
    if (this.#child !== undefined) return this.#child
    const child = spawn(nodeExecutable(), [BRIDGE_PATH], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: process.env,
    })
    this.#child = child
    this.#buffer = ''
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      if (this.#child !== child) return
      this.#buffer += chunk
      for (;;) {
        const newline = this.#buffer.indexOf('\n')
        if (newline < 0) break
        const line = this.#buffer.slice(0, newline).trim()
        this.#buffer = this.#buffer.slice(newline + 1)
        if (line === '') continue
        this.#receive(line)
      }
    })
    child.on('error', () => {
      if (this.#child !== child) return
      this.#child = undefined
      this.#failAll(new BridgeClientError('bridge_unavailable', 'Memory bridge is unavailable.'))
    })
    child.on('exit', () => {
      if (this.#child !== child) return
      this.#child = undefined
      this.#failAll(new BridgeClientError('bridge_unavailable', 'Memory bridge stopped.'))
    })
    return child
  }

  #receive(line: string): void {
    let raw: unknown
    try {
      raw = JSON.parse(line)
    } catch {
      this.#warn('LegendLore bridge returned invalid output')
      return
    }
    if (!isBridgeResponse(raw) || raw.id === null) {
      if (isBridgeResponse(raw) && raw.id === null) {
        this.#warn(`LegendLore bridge error: ${raw.error.code}`)
      }
      return
    }
    const pending = this.#pending.get(raw.id)
    if (pending === undefined) return
    this.#pending.delete(raw.id)
    dispose(pending)
    if (raw.ok) pending.resolve(raw.result)
    else pending.reject(new BridgeClientError(raw.error.code, raw.error.message))
  }

  call(
    request: BridgeCallRequest,
    deadlineMs?: number,
    signal?: AbortSignal,
  ): Promise<BridgeResult> {
    if (this.#closing !== undefined) {
      return Promise.reject(new BridgeClientError('cancelled', 'Memory bridge is shutting down.'))
    }
    const configPath = this.#configPath()
    if (configPath === undefined) {
      return Promise.reject(
        new BridgeClientError(
          'config_missing',
          'No trusted omp-legendlore configuration selected (--legendlore-config or OMP_LEGENDLORE_CONFIG).',
        ),
      )
    }
    if (signal?.aborted) {
      return Promise.reject(new BridgeClientError('cancelled', 'Memory operation was cancelled.'))
    }
    const id = this.#nextId++
    const child = this.#spawn()
    const full: BridgeRequest = { ...request, id, configPath }
    const { promise, resolve, reject } = Promise.withResolvers<BridgeResult>()
    const pending: Pending = { resolve, reject }
    const cancel = (error: BridgeClientError): void => {
      if (!this.#pending.has(id)) return
      this.#pending.delete(id)
      dispose(pending)
      this.#send({ id, op: 'cancel' })
      reject(error)
    }
    this.#pending.set(id, pending)
    if (deadlineMs !== undefined) {
      pending.timer = setTimeout(() => {
        cancel(new BridgeClientError('cancelled', 'Memory operation timed out.'))
      }, deadlineMs)
    }
    if (signal !== undefined) {
      const onAbort = (): void => {
        cancel(new BridgeClientError('cancelled', 'Memory operation was cancelled.'))
      }
      if (signal.aborted) onAbort()
      else {
        signal.addEventListener('abort', onAbort, { once: true })
        pending.cleanup = () => signal.removeEventListener('abort', onAbort)
      }
    }
    if (this.#pending.has(id)) {
      try {
        child.stdin.write(`${JSON.stringify(full)}\n`)
      } catch {
        this.#pending.delete(id)
        dispose(pending)
        reject(new BridgeClientError('bridge_unavailable', 'Memory bridge is unavailable.'))
      }
    }
    return promise
  }

  #send(value: unknown): void {
    const child = this.#child
    if (child === undefined || child.stdin.destroyed) return
    try {
      child.stdin.write(`${JSON.stringify(value)}\n`)
    } catch {
      // The exit handler fails pending calls.
    }
  }

  close(): Promise<void> {
    if (this.#closing !== undefined) return this.#closing
    this.#closing = (async () => {
      const child = this.#child
      this.#child = undefined
      this.#failAll(new BridgeClientError('cancelled', 'Memory bridge is shutting down.'))
      if (child === undefined || child.exitCode !== null || child.signalCode !== null) return
      try {
        child.stdin.end()
      } catch {
        // Already closed.
      }
      const exited = Promise.withResolvers<void>()
      let settled = false
      const finish = (): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        exited.resolve()
      }
      const timer = setTimeout(() => {
        child.kill('SIGKILL')
        finish()
      }, 1000)
      timer.unref?.()
      child.once('exit', finish)
      child.once('error', finish)
      await exited.promise
    })()
    return this.#closing
  }
}
