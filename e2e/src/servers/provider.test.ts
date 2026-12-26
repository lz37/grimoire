import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { readNdjson } from '../harness/events.ts'
import {
  BYTE_ATTRIBUTION,
  createRequestMeasurement,
  measureRequest,
  toolSurface,
} from '../harness/metrics.ts'
import { waitPort } from '../harness/ports.ts'
import { parseFinishedJobNotice, parseResultReadHint } from '../harness/result-hints.ts'
import {
  loadTransforms,
  parseScriptedMessages,
  transformContext,
  validateTransformResult,
} from '../harness/scripted.ts'

import type { ChildProcess } from 'node:child_process'

import type { ProviderCall } from '../harness/arguments.ts'
import type { ProviderEntry } from '../harness/events.ts'

const providerPath = path.join(import.meta.dirname, 'provider.ts')

function userMessage(content: string) {
  return { role: 'user', content }
}

void test('request measurement separates tool definitions, first results and retransmitted history by UTF8 bytes', () => {
  const state = createRequestMeasurement()
  const tools = [{ type: 'function', function: { name: 'read', parameters: { type: 'object' } } }]
  const user = { role: 'user', content: 'héllo' }
  const first = measureRequest(state, { tools, messages: [user] }, 321)
  assert.equal(first.totalBytes, 321)
  assert.equal(first.toolBytes, Buffer.byteLength(JSON.stringify(tools), 'utf8'))
  assert.equal(first.messageBytes, Buffer.byteLength(JSON.stringify([user]), 'utf8'))
  assert.equal(first.appendedBytes, Buffer.byteLength(JSON.stringify(user), 'utf8'))
  assert.equal(first.appendedCount, 1)
  assert.equal(first.historyBytes, 0)
  assert.equal(first.firstResultBytes, 0)
  assert.equal(first.firstResultCount, 0)
  assert.equal(first.dedupKey, 'tool_call_id')
  assert.match(BYTE_ATTRIBUTION.dedupKey, /tool_use_id/u)
  assert.match(BYTE_ATTRIBUTION.dedupKey, /tool_call_id/u)

  const assistant = {
    role: 'assistant',
    content: null,
    tool_calls: [
      { id: 'call_1_0', type: 'function', function: { name: 'read', arguments: '{}' } },
      { id: 'call_1_1', type: 'function', function: { name: 'read', arguments: '{}' } },
    ],
  }
  const resultA = { role: 'tool', tool_call_id: 'call_1_0', content: 'é' }
  const resultB = { role: 'tool', tool_call_id: 'call_1_1', content: '{"b":"你好🙂"}' }
  const secondMessages = [user, assistant, resultA, resultB]
  const second = measureRequest(state, { tools, messages: secondMessages }, 999)
  assert.equal(second.historyBytes, Buffer.byteLength(JSON.stringify(user), 'utf8'))
  assert.equal(second.appendedCount, 3)
  assert.equal(
    second.appendedBytes,
    Buffer.byteLength(JSON.stringify(assistant), 'utf8') +
      Buffer.byteLength(JSON.stringify(resultA), 'utf8') +
      Buffer.byteLength(JSON.stringify(resultB), 'utf8'),
  )
  assert.equal(second.firstResultCount, 2)
  assert.equal(
    second.firstResultBytes,
    Buffer.byteLength(resultA.content, 'utf8') + Buffer.byteLength(resultB.content, 'utf8'),
  )
  assert.equal(second.historyResultCount, 0)
  assert.equal(second.historyResultBytes, 0)

  const resultC = { role: 'tool', tool_call_id: 'call_2', content: 'third' }
  const third = measureRequest(
    state,
    { tools, messages: [...secondMessages, { role: 'assistant', content: 'next' }, resultC] },
    500,
  )
  assert.equal(third.historyResultCount, 2)
  assert.equal(
    third.historyResultBytes,
    Buffer.byteLength(resultA.content, 'utf8') + Buffer.byteLength(resultB.content, 'utf8'),
  )
  assert.equal(third.firstResultCount, 1)
  assert.equal(third.firstResultBytes, Buffer.byteLength(resultC.content, 'utf8'))
  assert.equal(third.appendedCount, 2)

  const anthropicState = createRequestMeasurement()
  const resultBlock = {
    role: 'user',
    content: [
      { type: 'tool_result', tool_use_id: 'toolu_1', content: [{ type: 'text', text: '结果' }] },
    ],
  }
  const firstAnthropic = measureRequest(anthropicState, { messages: [resultBlock] }, 100)
  assert.equal(firstAnthropic.firstResultCount, 1)
  assert.equal(firstAnthropic.firstResultBytes, Buffer.byteLength('结果', 'utf8'))
  const secondAnthropic = measureRequest(
    anthropicState,
    {
      messages: [
        resultBlock,
        {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'toolu_2', content: 'next' }],
        },
      ],
    },
    100,
  )
  assert.equal(secondAnthropic.historyResultCount, 1)
  assert.equal(secondAnthropic.historyResultBytes, Buffer.byteLength('结果', 'utf8'))
  assert.equal(secondAnthropic.firstResultCount, 1)
  assert.equal(secondAnthropic.firstResultBytes, Buffer.byteLength('next', 'utf8'))
  const review = measureRequest(
    anthropicState,
    {
      messages: [
        resultBlock,
        { role: 'assistant', content: 'done' },
        { role: 'user', content: 'review' },
      ],
    },
    140,
  )
  assert.equal(review.firstResultCount, 0)
  assert.equal(review.historyResultCount, 1)
  assert.equal(review.historyResultBytes, Buffer.byteLength('结果', 'utf8'))
})

