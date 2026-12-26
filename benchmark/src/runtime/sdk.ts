import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createInterface } from 'node:readline'

import { toolOutcomes } from 'e2e/harness/events'
import { start } from 'e2e/harness/process'

import { sdkFailure, turnReason } from '../trace/inference.ts'
import { toolLabel } from '../trace/rows.ts'

import { stop } from './lab.ts'
import { createTranscript } from './transcript.ts'

import type { DshEvent } from 'e2e/harness/events'

import type { SdkEvidence } from '../trace/inference.ts'
import type { ObservedRow } from '../trace/rows.ts'

interface CompactionEvent {
  readonly type: 'compaction/start' | 'compaction/end'
  readonly id: string
  readonly commandId: string
  readonly failed: boolean
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function text(content: unknown): string {
  if (!Array.isArray(content)) return ''
  return content
    .filter(record)
    .map((block) => (block.type === 'text' ? block.text : ''))
    .join('')
}

function args(raw: unknown): unknown {
  if (typeof raw !== 'string') return raw
  try {
    return JSON.parse(raw)
  } catch (error) {
    if (error instanceof SyntaxError) return null
    throw error
  }
}

// Project only committed SDK events. Raw frames can include reasoning, headers
// and historical (non-append) results; none belongs in the benchmark report.
export function capture() {
  const events: DshEvent[] = []
  const sdk: SdkEvidence = { attempts: [], committed: [] }
  const started = new Map<string, number>()
  const settled = new Map<string, number>()
  const ambiguous = new Set<string>()
  let final = ''
  let reason: unknown
  let turn: number | undefined
  // The prompt ack can arrive after the append. Injected notices have their
  // own user IDs and may follow the prompt in this same turn.
  const userIds = new Set<string>()
  let endSeq: number | undefined
  let tokens: number | null = 0
  let samples = 0
  let cache: number | null = 0
  let output: number | null = 0
  function observe(event: Record<string, unknown>) {
    const { type, data, surfaceOp, seq } = event
    if (!record(data) || endSeq !== undefined) return
    const msg = data.message
    if (
      type === 'user/message' &&
      surfaceOp === 'append' &&
      record(data.source) &&
      data.source.kind === 'user' &&
      typeof data.id === 'string'
    )
      userIds.add(data.id)
    if (type === 'turn/end' && typeof data.turn === 'number' && typeof seq === 'number') {
      turn = data.turn
      reason = data.reason
      endSeq = seq
    }
    if (type === 'tool/call' && typeof data.callId === 'string' && typeof data.name === 'string') {
      if (started.has(data.callId)) ambiguous.add(data.callId)
      started.set(data.callId, performance.now())
      events.push({
        type: 'tool_call',
        callId: data.callId,
        tool: data.name,
        input: args(data.arguments),
      })
    }
    if (
      type === 'tool/result' &&
      surfaceOp === 'append' &&
      record(msg) &&
      typeof msg.toolCallId === 'string'
    ) {
      const began = started.get(msg.toolCallId)
      if (began === undefined || settled.has(msg.toolCallId)) ambiguous.add(msg.toolCallId)
      else settled.set(msg.toolCallId, performance.now())
      events.push({
        type: 'tool_result',
        callId: msg.toolCallId,
        status: msg.isError === true ? 'error' : 'completed',
        result: text(msg.content),
      })
    }
    if (type !== 'assistant/attempt' && type !== 'assistant/message') return
    if (type === 'assistant/message' && surfaceOp === 'append' && record(msg)) {
      final = text(msg.content)
      if (Array.isArray(msg.content)) {
        for (const block of msg.content) {
          if (
            record(block) &&
            block.type === 'tool-call' &&
            typeof block.id === 'string' &&
            typeof block.name === 'string'
          )
            sdk.committed.push({ callId: block.id, tool: toolLabel(block.name) })
        }
      }
    }
    if (type === 'assistant/attempt') {
      const last: unknown =
        Array.isArray(data.stream) &&
        data.stream.findLast(
          (item: unknown) => record(item) && record(item.chunk) && item.chunk.type === 'finish',
        )
      const attemptEnd: unknown = record(last) && record(last.chunk) && last.chunk.reason
      const kind = record(attemptEnd) ? attemptEnd.kind : undefined
      sdk.attempts.push({
        step: typeof data.step === 'number' ? data.step : undefined,
        finish:
          typeof kind === 'string' &&
          ['error', 'aborted', 'stop', 'tool-calls', 'max-tokens'].includes(kind)
            ? kind
            : 'unknown',
        failure: record(attemptEnd) ? sdkFailure(attemptEnd.failure) : undefined,
      })
    }
    let usage = data.usage
    if (!usage && Array.isArray(data.stream)) {
      const last: unknown = data.stream.findLast(
        (item: unknown) => record(item) && record(item.chunk) && item.chunk.type === 'usage',
      )
      if (record(last) && record(last.chunk)) usage = last.chunk.usage
    }
    if (!record(usage) || typeof usage.totalTokens !== 'number') {
      tokens = null
      cache = null
      output = null
      return
    }
    samples++
    if (tokens !== null) tokens += usage.totalTokens
    if (cache !== null)
      cache = typeof usage.cacheReadTokens === 'number' ? cache + usage.cacheReadTokens : null
    if (output !== null)
      output = typeof usage.outputTokens === 'number' ? output + usage.outputTokens : null
  }
  function finish(messageId: string) {
    if (!userIds.has(messageId) || turn === undefined || endSeq === undefined)
      throw new Error('SDK did not commit the queued user message and turn end')
    if (!record(reason) || typeof reason.kind !== 'string')
      throw new Error('SDK turn end has no reason')
    const rows: ObservedRow[] = toolOutcomes(events)
    for (const row of rows) {
      if (ambiguous.has(row.callId)) {
        row.ambiguous = true
        row.status = 'unknown'
      }
      // An SDK interval is pending work as observed by this session, not
      // evidence of concurrent execution inside a remote server.
      row.startedMs = row.ambiguous ? null : (started.get(row.callId) ?? null)
      row.endedMs = row.ambiguous ? null : (settled.get(row.callId) ?? null)
      row.elapsedMs =
        row.startedMs === null || row.endedMs === null ? null : row.endedMs - row.startedMs
      if (row.status === 'error') row.isError = true
    }
    if (reason.kind === 'error') sdk.failure = sdkFailure(reason.error)
    const ok =
      reason.kind === 'completed' &&
      final.length > 0 &&
      ambiguous.size === 0 &&
      !rows.some((r) => r.status === 'pending')
    return {
      messageId,
      turn,
      endSeq,
      ok,
      reason: turnReason(reason.kind),
      sdk,
      tokens: samples ? tokens : null,
      cache: samples ? cache : null,
      output: samples ? output : null,
      calls: rows.length,
      rows,
      final,
    }
  }
  return { observe, finish }
}

export function session(
  dir: string,
  provider: {
    readonly token: string
    readonly maxTokens: number
    readonly onSubagentStarted?: () => void
  },
  options: {
    readonly live: boolean
    readonly model: string
    readonly paired?: boolean
    readonly transcript?: string
    readonly patch?: string
  },
) {
  const cwd = `${dir}/home`
  const sessionId = `session-${randomUUID()}`
  const transcript = createTranscript(sessionId, options.transcript)
  const child = start(
    process.env.DSH_BIN ?? 'dsh',
    ['--profile', 'benchmark', '--patch', options.patch ?? `${dir}/patch.yml`],
    {
      cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: {
        HOME: cwd,
        DSH_HOME: `${dir}/dsh`,
        TMPDIR: dir,
        PATH: process.env.PATH,
        LANG: 'C.UTF-8',
        DSH_TELEMETRY_DISABLED: '1',
        ...(options.paired
          ? { NODE_OPTIONS: `--import=${new URL('./observe-dispatch.mjs', import.meta.url).href}` }
          : {}),
        BENCH_LOCAL_KEY: provider.token,
      },
    },
  )
  if (!child.stdin || !child.stdout) throw new Error('SDK needs stdio pipes')
  const input = child.stdin
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })
  // Drain stderr but never put raw SDK/provider messages in a benchmark error.
  child.stderr?.resume()
  let transportError: Error | undefined
  function disconnect(error: Error) {
    transportError ??= error
    lines.close()
  }
  input.on('error', disconnect)
  lines.on('error', disconnect)
  const closed = once(child, 'close').catch(disconnect)
  let sequence = 0
  let readyForShutdown = false
  let previousEnd = -1
  let phase: 'solve' | 'review' = 'solve'
  let compactedSincePrompt = false
  // One outstanding RPC. Notifications can precede even the prompt ack.
  let current = capture()
  let compactionEvents: CompactionEvent[] | undefined
  async function* responses() {
    for await (const line of lines) {
      const frame: unknown = JSON.parse(line)
      if (!record(frame)) throw new Error('Invalid SDK frame')
      // Archive the whole delegation tree; only root events count toward the score.
      transcript.append(phase, frame)
      if (
        frame.method === 'subagent.started' &&
        record(frame.params) &&
        frame.params.parentSessionId === sessionId
      ) {
        provider.onSubagentStarted?.()
      }
      if (
        frame.method === 'session.event' &&
        record(frame.params) &&
        frame.params.sessionId === sessionId &&
        record(frame.params.event)
      ) {
        const event = frame.params.event
        const { type, data } = event
        if (compactionEvents && (type === 'compaction/start' || type === 'compaction/end')) {
          if (
            !record(data) ||
            typeof data.compactionId !== 'string' ||
            typeof data.sourceCommandId !== 'string'
          )
            throw new Error('Invalid SDK native compaction event')
          compactionEvents.push({
            type,
            id: data.compactionId,
            commandId: data.sourceCommandId,
            failed: data.error !== undefined,
          })
        }
        current.observe(event)
      }
      if (frame.id !== undefined) yield frame
    }
  }
  const replies = responses()
  async function request(method: string, params?: object) {
    if (transportError) throw transportError
    // EOF can precede the exit event. Never send shutdown over a broken or busy RPC.
    readyForShutdown = false
    const id = ++sequence
    input.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
    const { done, value: frame } = await replies.next()
    if (done) throw transportError ?? new Error(`SDK ended during ${method}`)
    if (frame.id !== id) throw new Error(`Unexpected SDK response during ${method}`)
    if (record(frame.error)) {
      const code = Number.isSafeInteger(frame.error.code) ? frame.error.code : 'unknown'
      throw new Error(`SDK ${method}: RPC error ${String(code)}`)
    }
    if (!record(frame.result)) throw new Error(`SDK ${method}: missing acknowledgement`)
    readyForShutdown = true
    return frame.result
  }
  async function prompt(content: string) {
    const timer = setTimeout(() => child.kill('SIGKILL'), options.live ? 150_000 : 45_000)
    try {
      if (sequence === 0) {
        await request('initialize', {
          cwd,
          provider: 'bench',
          model: options.model,
          maxTokens: provider.maxTokens,
        })
      }
      if (previousEnd !== -1) {
        if (!compactedSincePrompt) phase = 'review'
        compactedSincePrompt = false
        current = capture()
      }
      const ack = await request('session/prompt', {
        sessionId,
        contentBlocks: [{ type: 'text', text: content }],
      })
      if (typeof ack.messageId !== 'string') throw new Error('SDK prompt not acknowledged')
      // The wait response follows all committed events and any descendant work.
      await request('session/wait', { sessionId })
      const result = current.finish(ack.messageId)
      if (result.endSeq <= previousEnd) throw new Error('SDK session history did not advance')
      previousEnd = result.endSeq
      // The scripted provider emits no usage. The SDK fills in synthetic zeroes.
      return {
        session: sessionId,
        dshPid: child.pid,
        maxTokens: provider.maxTokens,
        ...result,
        ...(!options.live && { tokens: null, cache: null, output: null }),
      }
    } finally {
      clearTimeout(timer)
    }
  }
  async function compact() {
    if (previousEnd === -1) throw new Error('SDK /compact needs a completed prompt')
    const timer = setTimeout(() => child.kill('SIGKILL'), options.live ? 120_000 : 45_000)
    const lifecycle: CompactionEvent[] = []
    compactionEvents = lifecycle
    try {
      const result = await request('session/query', {
        sessionId,
        contentBlocks: [{ type: 'text', text: '/compact' }],
      })
      if (result.kind === 'prompt')
        throw new Error('SDK /compact became a prompt; native command is unavailable')
      if (result.kind !== 'command' || !record(result.execution))
        throw new Error('SDK /compact did not settle as a command')
      const { commandId, result: settlement } = result.execution
      if (typeof commandId !== 'string') throw new Error('SDK /compact missing command id')
      // Drain events on both sides of the acknowledgement before continuing.
      await request('session/wait', { sessionId })
      if (!record(settlement) || settlement.kind !== 'success')
        throw new Error('SDK /compact command failed')
      const [start, end] = lifecycle
      if (
        lifecycle.length !== 2 ||
        start?.type !== 'compaction/start' ||
        end?.type !== 'compaction/end' ||
        start.id !== end.id ||
        start.commandId !== commandId ||
        end.commandId !== commandId ||
        start.failed ||
        end.failed
      )
        throw new Error('SDK /compact did not complete a matching compaction successfully')
      compactedSincePrompt = true
      return { commandId, compactionEnd: true }
    } finally {
      compactionEvents = undefined
      clearTimeout(timer)
    }
  }
  async function close() {
    if (!readyForShutdown || transportError || child.exitCode !== null || child.signalCode !== null)
      return stop(child)
    const timer = setTimeout(() => child.kill('SIGKILL'), 5000)
    try {
      await request('shutdown')
      await closed
      if (transportError) throw transportError
      if (child.exitCode !== 0) throw new Error('SDK shutdown failed')
    } finally {
      clearTimeout(timer)
      await stop(child)
    }
  }
  return { prompt, compact, close, transcript: transcript.file }
}
