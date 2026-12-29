import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'

import { object, toolArguments } from '../harness/arguments.ts'
import { forwardLocal, LIVE_MEMORY_LIMIT } from '../harness/live-provider.ts'
import {
  auditTools,
  BYTE_ATTRIBUTION,
  createRequestMeasurement,
  measureRequest,
} from '../harness/metrics.ts'
import { parseFinishedJobNotice, parseResultReadHint } from '../harness/result-hints.ts'
import {
  loadTransforms,
  messageText,
  scriptBranches,
  transformContext,
  validateTransformResult,
} from '../harness/scripted.ts'

import type { LiveModel } from '../harness/live-provider.ts'
import type {
  RawMessage,
  ScriptBranch,
  ScriptStep,
  ScriptedTransforms,
  TransformContext,
} from '../harness/scripted.ts'

interface ProviderScenario {
  readonly steps: readonly ScriptStep[]
  readonly child?: ScriptBranch | readonly ScriptBranch[]
  readonly compaction?: { readonly model: string; readonly text: string }
  readonly live?: LiveModel & { readonly prompt: string }
}

const [scenarioPath, logDir, runId, portText, transformModule] = process.argv.slice(2)
if (
  scenarioPath === undefined ||
  logDir === undefined ||
  runId === undefined ||
  portText === undefined
) {
  throw new Error(
    'usage: provider.ts <scenario.json> <log-dir> <run-id> <port> [trusted-transform-module]',
  )
}

const port = Number(portText)
const gate = process.env.E2E_GATE
// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- trusted scenario JSON written by the harness
const scenario = JSON.parse(fs.readFileSync(scenarioPath, 'utf8')) as ProviderScenario
// Runtime plugin loading: the trusted module path comes from harness code, never
// from scenario JSON, request bodies or model output. A scenario only names an
// entry in this table.
const transforms: ScriptedTransforms =
  transformModule === undefined ? {} : await loadTransforms(transformModule)
function branchState(steps: readonly ScriptStep[]) {
  return {
    steps: [...steps],
    next: 0,
    phase: 'solve',
    recordedPhase: undefined as string | undefined,
    finished: false,
    measurement: createRequestMeasurement(),
  }
}
const children = scriptBranches(scenario.child).map(({ task, steps }) => ({
  task,
  state: branchState(steps),
}))
const parent = branchState(scenario.steps)
fs.mkdirSync(logDir, { recursive: true })
const logPath = path.join(logDir, `${runId}-requests.ndjson`)

function record(entry: Record<string, unknown>): void {
  fs.appendFileSync(logPath, `${JSON.stringify(entry)}\n`)
}

function readBody(req: http.IncomingMessage): Promise<{ text: string; bytes: number }> {
  const { promise, resolve } = Promise.withResolvers<{ text: string; bytes: number }>()
  const chunks: Buffer[] = []
  req.on('data', (chunk: Buffer) => chunks.push(chunk))
  req.on('end', () => {
    const buffer = Buffer.concat(chunks)
    resolve({ text: buffer.toString('utf8'), bytes: buffer.length })
  })
  return promise
}

const sleep = (ms: number): Promise<void> => {
  const { promise, resolve } = Promise.withResolvers<void>()
  setTimeout(resolve, ms)
  return promise
}

/**
 * Wait for the gate file (`E2E_GATE`), which the harness creates once every node
 * reports `authenticated`; that is what makes the first tool call land on a live
 * link instead of a sleep.
 */
async function waitForGate(): Promise<void> {
  if (gate === undefined) return
  for (let at = 0; at < 600; at += 1) {
    if (fs.existsSync(gate)) return
    // oxlint-disable-next-line no-await-in-loop -- poll for the harness-created gate file
    await sleep(50)
  }
  throw new Error(`gate ${gate} did not appear within 30s`)
}

function sse(res: http.ServerResponse, chunks: readonly unknown[]): void {
  res.writeHead(200, {
    'content-type': 'text/event-stream',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
  })
  for (const chunk of chunks) res.write(`data: ${JSON.stringify(chunk)}\n\n`)
  res.write('data: [DONE]\n\n')
  res.end()
}

function base(model: string): Record<string, unknown> {
  return { id: 'chatcmpl-e2e', object: 'chat.completion.chunk', created: 0, model }
}

interface OutgoingCall {
  readonly tool: string
  readonly args: unknown
  readonly callId: string
}

