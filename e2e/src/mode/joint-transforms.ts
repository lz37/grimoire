import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

import { object } from '../harness/arguments.ts'
import { parseResultReadHint } from '../harness/result-hints.ts'
import { sleep } from '../harness/wait.ts'

import type { TransformContext, TransformResult } from '../harness/scripted.ts'

function inputOf(context: TransformContext): Record<string, unknown> {
  return object(context.input) ? context.input : {}
}

function stringsOf(value: unknown): string[] {
  assert(Array.isArray(value), 'expected an array of strings')
  return value.map((entry) => {
    assert(typeof entry === 'string', 'expected a string')
    return entry
  })
}

function touch(file: string, text = 'ready\n'): void {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, text)
}

function lineCount(file: string): number {
  if (!fs.existsSync(file)) return 0
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => line.trim().length > 0).length
}

async function waitFor(
  wait: readonly string[],
  waitLines: readonly { readonly file: string; readonly lines: number }[],
  timeoutMs: number,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  async function probe(): Promise<void> {
    const filesReady = wait.every((file) => fs.existsSync(file))
    const linesReady = waitLines.every(({ file, lines }) => lineCount(file) >= lines)
    if (filesReady && linesReady) return
    if (Date.now() >= deadline) {
      const missing = wait.filter((file) => !fs.existsSync(file))
      const short = waitLines
        .filter(({ file, lines }) => lineCount(file) < lines)
        .map(({ file, lines }) => `${file} has ${lineCount(file)}/${lines} lines`)
      throw new Error(
        `joint barrier timed out; files=${JSON.stringify(missing)} lines=${JSON.stringify(short)}`,
      )
    }
    await sleep(20)
    return probe()
  }
  return probe()
}

function waitLinesOf(value: unknown): { file: string; lines: number }[] {
  if (value === undefined) return []
  assert(Array.isArray(value), 'waitLines must be an array')
  return value.map((entry) => {
    assert(object(entry), 'waitLines entry must be an object')
    assert(typeof entry.file === 'string', 'waitLines.file must be a string')
    assert(
      typeof entry.lines === 'number' && Number.isInteger(entry.lines),
      'waitLines.lines must be an integer',
    )
    return { file: entry.file, lines: entry.lines }
  })
}

function latestReloadRequest(context: TransformContext): Record<string, unknown> {
  let notice: Record<string, unknown> | undefined
  for (const message of context.messages) {
    if (message.role !== 'user') continue
    for (const line of message.content.split('\n')) {
      if (!line.startsWith('[reload request] ')) continue
      const parsed: unknown = JSON.parse(line.slice('[reload request] '.length))
      assert(object(parsed) && typeof parsed.request === 'string', 'invalid reload request notice')
      notice = parsed
    }
  }
  assert(notice !== undefined, 'no [reload request] notice in context')
  return notice
}

function latestPendingRequest(context: TransformContext): string {
  for (let index = context.results.length - 1; index >= 0; index -= 1) {
    const result = context.results[index]
    if (result?.tool !== 'reload') continue
    const value: unknown = result.json
    if (object(value) && value.status === 'pending' && typeof value.request === 'string')
      return value.request
  }
  throw new Error('no pending reload result in context')
}

function jobStartOf(context: TransformContext): { id: string; path: string; selector: string[] } {
  for (let index = context.messages.length - 1; index >= 0; index -= 1) {
    const message = context.messages[index]
    if (message?.role !== 'tool') continue
    const match = /^started (\S+) \(bash\)/mu.exec(message.content)
    const id = match?.[1]
    if (id === undefined) continue
    const hint = parseResultReadHint(message.content)
    assert(hint, 'background job start result carried no result read hint')
    return {
      id,
      path: hint.path,
      selector: [...hint.selector],
    }
  }
  throw new Error('no background job start result in context')
}

