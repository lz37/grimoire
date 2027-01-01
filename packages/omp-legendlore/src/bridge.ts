import { join } from 'node:path'
import { createInterface } from 'node:readline'

import { createMemoryService, MemoryError } from 'legendlore'
import { openSending } from 'sending'

import {
  ConfigError,
  configFingerprint,
  loadConfig,
  memoryOptions,
  resolveSpace,
} from '#omp-legendlore/config'
import { isRecord } from '#omp-legendlore/protocol'

import type { LegendContext, MemoryDelivery, MemoryResult, MemoryService } from 'legendlore'
import type { Sending, SendingJob, SendingLease, SendingState } from 'sending'

import type { OmpLegendConfig, ResolvedSpace } from '#omp-legendlore/config'
import type {
  BridgeErrorPayload,
  BridgeRequest,
  BridgeResponse,
  BridgeResult,
} from '#omp-legendlore/protocol'

class BridgeError extends Error {
  readonly code: string

  constructor(code: string, message: string) {
    super(message)
    this.name = 'BridgeError'
    this.code = code
  }
}

class LazyDelivery implements MemoryDelivery {
  readonly #directory: string
  #sending: Sending | undefined
  #opening: Promise<Sending> | undefined

  constructor(directory: string) {
    this.#directory = directory
  }

  async #open(): Promise<Sending> {
    if (this.#sending !== undefined) return this.#sending
    this.#opening ??= openSending({
      directory: this.#directory,
      deployment: 'memory',
      backend: { kind: 'pglite' },
    }).then((sending) => {
      this.#sending = sending
      return sending
    })
    try {
      return await this.#opening
    } catch (error) {
      this.#opening = undefined
      throw error
    }
  }

  async enqueue(job: SendingJob): Promise<boolean> {
    return (await this.#open()).enqueue(job)
  }

  async take(partition: string): Promise<SendingLease | undefined> {
    return (await this.#open()).take(partition)
  }

  async recoverUnsent(partition: string, id: string): Promise<boolean> {
    return (await this.#open()).recoverUnsent(partition, id)
  }

  async inspect(partition: string, id: string): Promise<SendingState | undefined> {
    return (await this.#open()).inspect(partition, id)
  }

  async cancel(partition: string, id: string): Promise<boolean> {
    return (await this.#open()).cancel(partition, id)
  }

  async stop(): Promise<void> {
    if (this.#opening !== undefined) {
      try {
        await this.#opening
      } catch {
        // Opening already failed; nothing to stop.
      }
    }
    await this.#sending?.stop()
  }
}

interface Opened {
  readonly service: MemoryService
  readonly delivery?: LazyDelivery
}

let opened: Opened | undefined
let opening: Promise<Opened> | undefined
let fingerprint: string | undefined
let configPath: string | undefined
let disposed = false
const inFlight = new Map<number, AbortController>()

function assertString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.length === 0 || value.includes('\0')) {
    throw new BridgeError('invalid_arguments', `Invalid bridge argument: ${field}`)
  }
  return value
}

function optionalString(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined
  return assertString(value, field)
}

function optionalLimit(value: unknown): number | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > 100) {
    throw new BridgeError('invalid_arguments', 'Memory recall limit must be between 1 and 100')
  }
  return value
}

function parseRequest(value: unknown): BridgeRequest {
  if (!isRecord(value)) throw new BridgeError('invalid_arguments', 'Invalid bridge request')
  const idValue = value.id
  if (typeof idValue !== 'number' || !Number.isSafeInteger(idValue) || idValue < 1) {
    throw new BridgeError('invalid_arguments', 'Invalid bridge request id')
  }
  const pathValue = assertString(value.configPath, 'configPath')
  const cwdValue = assertString(value.cwd, 'cwd')
  const rootValue = value.root
  if (typeof rootValue !== 'boolean') {
    throw new BridgeError('invalid_arguments', 'Invalid bridge role')
  }
  const spaceValue = optionalString(value.space, 'space')
  const rawScope = value.scope
  let scopeValue: 'project' | 'global' | undefined
  if (rawScope === undefined) scopeValue = undefined
  else if (rawScope === 'project' || rawScope === 'global') scopeValue = rawScope
  else throw new BridgeError('invalid_arguments', 'Invalid bridge scope')
  const timeoutValue = value.timeoutMs
  if (
    timeoutValue !== undefined &&
    (typeof timeoutValue !== 'number' || !Number.isSafeInteger(timeoutValue) || timeoutValue < 1)
  ) {
    throw new BridgeError('invalid_arguments', 'Invalid bridge timeout')
  }
  const common = {
    id: idValue,
    configPath: pathValue,
    cwd: cwdValue,
    root: rootValue,
    ...(spaceValue === undefined ? {} : { space: spaceValue }),
    ...(scopeValue === undefined ? {} : { scope: scopeValue }),
    ...(timeoutValue === undefined ? {} : { timeoutMs: timeoutValue }),
  }
  return parseBody(value.op, value, common)
}