void test('tool surface hashes ordered definitions without retaining descriptions', () => {
  const openai = {
    type: 'function',
    function: { name: 'a', description: 'secret prompt text', parameters: { type: 'object' } },
  }
  const direct = { name: 'b', description: 'other secret', input_schema: { type: 'object' } }
  const surface = toolSurface([openai, direct])
  assert.deepEqual(
    surface.map((entry) => entry.name),
    ['a', 'b'],
  )
  for (const [position, entry] of [openai, direct].entries()) {
    const serialized = JSON.stringify(entry)
    assert.equal(surface[position]?.bytes, Buffer.byteLength(serialized, 'utf8'))
    assert.equal(surface[position]?.digest, createHash('sha256').update(serialized).digest('hex'))
  }
  assert.equal(JSON.stringify(surface).includes('secret'), false)
})

void test('scripted message context correlates unique results and never trusts empty or duplicate IDs', () => {
  const parsed = parseScriptedMessages([
    { role: 'user', content: 'go' },
    {
      role: 'assistant',
      content: null,
      tool_calls: [
        { id: 'call_1_0', type: 'function', function: { name: 'read', arguments: '{"path":"a"}' } },
        { id: 'call_1_1', type: 'function', function: { name: 'mcp_tool_call', arguments: '{}' } },
      ],
    },
    { role: 'tool', tool_call_id: 'call_1_0', content: '{"a":1}' },
    { role: 'tool', tool_call_id: 'call_1_1', content: 'plain text' },
  ])
  assert.deepEqual(
    parsed.latest.map((result) => [result.callId, result.tool, result.json]),
    [
      ['call_1_0', 'read', { a: 1 }],
      ['call_1_1', 'mcp_tool_call', undefined],
    ],
  )
  assert.equal(parsed.latest[1]?.content, 'plain text')
  assert.equal(Object.hasOwn(parsed.latest[1] ?? {}, 'json'), false)

  const ambiguous = transformContext(
    [
      { role: 'user', content: 'go' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [
          { id: 'dup', type: 'function', function: { name: 'read', arguments: '{}' } },
          { id: 'dup', type: 'function', function: { name: 'write', arguments: '{}' } },
          { id: '', type: 'function', function: { name: 'read', arguments: '{}' } },
          { id: 'ok', type: 'function', function: { name: 'read', arguments: '{}' } },
        ],
      },
      { role: 'tool', tool_call_id: 'dup', content: 'duplicate call id' },
      { role: 'tool', tool_call_id: '', content: 'empty call id' },
      { role: 'tool', tool_call_id: 'ok', content: 'first result' },
      { role: 'tool', tool_call_id: 'ok', content: 'duplicate result id' },
      { role: 'tool', tool_call_id: 'missing', content: 'orphan result' },
    ],
    { request: 2, step: 1, delegated: false, phase: 'solve', input: {} },
  )
  assert.deepEqual(
    ambiguous.results.map((result) => [result.callId, result.tool]),
    [
      ['dup', null],
      ['', null],
      ['ok', null],
      ['ok', null],
      ['missing', null],
    ],
  )
  assert.deepEqual(
    ambiguous.messages
      .filter((message) => message.role === 'tool')
      .map((message) => message.toolName),
    [undefined, undefined, undefined, undefined, undefined],
  )

  assert.deepEqual(validateTransformResult({ tool: 'write', args: { x: 1 } }), {
    tool: 'write',
    args: { x: 1 },
  })
  assert.deepEqual(
    validateTransformResult({ calls: [{ tool: 'read' }, { tool: 'write', args: {} }] }),
    {
      calls: [{ tool: 'read' }, { tool: 'write', args: {} }],
    },
  )
  assert.throws(() => validateTransformResult({ tool: 'read', text: 'no' }))
  assert.throws(() => validateTransformResult({ calls: [] }))
})