function toolCallsChunks(model: string, calls: readonly OutgoingCall[]): Record<string, unknown>[] {
  return [
    {
      ...base(model),
      choices: [
        {
          index: 0,
          delta: {
            role: 'assistant',
            tool_calls: calls.map((call, index) => ({
              index,
              id: call.callId,
              type: 'function',
              function: { name: call.tool, arguments: JSON.stringify(call.args) },
            })),
          },
          finish_reason: null,
        },
      ],
    },
    { ...base(model), choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
  ]
}

function textChunks(model: string, text: string): Record<string, unknown>[] {
  return [
    {
      ...base(model),
      choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }],
    },
    { ...base(model), choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
  ]
}

/** Only a tool result or an actual completion message can supply a continuation. */
function substitute(value: unknown, messages: readonly RawMessage[]): unknown {
  const tool = messages.findLast((message) => message.role === 'tool')
  const latest = tool === undefined ? '' : messageText(tool)
  const discoveredTarget = (pattern: RegExp): string => {
    const target = pattern.exec(latest)?.[1]
    if (!target) throw new Error(`no target from the latest tool result for ${String(pattern)}`)
    return target
  }
  const lastMatch = (pattern: RegExp, role = 'tool'): RegExpExecArray => {
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i].role !== role) continue
      const match = pattern.exec(messageText(messages[i]))
      if (match !== null) return match
    }
    throw new Error(`no ${role} message supplies ${String(pattern)}`)
  }
  const latestResultHint = () => {
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i].role !== 'tool') continue
      const hint = parseResultReadHint(messageText(messages[i]))
      if (hint !== undefined) return hint
    }
    throw new Error('no tool message supplies a result read hint')
  }
  const finishedNotice = () => {
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i].role !== 'user') continue
      const notice = parseFinishedJobNotice(messageText(messages[i]))
      if (notice !== undefined) return notice
    }
    throw new Error('no user message supplies a job-finished read notice')
  }
  const resolve = (input: unknown): unknown => {
    if (Array.isArray(input)) return input.map(resolve)
    if (input !== null && typeof input === 'object') {
      return Object.fromEntries(Object.entries(input).map(([key, item]) => [key, resolve(item)]))
    }
    if (typeof input !== 'string' || !input.includes('$')) return input
    switch (input) {
      case '$NODE_TARGET':
        return discoveredTarget(/\| (node:[^ ]+) \|/u)
      case '$OPEN_TARGET':
        return discoveredTarget(/target=(ws:[^\s]+)/u)
      case '$WORKSPACE_TARGET':
        return discoveredTarget(/- (ws:[^ ]+) /u)
      case '$GUARD_ID': {
        // In both wait scenarios the guard started immediately before the
        // notifying job. Earlier, already-finished jobs are not guards.
        let foundLatest = false
        for (let i = messages.length - 1; i >= 0; i--) {
          if (messages[i].role !== 'tool') continue
          const match = /^started (\S+) \(/u.exec(messageText(messages[i]))
          if (!match) continue
          if (foundLatest) return match[1]
          foundLatest = true
        }
        throw new Error('missing wait guard job')
      }
      case '$CHILD_ID':
        return lastMatch(/started subagent ([\w.-]+)/u)[1]
      case '$FINISHED_JOB': {
        const notice = finishedNotice()
        return { target: notice.target, path: notice.path, selector: notice.selector }
      }
      case '$RESULT_PATH':
        return latestResultHint().path
      case '$NEXT_SELECTOR':
        return latestResultHint().selector
      case '$RESULT_TARGET':
      case '$RESULT_ID':
        throw new Error(
          `obsolete result placeholder ${input}; use target "result" and $RESULT_PATH`,
        )
      case '$JOB_ID':
        return lastMatch(/started ([\w.:-]+) \(/u)[1]
      default:
        return input.includes('$JOB_ID')
          ? input.replaceAll('$JOB_ID', lastMatch(/started ([\w.:-]+) \(/u)[1])
          : input
    }
  }
  return resolve(value)
}

interface ResolvedCall {
  readonly tool: string
  readonly args: unknown
}

type ResolvedStep =
  | { readonly kind: 'calls'; readonly calls: readonly ResolvedCall[]; readonly multi: boolean }
  | { readonly kind: 'text'; readonly text: string }

function checkedCalls(value: unknown, label: string): readonly ResolvedCall[] {
  const calls: readonly unknown[] = Array.isArray(value) ? value : []
  if (calls.length === 0) throw new Error(`${label} must be a non-empty array`)
  return calls.map((call, position) => {
    if (!object(call)) throw new Error(`${label}[${position}] requires a string tool`)
    const tool = call['tool']
    if (typeof tool !== 'string') throw new Error(`${label}[${position}] requires a string tool`)
    return { tool, args: call['args'] }
  })
}

async function resolveStep(
  step: ScriptStep,
  messages: readonly RawMessage[],
  context: () => TransformContext,
  registry: ScriptedTransforms,
): Promise<ResolvedStep> {
  if (step.transform !== undefined) {
    if (typeof step.transform !== 'string') throw new Error('step transform must be a string')
    const transform = registry[step.transform]
    if (transform === undefined) throw new Error(`unknown scripted transform: ${step.transform}`)
    const result = validateTransformResult(await transform(context()))
    if ('text' in result) return { kind: 'text', text: String(substitute(result.text, messages)) }
    if ('calls' in result) {
      const calls = checkedCalls(result.calls, 'transform calls')
      return {
        kind: 'calls',
        multi: true,
        calls: calls.map((call) => ({
          tool: call.tool,
          args: substitute(call.args ?? {}, messages),
        })),
      }
    }
    return {
      kind: 'calls',
      multi: false,
      calls: [{ tool: result.tool, args: substitute(result.args ?? {}, messages) }],
    }
  }
  if (step.calls !== undefined) {
    const calls = checkedCalls(step.calls, 'step calls')
    return {
      kind: 'calls',
      multi: true,
      calls: calls.map((call) => ({
        tool: call.tool,
        args: substitute(call.args ?? {}, messages),
      })),
    }
  }
  if (step.tool !== undefined) {
    if (typeof step.tool !== 'string') throw new Error('step tool must be a string')
    return {
      kind: 'calls',
      multi: false,
      calls: [{ tool: step.tool, args: substitute(step.args ?? {}, messages) }],
    }
  }
  return { kind: 'text', text: String(substitute(step.text ?? 'ok', messages)) }
}

let received = 0
let forwarded = 0

/**
 * The deterministic OpenAI-completions stub. Each non-title chat request
 * consumes one step: a `tool` step streams one tool call, `calls` streams
 * several flat tool_calls in one assistant message, a `text` step streams one
 * text answer, a `transform` step derives its output from actual prior tool
 * results, and `delay_ms` pauses before answering.
 */
const server = http.createServer(async (req, res) => {
  if (req.method === 'GET' && req.url === '/v1/models') {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ data: [{ id: 'grimoire-smoke', object: 'model' }] }))
    return
  }
  if (req.method !== 'POST' || !req.url?.startsWith('/v1/chat/completions')) {
    res.writeHead(404).end()
    return
  }
  const started = performance.now()
  const { text: bodyText, bytes: bodyBytes } = await readBody(req)
  let body: Record<string, unknown>
  try {
    const parsed: unknown = JSON.parse(bodyText)
    if (!object(parsed)) throw new Error('not an object')
    body = parsed
  } catch {
    res.writeHead(400).end()
    return
  }
  const model = typeof body.model === 'string' ? body.model : 'grimoire-smoke'
  const rawMessages = body.messages
  const messages: readonly RawMessage[] = Array.isArray(rawMessages)
    ? rawMessages.filter((message): message is RawMessage => object(message))
    : []
  const serialized = JSON.stringify(messages)
  const tools = Array.isArray(body.tools) ? body.tools.length : 0
  const isTitle = /Create a concise title/iu.test(serialized) || tools === 0
  const index = received
  received += 1

  // Native compaction replays the original tool catalog on its own model route.
  if (scenario.compaction?.model === model) {
    record({ index, runId, kind: 'compact', tools })
    fs.writeFileSync(path.join(logDir, `${runId}-request-${index}.json`), bodyText)
    sse(res, textChunks(model, scenario.compaction.text))
    return
  }

  if (isTitle) {
    record({ index, runId, kind: 'title', tools })
    sse(res, textChunks(model, 'E2E harness'))
    return
  }

  await waitForGate()
  // Route by the delegated task, not by later notices describing another Agent.
  // A fork inherits earlier assistant turns, so its task arrives after the first
  // assistant as an exact agent relay: `Agent <name> sent a message: <task>`.
  const firstAssistant = messages.findIndex((message) => message.role === 'assistant')
  const opening = firstAssistant === -1 ? messages : messages.slice(0, firstAssistant)
  const relayedTask = (message: RawMessage): string | undefined => {
    if (message.role !== 'user') return undefined
    const text = messageText(message)
    const prefix = /^Agent [^ ]+ sent a message:\s*/u.exec(text)
    return prefix === null ? undefined : text.slice(prefix[0].length).trim()
  }
  const child = children.findIndex(
    ({ task: marker }) =>
      opening.some((message) => message.role === 'user' && messageText(message).includes(marker)) ||
      messages.some((message) => relayedTask(message) === marker),
  )
  const delegated = child !== -1
  const branch = delegated ? children[child].state : parent
  const identity = { delegated, ...(delegated && children.length > 1 ? { branch: child } : {}) }
  const stepIndex = branch.next
  const rawStep = branch.steps.shift()
  const live = scenario.live
  if (
    rawStep === undefined &&
    !delegated &&
    live !== undefined &&
    opening.some((message) => message.role === 'user' && messageText(message).includes(live.prompt))
  ) {
    if (forwarded >= LIVE_MEMORY_LIMIT) {
      record({ index, runId, kind: 'script_error', delegated, error: 'live request limit' })
      res.writeHead(429).end('live memory acceptance request limit reached')
      return
    }
    forwarded += 1
    record({ index, runId, kind: 'live', delegated, tools })
    fs.writeFileSync(path.join(logDir, `${runId}-request-${index}.json`), bodyText, { mode: 0o600 })
    await forwardLocal(live, body, res)
    return
  }
  const step: ScriptStep = rawStep ?? { text: `SCRIPT_EXHAUSTED after ${index} requests` }
  if (rawStep !== undefined) branch.next += 1
  if (typeof step.phase === 'string') branch.phase = step.phase
  else if (!delegated && branch.finished && branch.phase === 'solve') branch.phase = 'review'
  const phase = branch.phase

  const observe = process.env.E2E_CALL_SHAPES === '1'
  const measurement = observe ? measureRequest(branch.measurement, body, bodyBytes) : undefined
  let resolved: ResolvedStep
  try {
    resolved = await resolveStep(
      step,
      messages,
      () =>
        transformContext(messages, {
          request: index,
          step: stepIndex,
          delegated,
          phase,
          input: step.input,
          tools: body.tools,
        }),
      transforms,
    )
  } catch (error) {
    record({
      index,
      runId,
      kind: 'script_error',
      ...identity,
      phase,
      error: error instanceof Error ? error.name : 'Error',
    })
    res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' }).end('script error')
    return
  }
  const callCount = resolved.kind === 'calls' ? resolved.calls.length : 0
  const definitions = observe && branch.recordedPhase !== phase ? auditTools(body.tools) : undefined
  const measured = measurement ?? {}
  record({
    index,
    runId,
    kind: resolved.kind === 'calls' ? 'tool' : 'text',
    ...identity,
    phase,
    ...(observe
      ? {
          priorAssistant: messages.some((m) => m.role === 'assistant'),
          feedbackVisible: bodyText.includes('blame'),
          ...measured,
          toolCalls: callCount,
          dedupKey: BYTE_ATTRIBUTION.dedupKey,
          ...(definitions === undefined
            ? {}
            : { surface: definitions.surface, toolAudit: definitions.audit }),
        }
      : { step }),
    tools,
    messageCount: Array.isArray(body.messages) ? body.messages.length : 0,
  })
  if (definitions !== undefined) branch.recordedPhase = phase
  if (!observe) fs.writeFileSync(path.join(logDir, `${runId}-request-${index}.json`), bodyText)
  if (step.delay_ms) await sleep(step.delay_ms)

  if (resolved.kind === 'calls') {
    const callIds = resolved.multi
      ? resolved.calls.map((_, position) => `call_${index}_${position}`)
      : [`call_${index}`]
    if (observe) {
      const elapsedMs = performance.now() - started
      for (const [position, call] of resolved.calls.entries()) {
        const callId = callIds[position]
        if (callId === undefined) continue
        const entry = {
          request: index,
          callId,
          tool: call.tool,
          ...toolArguments(call.tool, call.args),
          elapsedMs,
          ...identity,
          phase,
        }
        fs.appendFileSync(path.join(logDir, `${runId}-calls.ndjson`), `${JSON.stringify(entry)}\n`)
      }
    }
    branch.finished = false
    sse(
      res,
      toolCallsChunks(
        model,
        resolved.calls.map((call, position) => ({
          tool: call.tool,
          args: call.args,
          callId: callIds[position] ?? `call_${index}_${position}`,
        })),
      ),
    )
    return
  }
  branch.finished = true
  sse(res, textChunks(model, resolved.text))
})

server.listen(port, '127.0.0.1', () => {
  console.error(`provider listening on ${port} (${scenarioPath})`)
})