function subagentIds(context: TransformContext): string[] {
  const ids: string[] = []
  for (const message of context.messages) {
    if (message.role !== 'tool') continue
    const match = /^started subagent ([\w.-]+) \(/mu.exec(message.content)
    if (match?.[1] !== undefined) ids.push(match[1])
  }
  return ids
}

export const transforms = {
  async jointBarrier(context: TransformContext): Promise<TransformResult> {
    const input = inputOf(context)
    const timeoutMs = typeof input.timeoutMs === 'number' ? input.timeoutMs : 60_000
    if (input.signal !== undefined) for (const file of stringsOf(input.signal)) touch(file)
    if (typeof input.writeRequestId === 'string') {
      touch(input.writeRequestId, `${latestPendingRequest(context)}\n`)
    }
    await waitFor(
      input.wait === undefined ? [] : stringsOf(input.wait),
      waitLinesOf(input.waitLines),
      timeoutMs,
    )
    if (input.signalAfter !== undefined)
      for (const file of stringsOf(input.signalAfter)) touch(file)
    const call = input.call
    if (object(call) && typeof call.tool === 'string') {
      return {
        tool: call.tool,
        ...(call.args === undefined ? {} : { args: call.args }),
      }
    }
    if (typeof input.text === 'string') return { text: input.text }
    throw new Error('jointBarrier needs call or text')
  },

  async jointReloadReply(context: TransformContext): Promise<TransformResult> {
    const input = inputOf(context)
    if (input.signal !== undefined) for (const file of stringsOf(input.signal)) touch(file)
    if (input.waitBefore !== undefined) {
      await waitFor(stringsOf(input.waitBefore), [], 60_000)
    }
    const notice = latestReloadRequest(context)
    if (typeof input.expectTarget === 'string') {
      assert.equal(notice.target, input.expectTarget, 'reload request target mismatch')
    }
    if (input.expectImpact !== undefined) {
      assert.deepEqual(
        notice.impact,
        stringsOf(input.expectImpact),
        'reload request impact mismatch',
      )
    }
    const request = notice.request
    assert(typeof request === 'string' && request.length > 0, 'reload request lacks an id')
    if (typeof input.writeRequestId === 'string') touch(input.writeRequestId, `${request}\n`)
    const decision = input.decision
    if (decision !== 'approve' && decision !== 'reject' && decision !== 'defer')
      throw new Error('invalid decision')
    return {
      tool: 'reload_reply',
      args: {
        request,
        decision,
        ...(typeof input.reason === 'string' ? { reason: input.reason } : {}),
        ...(typeof input.retryAfter === 'number' ? { retry_after_ms: input.retryAfter } : {}),
      },
    }
  },

  async jointProxyReply(context: TransformContext): Promise<TransformResult> {
    const input = inputOf(context)
    if (input.signal !== undefined) for (const file of stringsOf(input.signal)) touch(file)
    assert(typeof input.idFile === 'string', 'jointProxyReply needs idFile')
    await waitFor([input.idFile], [], 60_000)
    const request = fs.readFileSync(input.idFile, 'utf8').trim()
    assert(request.length > 0, 'empty request id file')
    const decision = input.decision
    if (decision !== 'approve' && decision !== 'reject' && decision !== 'defer')
      throw new Error('invalid decision')
    return {
      tool: 'reload_reply',
      args: {
        request,
        decision,
        ...(typeof input.reason === 'string' ? { reason: input.reason } : {}),
      },
    }
  },

  async jointWaitSubagent(context: TransformContext): Promise<TransformResult> {
    const input = inputOf(context)
    const ids = subagentIds(context)
    let selected: string[]
    if (typeof input.index === 'number') {
      const id = ids[input.index]
      assert(typeof id === 'string', `missing subagent start receipt at index ${input.index}`)
      selected = [id]
    } else {
      const indexes: readonly unknown[] = Array.isArray(input.indexes) ? input.indexes : [0, 1, 2]
      selected = indexes.map((index) => {
        assert(typeof index === 'number', 'index must be a number')
        const id = ids[index]
        assert(typeof id === 'string', `missing subagent start receipt at index ${index}`)
        return id
      })
    }
    return {
      tool: 'wait',
      args: {
        subagents: selected,
        mode: 'all',
        timeout_ms: typeof input.timeout_ms === 'number' ? input.timeout_ms : 60_000,
      },
    }
  },

  async jointWaitJob(context: TransformContext): Promise<TransformResult> {
    const input = inputOf(context)
    const job = jobStartOf(context)
    const target = typeof input.target === 'string' ? input.target : undefined
    return {
      tool: 'wait',
      args: {
        jobs: [{ ...(target === undefined ? {} : { target }), id: job.id }],
        mode: 'all',
        timeout_ms: typeof input.timeout_ms === 'number' ? input.timeout_ms : 20_000,
      },
    }
  },

  async jointReadJob(context: TransformContext): Promise<TransformResult> {
    const input = inputOf(context)
    const job = jobStartOf(context)
    const selector = input.selector === undefined ? job.selector : stringsOf(input.selector)
    return {
      tool: 'read',
      args: { target: 'result', path: job.path, selector },
    }
  },
}