async function freePort(): Promise<number> {
  const { promise, resolve, reject } = Promise.withResolvers<number>()
  const server = net.createServer()
  server.once('error', reject)
  server.listen(0, '127.0.0.1', () => {
    const address = server.address()
    const port = typeof address === 'object' && address !== null ? address.port : 0
    server.close(() => {
      if (port === 0) reject(new Error('no free port'))
      else resolve(port)
    })
  })
  return promise
}

async function startProvider(
  dir: string,
  runId: string,
  options: { readonly observe: boolean; readonly transformModule?: string },
): Promise<{ child: ChildProcess; port: number; logs: string[] }> {
  const port = await freePort()
  const logs: string[] = []
  const args = [providerPath, path.join(dir, 'scenario.json'), dir, runId, String(port)]
  if (options.transformModule !== undefined) args.push(options.transformModule)
  const env: NodeJS.ProcessEnv = { ...process.env, E2E_CALL_SHAPES: options.observe ? '1' : '0' }
  delete env.E2E_GATE
  const child = spawn(process.execPath, args, { env, stdio: ['ignore', 'pipe', 'pipe'] })
  child.stderr?.on('data', (chunk: Buffer) => logs.push(chunk.toString('utf8')))
  try {
    await waitPort(port, 'provider', 5000)
  } catch (error) {
    child.kill('SIGKILL')
    throw new Error(`${String(error)}: ${logs.join('')}`, { cause: error })
  }
  return { child, port, logs }
}

async function stopProvider(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return
  const { promise, resolve } = Promise.withResolvers<void>()
  child.once('close', () => resolve())
  child.kill('SIGKILL')
  await promise
}

interface ParsedChunk {
  choices?: {
    delta?: {
      content?: string
      role?: string
      tool_calls?: {
        index?: number
        id?: string
        type?: string
        function?: { name?: string; arguments?: string }
      }[]
    }
    finish_reason?: string | null
  }[]
}

function parseSse(text: string): ParsedChunk[] {
  return (
    text
      .split('\n\n')
      .map((frame) =>
        frame
          .split('\n')
          .filter((line) => line.startsWith('data:'))
          .map((line) => line.slice(5).trimStart())
          .join('\n'),
      )
      .filter((data) => data.length > 0 && data !== '[DONE]')
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- trusted SSE JSON from the local provider stub
      .map((data) => JSON.parse(data) as ParsedChunk)
  )
}

async function post(
  port: number,
  body: Record<string, unknown>,
): Promise<{ status: number; text: string; chunks: ParsedChunk[]; bytes: number }> {
  const payload = JSON.stringify(body)
  const response = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: payload,
  })
  const text = await response.text()
  return {
    status: response.status,
    text,
    chunks: parseSse(text),
    bytes: Buffer.byteLength(payload),
  }
}

