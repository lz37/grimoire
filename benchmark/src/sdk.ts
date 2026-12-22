import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createInterface } from 'node:readline'

import { toolOutcomes } from 'e2e/harness/events'
import { start } from 'e2e/harness/process'

import { stop } from './lab.ts'
import { live, model } from './provider.ts'
import { failures } from './trace.ts'

import type { DshEvent } from 'e2e/harness/events'

import type { ObservedRow } from './trace.ts'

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
      else settled.set(msg.toolCallId, performance.now() - began)
      events.push({
        type: 'tool_result',
        callId: msg.toolCallId,
        status: msg.isError === true ? 'error' : 'completed',
        result: text(msg.content),
      })
    }
    if (type !== 'assistant/attempt' && type !== 'assistant/message') return
    if (type === 'assistant/message' && surfaceOp === 'append' && record(msg))
      final = text(msg.content)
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
      row.elapsedMs = row.ambiguous ? null : (settled.get(row.callId) ?? null)
      if (row.status === 'error') row.isError = true
    }
    const ok =
      reason.kind === 'completed' && final.length > 0 && !rows.some((r) => r.status === 'pending')
    return {
      messageId,
      turn,
      endSeq,
      ok,
      reason: reason.kind,
      tokens: samples ? tokens : null,
      cache: samples ? cache : null,
      output: samples ? output : null,
      calls: rows.length,
      ...failures(rows),
      rows,
      final,
    }
  }
  return { observe, finish }
}

export function session(dir: string, token: string) {
  const cwd = `${dir}/home`
  const sessionId = `session-${randomUUID()}`
  const child = start(
    process.env.DSH_BIN ?? 'dsh',
    ['--profile', 'benchmark', '--patch', `${dir}/patch.yml`],
    {
      cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: {
        HOME: cwd,
        DSH_HOME: `${dir}/dsh`,
        PATH: process.env.PATH,
        LANG: 'C.UTF-8',
        DSH_TELEMETRY_DISABLED: '1',
        BENCH_LOCAL_KEY: token,
      },
    },
  )
  if (!child.stdin || !child.stdout) throw new Error('SDK needs stdio pipes')
  const input = child.stdin
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })
  let diagnostics = ''
  child.stderr?.setEncoding('utf8').on('data', (chunk: string) => {
    diagnostics = (diagnostics + chunk).slice(-800)
  })
  const closed = once(child, 'close')
  let sequence = 0
  let initialized = false
  let previousEnd = -1
  // One outstanding RPC. Notifications can precede even the prompt ack.
  let current = capture()
  async function* responses() {
    for await (const line of lines) {
      const frame: unknown = JSON.parse(line)
      if (!record(frame)) throw new Error('Invalid SDK frame')
      if (
        frame.method === 'session.event' &&
        record(frame.params) &&
        frame.params.sessionId === sessionId &&
        record(frame.params.event)
      ) {
        current.observe(frame.params.event)
      }
      if (frame.id !== undefined) yield frame
    }
  }
  const replies = responses()
  async function request(method: string, params?: object) {
    const id = ++sequence
    input.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
    const { done, value: frame } = await replies.next()
    if (done) throw new Error(`SDK ended during ${method}: ${diagnostics}`)
    if (frame.id !== id) throw new Error(`Unexpected SDK response during ${method}`)
    if (record(frame.error)) throw new Error(`SDK ${method}: ${String(frame.error.message)}`)
    if (!record(frame.result)) throw new Error(`SDK ${method}: missing acknowledgement`)
    return frame.result
  }
  async function prompt(content: string) {
    const timer = setTimeout(() => child.kill('SIGKILL'), live ? 150_000 : 45_000)
    try {
      if (!initialized) {
        await request('initialize', { cwd, provider: 'bench', model, maxTokens: 1536 })
        initialized = true
      }
      if (previousEnd !== -1) current = capture()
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
        ...result,
        ...(!live && { tokens: null, cache: null, output: null }),
      }
    } finally {
      clearTimeout(timer)
    }
  }
  async function close() {
    if (!initialized || child.exitCode !== null || child.signalCode !== null) return stop(child)
    const timer = setTimeout(() => child.kill('SIGKILL'), 5000)
    try {
      await request('shutdown')
      await closed
      if (child.exitCode !== 0) throw new Error('SDK shutdown failed')
    } finally {
      clearTimeout(timer)
      await stop(child)
    }
  }
  return { prompt, close }
}