function parseBody(
  op: unknown,
  value: Record<string, unknown>,
  common: {
    id: number
    configPath: string
    cwd: string
    root: boolean
    space?: string
    scope?: 'project' | 'global'
    timeoutMs?: number
  },
): BridgeRequest {
  switch (op) {
    case 'recall': {
      const query = optionalString(value.query, 'query')
      const limit = optionalLimit(value.limit)
      const automatic = value.automatic
      if (automatic !== undefined && typeof automatic !== 'boolean') {
        throw new BridgeError('invalid_arguments', 'Invalid automatic recall flag')
      }
      return {
        ...common,
        op,
        ...(query === undefined ? {} : { query }),
        ...(limit === undefined ? {} : { limit }),
        ...(automatic === undefined ? {} : { automatic }),
      }
    }
    case 'retain':
      return { ...common, op, text: assertString(value.text, 'text') }
    case 'memory_edit':
      return {
        ...common,
        op,
        targetId: assertString(value.targetId, 'targetId'),
        revision: assertString(value.revision, 'revision'),
        text: assertString(value.text, 'text'),
      }
    case 'forget':
      return {
        ...common,
        op,
        targetId: assertString(value.targetId, 'targetId'),
        revision: assertString(value.revision, 'revision'),
      }
    case 'memory_delete': {
      const target = value.target
      if (target !== 'record' && target !== 'source') {
        throw new BridgeError('invalid_arguments', 'Invalid deletion scope')
      }
      return {
        ...common,
        op,
        targetId: assertString(value.targetId, 'targetId'),
        revision: assertString(value.revision, 'revision'),
        target,
      }
    }
    case 'status': {
      const revision = optionalString(value.revision, 'revision')
      return {
        ...common,
        op,
        targetId: assertString(value.targetId, 'targetId'),
        ...(revision === undefined ? {} : { revision }),
      }
    }
    default:
      throw new BridgeError('invalid_arguments', 'Unknown bridge operation')
  }
}

function isEvent(value: unknown): value is { id: number; op: 'cancel' | 'shutdown' } {
  return (
    isRecord(value) &&
    typeof value.id === 'number' &&
    Number.isSafeInteger(value.id) &&
    (value.op === 'cancel' || value.op === 'shutdown')
  )
}

async function closeService(): Promise<void> {
  const current = opened
  opened = undefined
  opening = undefined
  if (current !== undefined) {
    try {
      current.service.close()
    } finally {
      await current.delivery?.stop()
    }
  }
}

async function serviceFor(config: OmpLegendConfig): Promise<MemoryService> {
  if (opened !== undefined) return opened.service
  opening ??= (async () => {
    const delivery =
      config.delivery === 'durable'
        ? new LazyDelivery(join(config.stateDirectory, 'sending'))
        : undefined
    const service = createMemoryService(config.stateDirectory, memoryOptions(config), delivery)
    const value = { service, ...(delivery === undefined ? {} : { delivery }) }
    opened = value
    return value
  })()
  try {
    return (await opening).service
  } catch (error) {
    opening = undefined
    throw error
  }
}

function denied(error?: ConfigError): BridgeError {
  const message =
    error?.field === 'spaces.identity'
      ? 'Workspace directory changed; update the project confirmation in trusted configuration.'
      : 'Memory space is not confirmed for this workspace.'
  return new BridgeError('target_denied', message)
}