void test('result read hints and job notices parse only the trusted read address shape', () => {
  const resultPath = '0123456789abcdef0123456789abcdef'
  assert.deepEqual(
    parseResultReadHint(
      `1200 lines stored; read with read { target: "result", path: "${resultPath}", selector: ["-200"] }`,
    ),
    { target: 'result', path: resultPath, selector: ['-200'] },
  )
  assert.deepEqual(
    parseResultReadHint(`next: read { target: "result", path: ".", selector: ["folded:4-5"] }`),
    { target: 'result', path: '.', selector: ['folded:4-5'] },
  )
  assert.deepEqual(
    parseResultReadHint(
      String.raw`bad_frame: read { target: \"result\", path: \"${resultPath}\", selector: [\"-50\"] }`,
    ),
    { target: 'result', path: resultPath, selector: ['-50'] },
  )
  assert.deepEqual(
    parseResultReadHint(`stored: read { target: "result", path: "${resultPath}", selector: [] }`),
    { target: 'result', path: resultPath, selector: [] },
  )
  assert.equal(
    parseResultReadHint(
      `result_read { target: "ws:proj", id: "${resultPath}", selector: ["-200"] }`,
    ),
    undefined,
  )
  assert.equal(
    parseResultReadHint(`read { target: "ws:proj", path: "${resultPath}", selector: ["-200"] }`),
    undefined,
  )
  for (const bad of ['./task', resultPath.toUpperCase(), resultPath.slice(1), `${resultPath}0`]) {
    assert.equal(
      parseResultReadHint(
        `read with read { target: "result", path: "${bad}", selector: ["-200"] }`,
      ),
      undefined,
      bad,
    )
  }
  assert.equal(
    parseResultReadHint(`read { target: "result", path: "${resultPath}", selector: ["img",] }`),
    undefined,
  )

  const notice = `[job finished] job 7-abc finished (completed, 3 lines); read: read { target: "result", path: "${resultPath}", selector: ["-200"] }`
  assert.deepEqual(parseFinishedJobNotice(notice), {
    jobId: '7-abc',
    target: 'result',
    path: resultPath,
    selector: ['-200'],
  })
  assert.equal(
    parseFinishedJobNotice(
      `started 7-abc (bash)\nread with read { target: "result", path: "${resultPath}", selector: ["-200"] }`,
    ),
    undefined,
  )
  assert.equal(
    parseFinishedJobNotice(
      '[job finished] job 7-abc finished (failed, 0 lines); no confirmed read target.',
    ),
    undefined,
  )
})

void test('provider derives the result path separately from launch hints and job notices', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'grimoire-provider-result-hints-'))
  const launchPath = 'b'.repeat(32)
  const noticePath = 'c'.repeat(32)
  fs.writeFileSync(
    path.join(dir, 'scenario.json'),
    JSON.stringify({
      steps: [
        {
          tool: 'read',
          args: { target: 'result', path: '$RESULT_PATH', selector: '$NEXT_SELECTOR' },
        },
        { tool: 'read', args: '$FINISHED_JOB' },
        { tool: 'job_kill', args: { id: '$JOB_ID' } },
        { text: 'done' },
      ],
    }),
  )
  const { child, port } = await startProvider(dir, 'r', { observe: false })
  const tools = [{ type: 'function', function: { name: 'read', parameters: { type: 'object' } } }]
  try {
    const messages = [
      { role: 'user', content: 'go' },
      {
        role: 'tool',
        tool_call_id: 't1',
        content: `started 7-abc (bash)\nread with read { target: "result", path: "${launchPath}", selector: ["-200"] }`,
      },
      {
        role: 'user',
        content: `[job finished] job 7-abc finished (completed, 3 lines); read: read { target: "result", path: "${noticePath}", selector: ["-20"] }`,
      },
    ]
    const first = await post(port, { model: 'grimoire-smoke', tools, messages })
    assert.deepEqual(
      JSON.parse(
        first.chunks[0]?.choices?.[0]?.delta?.tool_calls?.[0]?.function?.arguments ?? 'null',
      ),
      { target: 'result', path: launchPath, selector: ['-200'] },
    )
    const second = await post(port, { model: 'grimoire-smoke', tools, messages })
    assert.deepEqual(
      JSON.parse(
        second.chunks[0]?.choices?.[0]?.delta?.tool_calls?.[0]?.function?.arguments ?? 'null',
      ),
      { target: 'result', path: noticePath, selector: ['-20'] },
    )
    const third = await post(port, { model: 'grimoire-smoke', tools, messages })
    assert.deepEqual(
      JSON.parse(
        third.chunks[0]?.choices?.[0]?.delta?.tool_calls?.[0]?.function?.arguments ?? 'null',
      ),
      { id: '7-abc' },
    )
  } finally {
    await stopProvider(child)
  }
})

