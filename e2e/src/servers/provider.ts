import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'

import { toolArguments } from '../harness/arguments.ts'

import type { Scenario } from '../mode/scenario.ts'

const [scenarioPath, logDir, runId, portText] = process.argv.slice(2)
if (
  scenarioPath === undefined ||
  logDir === undefined ||
  runId === undefined ||
  portText === undefined
) {
  throw new Error('usage: provider.ts <scenario.json> <log-dir> <run-id> <port>')
}

const port = Number(portText)
const gate = process.env.E2E_GATE
const scenario = JSON.parse(fs.readFileSync(scenarioPath, 'utf8')) as Pick<
  Scenario,
  'steps' | 'child'
>
const steps = [...scenario.steps]
const childSteps = [...(scenario.child?.steps ?? [])]
fs.mkdirSync(logDir, { recursive: true })
const logPath = path.join(logDir, `${runId}-requests.ndjson`)

function record(entry: Record<string, unknown>): void {
  fs.appendFileSync(logPath, `${JSON.stringify(entry)}\n`)
}

function readBody(req: http.IncomingMessage): Promise<string> {
  const { promise, resolve } = Promise.withResolvers<string>()
  const chunks: Buffer[] = []
  req.on('data', (chunk: Buffer) => chunks.push(chunk))
  req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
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

function toolCallChunks(
  model: string,
  name: string,
  args: unknown,
  callId: string,
): Record<string, unknown>[] {
  return [
    {
      ...base(model),
      choices: [
        {
          index: 0,
          delta: {
            role: 'assistant',
            tool_calls: [
              {
                index: 0,
                id: callId,
                type: 'function',
                function: { name, arguments: JSON.stringify(args) },
              },
            ],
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

interface Message {
  readonly role: string
  readonly content: string | readonly { text?: string }[] | null
}

function messageText(message: Message): string {
  return typeof message.content === 'string'
    ? message.content
    : (message.content ?? []).map((block) => block.text).join('\n')
}

/** Only a tool result or an actual completion message can supply a continuation. */
function substitute(value: unknown, messages: readonly Message[]): unknown {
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
        const [, target, id, selector] = lastMatch(
          /\[job finished\][^\n]*?read: result_read \{ target: "([^"]+)", id: "([^"]+)", selector: (\[[^\]]*\])/u,
          'user',
        )
        return { target, id, selector: JSON.parse(selector) }
      }
      case '$RESULT_TARGET':
      case '$RESULT_ID':
      case '$NEXT_SELECTOR': {
        const [, target, id, selector] = lastMatch(
          /result_read \{ target: "([^"]+)", id: "([^"]+)", selector: (\[[^\]]*\])/u,
        )
        return input === '$RESULT_TARGET'
          ? target
          : input === '$RESULT_ID'
            ? id
            : JSON.parse(selector)
      }
      default:
        return input.includes('$JOB_ID')
          ? input.replaceAll(
              '$JOB_ID',
              lastMatch(
                /(?:started |read with result_read \{ target: "[^"]+", id: ")([\w.:-]+)/u,
              )[1],
            )
          : input
    }
  }
  return resolve(value)
}

let received = 0

/**
 * The deterministic OpenAI-completions stub. Each non-title chat request
 * consumes one step: a `tool` step streams one tool call, a `text` step streams
 * one text answer, and `delay_ms` pauses before answering.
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
  const bodyText = await readBody(req)
  let body: Record<string, unknown>
  try {
    const parsed: unknown = JSON.parse(bodyText)
    if (typeof parsed !== 'object' || parsed === null) throw new Error('not an object')
    body = parsed as Record<string, unknown>
  } catch {
    res.writeHead(400).end()
    return
  }
  const model = typeof body.model === 'string' ? body.model : 'grimoire-smoke'
  const messages = (body.messages ?? []) as Message[]
  const serialized = JSON.stringify(messages)
  const tools = Array.isArray(body.tools) ? body.tools.length : 0
  const isTitle = /Create a concise title/iu.test(serialized) || tools === 0
  const index = received
  received += 1

  if (isTitle) {
    record({ index, runId, kind: 'title', tools })
    sse(res, textChunks(model, 'E2E harness'))
    return
  }

  await waitForGate()
  const child = scenario.child
  const delegated =
    child !== undefined &&
    messages.some((m) => m.role === 'user' && messageText(m).includes(child.task))
  const step = (delegated ? childSteps : steps).shift() ?? {
    text: `SCRIPT_EXHAUSTED after ${index} requests`,
  }
  const observe = process.env.E2E_CALL_SHAPES === '1'
  record({
    index,
    runId,
    kind: step.tool ? 'tool' : 'text',
    delegated,
    ...(observe
      ? {
          priorAssistant: messages.some((m) => m.role === 'assistant'),
          feedbackVisible: bodyText.includes('blame'),
        }
      : { step }),
    tools,
    messageCount: Array.isArray(body.messages) ? body.messages.length : 0,
  })
  if (!observe) fs.writeFileSync(path.join(logDir, `${runId}-request-${index}.json`), bodyText)
  if (step.delay_ms) await sleep(step.delay_ms)

  if (step.tool) {
    const args = substitute(step.args ?? {}, messages)
    const callId = `call_${index}`
    if (observe) {
      const call = {
        request: index,
        callId,
        tool: step.tool,
        ...toolArguments(step.tool, args),
        elapsedMs: performance.now() - started,
      }
      fs.appendFileSync(path.join(logDir, `${runId}-calls.ndjson`), `${JSON.stringify(call)}\n`)
    }
    sse(res, toolCallChunks(model, step.tool, args, callId))
    return
  }
  sse(res, textChunks(model, String(substitute(step.text ?? 'ok', messages))))
})

server.listen(port, '127.0.0.1', () => {
  console.error(`provider listening on ${port} (${scenarioPath})`)
})