function authorize(
  request: BridgeRequest,
  expectedConfig: OmpLegendConfig,
  expectedSpace: ResolvedSpace,
): void {
  const current = loadConfig(request.configPath)
  if (configFingerprint(current) !== fingerprint) {
    throw new BridgeError(
      'target_denied',
      'Trusted memory configuration changed; restart the session.',
    )
  }
  let resolved: ResolvedSpace
  try {
    resolved = resolveSpace(current, request.cwd, {
      ...(request.space === undefined ? {} : { space: request.space }),
      ...(request.scope === undefined ? {} : { scope: request.scope }),
    })
  } catch (error) {
    if (error instanceof ConfigError) throw denied(error)
    throw error
  }
  if (
    resolved.space !== expectedSpace.space ||
    resolved.binding !== expectedSpace.binding ||
    resolved.nodeId !== expectedSpace.nodeId ||
    expectedConfig.clientId !== current.clientId
  ) {
    throw denied()
  }
}

async function execute(request: BridgeRequest): Promise<BridgeResult> {
  const controller = new AbortController()
  inFlight.set(request.id, controller)
  let timer: NodeJS.Timeout | undefined
  try {
    if (disposed) throw new BridgeError('cancelled', 'Memory bridge is shutting down.')
    const config = loadConfig(request.configPath)
    const currentFingerprint = configFingerprint(config)
    if (fingerprint === undefined) {
      fingerprint = currentFingerprint
      configPath = request.configPath
    } else if (fingerprint !== currentFingerprint || configPath !== request.configPath) {
      throw new BridgeError(
        'target_denied',
        'Trusted memory configuration changed; restart the session.',
      )
    }
    if (!request.root && request.op !== 'recall' && request.op !== 'status') {
      throw new BridgeError('target_denied', 'Only the main agent can change shared memory.')
    }
    let resolved: ResolvedSpace
    try {
      resolved = resolveSpace(config, request.cwd, {
        ...(request.space === undefined ? {} : { space: request.space }),
        ...(request.scope === undefined ? {} : { scope: request.scope }),
      })
    } catch (error) {
      if (
        request.op === 'recall' &&
        request.automatic === true &&
        error instanceof ConfigError &&
        error.denied
      ) {
        return {
          space: '',
          result: { source: 'hindsight', items: [] },
          skipped: true,
        }
      }
      throw error
    }
    const service = await serviceFor(config)
    if (request.op === 'recall' && request.automatic === true && !config.recall.auto) {
      return {
        space: resolved.space,
        result: { source: 'hindsight', items: [] },
        skipped: true,
      }
    }
    const timeout =
      request.op === 'recall' && request.automatic === true
        ? config.recall.timeoutMs
        : request.timeoutMs
    if (timeout !== undefined) {
      timer = setTimeout(() => {
        controller.abort(new BridgeError('cancelled', 'Memory operation timed out.'))
      }, timeout)
      timer.unref?.()
    }
    const signal = controller.signal
    const check = (): void => {
      if (controller.signal.aborted) {
        throw new BridgeError('cancelled', 'Memory operation was cancelled.')
      }
      authorize(request, config, resolved)
    }
    const ctx: LegendContext = {
      space: resolved.space,
      binding: resolved.binding,
      canWrite: request.root,
      ...(resolved.nodeId === undefined ? {} : { nodeId: resolved.nodeId }),
      signal,
      check,
      verify: async (scopeSignal?: AbortSignal): Promise<void> => {
        if (scopeSignal?.aborted) {
          throw new MemoryError('cancelled', 'Memory verification was cancelled.')
        }
        if (controller.signal.aborted) {
          throw new MemoryError('cancelled', 'Memory operation was cancelled.')
        }
        try {
          authorize(request, config, resolved)
        } catch (error) {
          if (error instanceof BridgeError) {
            throw new MemoryError('target_denied', error.message)
          }
          throw error
        }
      },
    }
    let result: MemoryResult
    switch (request.op) {
      case 'recall': {
        const query =
          request.automatic === true
            ? request.query?.trim().slice(0, 1000) || undefined
            : request.query
        if (query !== undefined && query.trim() === '') {
          throw new BridgeError('scope_invalid', 'memory recall query must not be empty')
        }
        const limit = request.automatic === true ? config.recall.limit : (request.limit ?? 10)
        result = await service.execute(ctx, {
          action: 'recall',
          ...(query === undefined ? {} : { query }),
          limit,
          ...(request.automatic === true ? { automatic: true } : {}),
        })
        if (result.items !== undefined) {
          const items = result.items.filter((item) => service.current(resolved.space, item))
          if (!ctx.canWrite) {
            for (const item of items) item.actions = []
          }
          result = { ...result, items }
        }
        break
      }
      case 'retain':
        result = await service.execute(ctx, { action: 'retain', text: request.text })
        break
      case 'memory_edit':
        result = await service.execute(ctx, {
          action: 'memory_edit',
          id: request.targetId,
          revision: request.revision,
          text: request.text,
        })
        break
      case 'forget':
        result = await service.execute(ctx, {
          action: 'forget',
          id: request.targetId,
          revision: request.revision,
        })
        break
      case 'memory_delete':
        result = await service.execute(ctx, {
          action: 'memory_delete',
          id: request.targetId,
          revision: request.revision,
          scope: request.target,
        })
        break
      case 'status':
        result = await service.status(
          ctx,
          request.targetId,
          ...(request.revision === undefined ? [] : [request.revision]),
        )
        break
    }
    return { space: resolved.space, result }
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    inFlight.delete(request.id)
  }
}