void test('provider emits multi-call turns, data-dependent transforms and scalar attribution; serial stays unchanged', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'grimoire-provider-test-'))
  const logDir = dir
  const transformsPath = path.join(dir, 'transforms.mjs')
  fs.writeFileSync(
    transformsPath,
    `export const transforms = {
  combine(context) {
    const [first, second] = context.latest
    return {
      tool: 'write',
      args: {
        label: context.input?.label,
        alpha: first?.json?.alpha,
        beta: second?.json?.beta,
        count: context.latest.length,
        request: context.request,
        step: context.step,
        delegated: context.delegated,
        phase: context.phase,
        tools: context.results.map((result) => result.tool),
      },
    }
  },
}
`,
  )
  const scenario = {
    steps: [
      {
        calls: [
          { tool: 'read', args: { target: 'ws:x', path: 'a.txt' } },
          { tool: 'read', args: { target: 'ws:x', path: 'b.txt' } },
        ],
      },
      { transform: 'combine', input: { label: 'merged' } },
      { text: 'solve done' },
      { text: 'review done' },
    ],
    child: {
      task: 'child task',
      steps: [{ tool: 'read', args: { path: 'c.txt' } }, { text: 'child done' }],
    },
  }
  fs.writeFileSync(path.join(dir, 'scenario.json'), JSON.stringify(scenario))
  const tools = [{ type: 'function', function: { name: 'read', parameters: { type: 'object' } } }]
  const user = { role: 'user', content: 'do task' }
  const runId = 'p'
  const { child, port } = await startProvider(dir, runId, {
    observe: true,
    transformModule: transformsPath,
  })
  let firstBytes = 0
  let secondBytes = 0
  let thirdBytes = 0
  let fourthBytes = 0
  let fifthBytes = 0
  let sixthBytes = 0
  try {
    const title = await post(port, {
      model: 'grimoire-smoke',
      messages: [{ role: 'user', content: 'Create a concise title' }],
      tools: [],
    })
    assert.equal(title.status, 200)

    const firstBody = {
      model: 'grimoire-smoke',
      tools,
      messages: [user],
    }
    const first = await post(port, firstBody)
    firstBytes = first.bytes
    assert.equal(first.status, 200)
    const firstDelta = first.chunks[0]?.choices?.[0]?.delta
    assert.equal(firstDelta?.role, 'assistant')
    assert.equal(firstDelta?.tool_calls?.length, 2)
    assert.deepEqual(
      firstDelta?.tool_calls?.map((call) => call.id),
      ['call_1_0', 'call_1_1'],
    )
    assert.deepEqual(
      firstDelta?.tool_calls?.map((call) => JSON.parse(call.function?.arguments ?? 'null')),
      [
        { target: 'ws:x', path: 'a.txt' },
        { target: 'ws:x', path: 'b.txt' },
      ],
    )
    assert.equal(first.chunks.at(-1)?.choices?.[0]?.finish_reason, 'tool_calls')

    const assistantCalls = {
      role: 'assistant',
      content: null,
      tool_calls: [
        { id: 'call_1_0', type: 'function', function: { name: 'read', arguments: '{}' } },
        { id: 'call_1_1', type: 'function', function: { name: 'read', arguments: '{}' } },
      ],
    }
    const resultA = { role: 'tool', tool_call_id: 'call_1_0', content: '{"alpha":1}' }
    const resultB = { role: 'tool', tool_call_id: 'call_1_1', content: '{"beta":"你好🙂"}' }
    const secondMessages = [user, assistantCalls, resultA, resultB]
    const secondBody = { model: 'grimoire-smoke', tools, messages: secondMessages }
    const second = await post(port, secondBody)
    secondBytes = second.bytes
    assert.equal(second.status, 200)
    const secondCall = second.chunks[0]?.choices?.[0]?.delta?.tool_calls?.[0]
    assert.equal(secondCall?.id, 'call_2')
    assert.equal(secondCall?.function?.name, 'write')
    assert.deepEqual(JSON.parse(secondCall?.function?.arguments ?? 'null'), {
      label: 'merged',
      alpha: 1,
      beta: '你好🙂',
      count: 2,
      request: 2,
      step: 1,
      delegated: false,
      phase: 'solve',
      tools: ['read', 'read'],
    })
    assert.equal(second.chunks.at(-1)?.choices?.[0]?.finish_reason, 'tool_calls')

    const resultWrite = { role: 'tool', tool_call_id: 'call_2', content: 'written' }
    const thirdMessages = [
      ...secondMessages,
      {
        role: 'assistant',
        content: null,
        tool_calls: [
          { id: 'call_2', type: 'function', function: { name: 'write', arguments: '{}' } },
        ],
      },
      resultWrite,
    ]
    const thirdBody = { model: 'grimoire-smoke', tools, messages: thirdMessages }
    const third = await post(port, thirdBody)
    thirdBytes = third.bytes
    assert.equal(third.status, 200)
    assert.equal(
      third.chunks.map((chunk) => chunk.choices?.[0]?.delta?.content ?? '').join(''),
      'solve done',
    )
    assert.equal(third.chunks.at(-1)?.choices?.[0]?.finish_reason, 'stop')

    const fourthBody = {
      model: 'grimoire-smoke',
      tools: [
        {
          type: 'function',
          function: { name: 'shell', parameters: { type: 'object', required: ['command'] } },
        },
      ],
      messages: [
        ...thirdMessages,
        { role: 'assistant', content: 'solve done' },
        { role: 'user', content: 'review now' },
      ],
    }
    const fourth = await post(port, fourthBody)
    fourthBytes = fourth.bytes
    assert.equal(fourth.status, 200)
    assert.equal(
      fourth.chunks.map((chunk) => chunk.choices?.[0]?.delta?.content ?? '').join(''),
      'review done',
    )

    const fifthBody = {
      model: 'grimoire-smoke',
      tools,
      messages: [{ role: 'user', content: 'child task' }],
    }
    const fifth = await post(port, fifthBody)
    fifthBytes = fifth.bytes
    assert.equal(fifth.status, 200)
    const childCall = fifth.chunks[0]?.choices?.[0]?.delta?.tool_calls?.[0]
    assert.equal(childCall?.id, 'call_5')
    assert.equal(childCall?.function?.name, 'read')

    const sixthBody = {
      model: 'grimoire-smoke',
      tools,
      messages: [
        { role: 'user', content: 'child task' },
        {
          role: 'assistant',
          content: null,
          tool_calls: [
            { id: 'call_5', type: 'function', function: { name: 'read', arguments: '{}' } },
          ],
        },
        { role: 'tool', tool_call_id: 'call_5', content: 'child result' },
      ],
    }
    const sixth = await post(port, sixthBody)
    sixthBytes = sixth.bytes
    assert.equal(sixth.status, 200)
    assert.equal(
      sixth.chunks.map((chunk) => chunk.choices?.[0]?.delta?.content ?? '').join(''),
      'child done',
    )
  } finally {
    await stopProvider(child)
  }

  const entries = readNdjson<ProviderEntry>(path.join(logDir, `${runId}-requests.ndjson`))
  assert.equal(entries[0]?.kind, 'title')
  assert.equal(entries[0]?.totalBytes, undefined)
  assert.equal(entries.length, 7)
  const [, request1, request2, request3, request4, request5, request6] = entries
  assert.equal(request1?.totalBytes, firstBytes)
  assert.equal(request2?.totalBytes, secondBytes)
  assert.equal(request3?.totalBytes, thirdBytes)
  assert.equal(request4?.totalBytes, fourthBytes)
  assert.equal(request5?.totalBytes, fifthBytes)
  assert.equal(request6?.totalBytes, sixthBytes)
  assert.equal(request1?.toolBytes, Buffer.byteLength(JSON.stringify(tools), 'utf8'))
  assert.equal(request1?.messageBytes, Buffer.byteLength(JSON.stringify([user]), 'utf8'))
  const expectedSurface = toolSurface(tools)
  assert.deepEqual(request1?.surface, expectedSurface)
  assert.equal(request2?.surface, undefined)
  assert.equal(request3?.surface, undefined)
  assert.equal(request1?.toolAudit?.resultEntry, 'read')
  assert.equal(request2?.toolAudit, undefined)
  assert.equal(request4?.surface?.[0]?.name, 'shell')
  assert.equal(request4?.toolAudit?.shellOnlyCommandRequired, true)
  assert.equal(request4?.toolAudit?.readPresent, false)
  assert.deepEqual(request5?.surface, expectedSurface)
  assert.equal(request5?.toolAudit?.readPresent, true)
  assert.equal(request6?.surface, undefined)
  assert.equal(request1?.kind, 'tool')
  assert.equal(request1?.toolCalls, 2)
  assert.equal(request1?.appendedCount, 1)
  assert.equal(request1?.firstResultCount, 0)
  assert.equal(request1?.phase, 'solve')
  assert.equal(request2?.toolCalls, 1)
  assert.equal(request2?.appendedCount, 3)
  assert.equal(request2?.firstResultCount, 2)
  assert.equal(
    request2?.firstResultBytes,
    Buffer.byteLength('{"alpha":1}', 'utf8') + Buffer.byteLength('{"beta":"你好🙂"}', 'utf8'),
  )
  assert.equal(request2?.historyResultCount, 0)
  assert.equal(request3?.kind, 'text')
  assert.equal(request3?.toolCalls, 0)
  assert.equal(request3?.appendedCount, 2)
  assert.equal(request3?.firstResultCount, 1)
  assert.equal(request3?.firstResultBytes, Buffer.byteLength('written', 'utf8'))
  assert.equal(request3?.historyResultCount, 2)
  assert.equal(
    request3?.historyResultBytes,
    Buffer.byteLength('{"alpha":1}', 'utf8') + Buffer.byteLength('{"beta":"你好🙂"}', 'utf8'),
  )
  assert.equal(request4?.phase, 'review')
  assert.equal(request4?.priorAssistant, true)
  assert.equal(request5?.delegated, true)
  assert.equal(request5?.phase, 'solve')
  assert.equal(request5?.toolCalls, 1)
  assert.equal(request6?.delegated, true)
  assert.equal(request6?.toolCalls, 0)

  const calls = readNdjson<ProviderCall>(path.join(logDir, `${runId}-calls.ndjson`))
  assert.deepEqual(
    calls.map((call) => [call.request, call.callId, call.tool]),
    [
      [1, 'call_1_0', 'read'],
      [1, 'call_1_1', 'read'],
      [2, 'call_2', 'write'],
      [5, 'call_5', 'read'],
    ],
  )
  const serialDir = fs.mkdtempSync(path.join(os.tmpdir(), 'grimoire-provider-serial-'))
  fs.writeFileSync(
    path.join(serialDir, 'scenario.json'),
    JSON.stringify({ steps: [{ tool: 'read', args: { path: 'x' } }] }),
  )
  const serial = await startProvider(serialDir, 's', { observe: true })
  try {
    const response = await post(serial.port, {
      model: 'grimoire-smoke',
      tools,
      messages: [user],
    })
    assert.equal(response.status, 200)
    const call = response.chunks[0]?.choices?.[0]?.delta?.tool_calls
    assert.equal(call?.length, 1)
    assert.equal(call?.[0]?.id, 'call_0')
    assert.deepEqual(JSON.parse(call?.[0]?.function?.arguments ?? 'null'), { path: 'x' })
  } finally {
    await stopProvider(serial.child)
  }
  const serialEntries = readNdjson<ProviderEntry>(path.join(serialDir, 's-requests.ndjson'))
  assert.equal(serialEntries.length, 1)
  assert.equal(serialEntries[0]?.toolCalls, 1)
  assert.deepEqual(serialEntries[0]?.surface, toolSurface(tools))

  const legacyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'grimoire-provider-legacy-'))
  fs.writeFileSync(
    path.join(legacyDir, 'scenario.json'),
    JSON.stringify({ steps: [{ tool: 'read', args: { path: 'x' } }] }),
  )
  const legacy = await startProvider(legacyDir, 'l', { observe: false })
  try {
    const response = await post(legacy.port, {
      model: 'grimoire-smoke',
      tools,
      messages: [user],
    })
    assert.equal(response.status, 200)
    assert.equal(response.chunks[0]?.choices?.[0]?.delta?.tool_calls?.[0]?.id, 'call_0')
  } finally {
    await stopProvider(legacy.child)
  }
  const legacyEntries = readNdjson<ProviderEntry>(path.join(legacyDir, 'l-requests.ndjson'))
  assert.equal(legacyEntries[0]?.kind, 'tool')
  assert.equal(legacyEntries[0]?.totalBytes, undefined)
  assert.equal(
    fs.existsSync(path.join(legacyDir, 'l-request-0.json')),
    true,
    'legacy debug request file stays available outside E2E_CALL_SHAPES',
  )

  assert.equal((await loadTransforms(transformsPath)).combine !== undefined, true)
})

