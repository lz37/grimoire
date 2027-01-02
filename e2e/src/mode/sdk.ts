import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { createInterface } from 'node:readline'

import { start } from '../harness/process.ts'

import type { DshEvent } from '../harness/events.ts'

import type { ScenarioTurn } from './scenario.ts'

interface Options {
  readonly command: string
  readonly args: readonly string[]
  readonly env: NodeJS.ProcessEnv
  readonly cwd: string
  readonly logDir: string
  readonly turns: readonly ScenarioTurn[]
  readonly beforeBoot: (turn: ScenarioTurn) => Promise<void>
  readonly hostReady: (boot: number) => Promise<void>
}

interface Receipt extends DshEvent {
  readonly sessionId: string
  readonly boot: number
  readonly seq?: number
  readonly related?: string
  readonly commandId?: string
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function text(content: unknown) {
  return Array.isArray(content)
    ? content
        .map((block: unknown) => (record(block) && block.type === 'text' ? block.text : ''))
        .join('')
    : ''
}

function argumentsOf(value: unknown): unknown {
  if (typeof value !== 'string') return value
  try {
    return JSON.parse(value)
  } catch (error) {
    if (error instanceof SyntaxError) return value
    throw error
  }
}

interface Client {
  request(method: string, params?: object): Promise<Record<string, unknown>>
  shutdown(): Promise<void>
  stop(): Promise<void>
}

function launch(options: Options, boot: number, receipts: Receipt[]): Client {
  const errorLog = fs.openSync(path.join(options.logDir, `dsh-${boot}.stderr.log`), 'w')
  let child
  try {
    child = start(options.command, options.args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ['pipe', 'pipe', errorLog],
      timeout: 60_000,
      killSignal: 'SIGKILL',
    })
  } finally {
    fs.closeSync(errorLog)
  }
  assert(child.stdin && child.stdout, 'SDK needs stdio pipes')
  const stdin = child.stdin
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })
  const closed = Promise.withResolvers<number | null>()
  child.once('close', closed.resolve)
  let transportError: Error | undefined
  const disconnect = (error: Error) => {
    transportError ??= error
    lines.close()
  }
  child.once('error', disconnect)
  stdin.on('error', disconnect)
  lines.on('error', disconnect)

  async function* responses() {
    for await (const line of lines) {
      const frame: unknown = JSON.parse(line)
      assert(record(frame), 'malformed SDK response')
      if (frame.id !== undefined) {
        yield frame
        continue
      }
      const { method, params } = frame
      if (!record(params)) continue
      if (
        (method === 'subagent.started' || method === 'subagent.finished') &&
        typeof params.childSessionId === 'string' &&
        typeof params.parentSessionId === 'string'
      ) {
        receipts.push({
          boot,
          type: method,
          sessionId: params.childSessionId,
          related: params.parentSessionId,
          status: typeof params.status === 'string' ? params.status : undefined,
        })
      }
      if (
        method !== 'session.event' ||
        typeof params.sessionId !== 'string' ||
        !record(params.event)
      )
        continue
      const { data, type, surfaceOp, seq } = params.event
      if (!record(data) || typeof seq !== 'number') continue
      const base = { boot, sessionId: params.sessionId, seq }
      const message = data.message
      if (
        type === 'tool/call' &&
        typeof data.callId === 'string' &&
        typeof data.name === 'string'
      ) {
        receipts.push({
          ...base,
          type: 'tool_call',
          tool: data.name,
          callId: data.callId,
          input: argumentsOf(data.arguments),
        })
      } else if (
        type === 'tool/result' &&
        surfaceOp === 'append' &&
        record(message) &&
        typeof message.toolCallId === 'string'
      ) {
        receipts.push({
          ...base,
          type: 'tool_result',
          callId: message.toolCallId,
          status: message.isError === true ? 'error' : 'completed',
          result: text(message.content),
        })
      } else if (type === 'assistant/message' && surfaceOp === 'append' && record(message)) {
        receipts.push({ ...base, type: 'text', text: text(message.content) })
      } else if (type === 'user/message' && surfaceOp === 'append' && typeof data.id === 'string') {
        receipts.push({ ...base, type, related: data.id })
      } else if (type === 'turn/end' && record(data.reason)) {
        receipts.push({ ...base, type: 'final', reason: data.reason.kind })
      } else if (
        (type === 'compaction/start' || type === 'compaction/end') &&
        typeof data.compactionId === 'string'
      ) {
        receipts.push({
          ...base,
          type,
          related: data.compactionId,
          commandId: typeof data.sourceCommandId === 'string' ? data.sourceCommandId : undefined,
          ...(data.error === undefined ? {} : { status: 'error' }),
        })
      }
    }
  }
  const replies = responses()
  let sequence = 0
  async function request(method: string, params?: object) {
    if (transportError) throw transportError
    const id = ++sequence
    stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
    const { done, value } = await replies.next()
    if (done) throw transportError ?? new Error(`SDK closed during ${method}`)
    assert.equal(value.id, id, `wrong SDK response during ${method}`)
    if (record(value.error)) throw new Error(`${method}: SDK RPC error ${String(value.error.code)}`)
    assert(record(value.result), `missing SDK result for ${method}`)
    return value.result
  }
  return {
    request,
    async shutdown() {
      await request('shutdown')
      assert.equal(await closed.promise, 0, 'SDK did not shut down cleanly')
    },
    async stop() {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
      await closed.promise
    },
  }
}

