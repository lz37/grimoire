// Deterministic OpenAI-completions stub for the field-tool E2E harness.
//
// Usage: node ../src/servers/provider.ts <scenario.json> <log-dir> <run-id> <port>
//
// Each non-title chat request consumes one step:
//   { "tool": "<tool name>", "args": { ... } }  -> one streamed tool call
//   { "text": "..." }                            -> one streamed text answer
//   { "delay_ms": 0 }                            -> optional pause before answering
//
// `$JOB_ID` in any argument string is replaced with the job id the harness
// scenario last saw, which is read back out of the conversation: the model has
// no memory between steps here, so this is the only way a scripted turn can
// continue a background job it just started.
//
// Before the first non-title request it waits for the gate file (`E2E_GATE`),
// which the harness creates once every node reports `authenticated`; that is
// what makes the first tool call land on a live link instead of a sleep.
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'

import type { Step } from '../mode/scenario.ts'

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
const scenario = JSON.parse(fs.readFileSync(scenarioPath, 'utf8')) as { steps: Step[] }
const steps = [...scenario.steps]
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

/** The most recent result id the conversation has seen. */
function lastJobId(serialized: string): string | undefined {
  // A background start says `started <id>`; a foreground result that crossed the
  // inline budget carries a read hint. The hint may arrive JSON-escaped, so the
  // quotes around the id are optional in the pattern.
  const hintAt = serialized.lastIndexOf('read with result')
  if (hintAt >= 0) {
    const tail = serialized.slice(hintAt, hintAt + 240)
    const match = /id: \\?"([A-Za-z0-9._:-]+)/u.exec(tail)
    if (match !== null) return match[1]
  }
  const matches = [...serialized.matchAll(/started ([A-Za-z0-9._:-]+)/gu)]
  return matches.length === 0 ? undefined : matches[matches.length - 1][1]
}

function substitute(value: unknown, jobId: string | undefined): unknown {
  if (typeof value === 'string') {
    return jobId === undefined ? value : value.replaceAll('$JOB_ID', jobId)
  }
  if (Array.isArray(value)) return value.map((item) => substitute(item, jobId))
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, substitute(item, jobId)]),
    )
  }
  return value
}

let received = 0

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
  const serialized = JSON.stringify(body.messages ?? [])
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
  const step = steps.shift() ?? { text: `SCRIPT_EXHAUSTED after ${index} requests` }
  record({
    index,
    runId,
    kind: step.tool ? 'tool' : 'text',
    step,
    tools,
    messageCount: Array.isArray(body.messages) ? body.messages.length : 0,
  })
  fs.writeFileSync(path.join(logDir, `${runId}-request-${index}.json`), bodyText)
  if (step.delay_ms) await sleep(step.delay_ms)

  if (step.tool) {
    const args = substitute(step.args ?? {}, lastJobId(serialized))
    sse(res, toolCallChunks(model, step.tool, args, `call_${index}`))
    return
  }
  sse(res, textChunks(model, String(substitute(step.text ?? 'ok', lastJobId(serialized)))))
})

server.listen(port, '127.0.0.1', () => {
  console.error(`provider listening on ${port} (${scenarioPath})`)
})