void test('interleaved delegated branches keep their own steps and do not capture later parent notices', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'grimoire-provider-branches-'))
  const tools = [{ type: 'function', function: { name: 'read', parameters: { type: 'object' } } }]
  const assistant = { role: 'assistant', content: 'earlier answer' }
  try {
    fs.writeFileSync(
      path.join(dir, 'scenario.json'),
      JSON.stringify({
        steps: [{ text: 'parent opened' }, { text: 'parent closed' }],
        child: [
          {
            task: 'delegated orchard task',
            steps: [{ text: 'orchard started' }, { text: 'orchard done' }],
          },
          {
            task: 'delegated river task',
            steps: [{ text: 'river started' }, { text: 'river done' }],
          },
        ],
        compaction: { model: 'summary-route', text: 'checkpoint text' },
      }),
    )
    const { child, port } = await startProvider(dir, 'branches', { observe: false })
    try {
      for (const [messages, expected] of [
        [[userMessage('root task')], 'parent opened'],
        [[userMessage('delegated orchard task')], 'orchard started'],
        [[userMessage('delegated river task')], 'river started'],
        [
          [
            userMessage('delegated orchard task'),
            assistant,
            userMessage('the delegated river task finished'),
          ],
          'orchard done',
        ],
        [
          [userMessage('root task'), assistant, userMessage('the delegated orchard task finished')],
          'parent closed',
        ],
        [[userMessage('delegated river task')], 'river done'],
      ] as const) {
        // oxlint-disable-next-line no-await-in-loop -- each request consumes the next scripted branch step
        const reply = await post(port, { model: 'grimoire-smoke', tools, messages })
        assert.equal(reply.status, 200)
        assert.equal(reply.chunks[0]?.choices?.[0]?.delta?.content, expected)
      }
      const summary = await post(port, {
        model: 'summary-route',
        messages: [userMessage('Summarize prior context')],
        tools,
      })
      assert.equal(summary.chunks[0]?.choices?.[0]?.delta?.content, 'checkpoint text')
    } finally {
      await stopProvider(child)
    }
    const entries = readNdjson<ProviderEntry>(path.join(dir, 'branches-requests.ndjson'))
    assert.deepEqual(
      entries.map(({ branch, kind }) => [kind, branch]),
      [
        ['text', undefined],
        ['text', 0],
        ['text', 1],
        ['text', 0],
        ['text', undefined],
        ['text', 1],
        ['compact', undefined],
      ],
    )
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