/** Use dsh's normal stdio SDK for prompts and its native command for compaction. */
export async function driveSdk(options: Options): Promise<DshEvent[]> {
  const receipts: Receipt[] = []
  const artifact = path.join(options.logDir, 'sdk-events.jsonl')
  let boot = 0
  let sessionId = ''
  let sdk: Client | undefined
  try {
    for (const turn of options.turns) {
      if (!sdk || turn.restart) {
        // oxlint-disable-next-line no-await-in-loop -- Shut down the old host before reusing its port.
        await sdk?.shutdown()
        // oxlint-disable-next-line no-await-in-loop -- Apply this turn's boot configuration before launch.
        await options.beforeBoot(turn)
        sdk = launch(options, ++boot, receipts)
        // oxlint-disable-next-line no-await-in-loop -- Initialize this SDK process before waiting for host readiness.
        await sdk.request('initialize', {
          cwd: options.cwd,
          provider: 'local',
          model: 'grimoire-smoke',
        })
        // oxlint-disable-next-line no-await-in-loop -- Reconnect fixture nodes before prompting this host.
        await options.hostReady(boot)
        if (turn.restart === 'resume') {
          assert(sessionId && !turn.fresh, 'resume needs the previous Session')
          // oxlint-disable-next-line no-await-in-loop -- The new SDK client must attach before issuing its prompt.
          await sdk.request('session/resume', { sessionId })
        } else sessionId = ''
      }
      if (turn.compact) {
        assert(sessionId && !turn.fresh, 'compact needs the previous live Session')
        const compactStart = receipts.length
        // oxlint-disable-next-line no-await-in-loop -- Compact the existing session before its next prompt.
        const command = await sdk.request('session/query', {
          sessionId,
          contentBlocks: [{ type: 'text', text: '/compact' }],
        })
        assert.equal(command.kind, 'command', '/compact became an ordinary prompt')
        const { execution } = command
        assert(record(execution) && typeof execution.commandId === 'string')
        assert(
          record(execution.result) &&
            execution.result.kind === 'success' &&
            typeof execution.result.sourceEventSeq === 'number',
          '/compact did not commit a summary',
        )
        // oxlint-disable-next-line no-await-in-loop -- Read committed compaction events before checking the lifecycle.
        await sdk.request('session/wait', { sessionId })
        const lifecycle = receipts
          .slice(compactStart)
          .filter((row) => row.sessionId === sessionId && row.type?.startsWith('compaction/'))
        assert.deepEqual(
          lifecycle.map((row) => row.type),
          ['compaction/start', 'compaction/end'],
        )
        assert.equal(lifecycle[1].status, undefined, 'native compaction failed')
        assert.equal(lifecycle[1].related, lifecycle[0].related)
        for (const event of lifecycle) assert.equal(event.commandId, execution.commandId)
      }
      if (!sessionId || turn.fresh) sessionId = `session-${randomUUID()}`
      const turnStart = receipts.length
      // oxlint-disable-next-line no-await-in-loop -- Prompts share the SDK reply stream and session history.
      const { messageId } = await sdk.request('session/prompt', {
        sessionId,
        contentBlocks: [{ type: 'text', text: turn.prompt }],
      })
      assert.equal(typeof messageId, 'string', 'SDK prompt was not acknowledged')
      // oxlint-disable-next-line no-await-in-loop -- Consume the committed turn before advancing to the next prompt.
      await sdk.request('session/wait', { sessionId })
      const current = receipts.slice(turnStart).filter((row) => row.sessionId === sessionId)
      assert(
        current.some((row) => row.type === 'user/message' && row.related === messageId),
        'prompt was not committed',
      )
      assert.equal(
        current.findLast((row) => row.type === 'final')?.reason,
        'completed',
        'SDK turn did not complete',
      )
    }
    await sdk?.shutdown()
    return receipts
  } finally {
    await sdk?.stop()
    fs.writeFileSync(artifact, `${receipts.map((row) => JSON.stringify(row)).join('\n')}\n`, {
      mode: 0o600,
    })
  }
}