function failure(error: unknown): BridgeResponse {
  if (error instanceof MemoryError) {
    return { id: null, ok: false, error: { code: error.code, message: error.message } }
  }
  if (error instanceof BridgeError) {
    return { id: null, ok: false, error: { code: error.code, message: error.message } }
  }
  if (error instanceof ConfigError) {
    const payload: BridgeErrorPayload = error.denied
      ? { code: 'target_denied', message: denied(error).message }
      : { code: 'scope_invalid', message: error.message }
    return { id: null, ok: false, error: payload }
  }
  return {
    id: null,
    ok: false,
    error: { code: 'upstream_error', message: 'Memory operation failed.' },
  }
}

function write(response: BridgeResponse): void {
  process.stdout.write(`${JSON.stringify(response)}\n`)
}

async function handleLine(line: string): Promise<void> {
  if (line.trim() === '') return
  let raw: unknown
  try {
    raw = JSON.parse(line)
  } catch {
    write({ id: null, ok: false, error: { code: 'invalid_arguments', message: 'Invalid JSON' } })
    return
  }
  if (isEvent(raw)) {
    if (raw.op === 'cancel') {
      inFlight.get(raw.id)?.abort(new BridgeError('cancelled', 'Memory operation was cancelled.'))
    } else {
      await shutdown()
    }
    return
  }
  let request: BridgeRequest
  try {
    request = parseRequest(raw)
  } catch (error) {
    const payload = failure(error)
    write(payload)
    return
  }
  try {
    const result = await execute(request)
    write({ id: request.id, ok: true, result })
  } catch (error) {
    const payload = failure(error)
    write({ ...payload, id: request.id })
  }
}

async function shutdown(): Promise<void> {
  if (disposed) return
  disposed = true
  for (const controller of inFlight.values()) {
    controller.abort(new BridgeError('cancelled', 'Memory bridge is shutting down.'))
  }
  await closeService().catch(() => undefined)
  process.exitCode = 0
}

const lines = createInterface({ input: process.stdin, crlfDelay: Infinity })
const pending = new Set<Promise<void>>()
lines.on('line', (line) => {
  if (disposed) return
  const task = handleLine(line).catch(() => undefined)
  pending.add(task)
  void task.finally(() => pending.delete(task))
})
lines.on('close', () => {
  for (const controller of inFlight.values()) {
    controller.abort(new BridgeError('cancelled', 'Memory bridge is shutting down.'))
  }
  void (async () => {
    await Promise.all(pending)
    await shutdown()
    process.exit(0)
  })()
})
process.on('SIGTERM', () => {
  void shutdown().finally(() => process.exit(0))
})
process.on('SIGINT', () => {
  void shutdown().finally(() => process.exit(0))
})
