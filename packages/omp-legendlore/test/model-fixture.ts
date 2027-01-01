import { createServer } from 'node:http'

import type { ServerResponse } from 'node:http'

export interface ModelRequest {
  readonly index: number
  readonly method: string
  readonly pathname: string
  readonly body: unknown
  readonly messages: unknown[]
  readonly tools: unknown[]
  readonly authorization: string | undefined
}

export interface ModelToolCall {
  readonly id?: string
  readonly name: string
  readonly arguments: Record<string, unknown> | string
}

export type ModelTurn =
  | { readonly text?: string; readonly finishReason?: string }
  | {
      readonly text?: string
      readonly toolCalls: readonly ModelToolCall[]
      readonly finishReason?: string
    }

export type ModelScript = (
  request: ModelRequest,
) => ModelTurn | undefined | Promise<ModelTurn | undefined>

export interface ModelFixture {
  readonly url: string
  readonly requests: ModelRequest[]
  close(): Promise<void>
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function writeJson(response: ServerResponse, body: unknown, status = 200): void {
  const payload = JSON.stringify(body)
  response.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(payload),
  })
  response.end(payload)
}

function turnOf(turn: ModelTurn): {
  text?: string
  toolCalls: readonly ModelToolCall[]
  finishReason: string
} {
  const toolCalls = 'toolCalls' in turn ? turn.toolCalls : []
  return {
    ...(turn.text === undefined ? {} : { text: turn.text }),
    toolCalls,
    finishReason: turn.finishReason ?? (toolCalls.length > 0 ? 'tool_calls' : 'stop'),
  }
}

function writeCompletion(
  response: ServerResponse,
  request: ModelRequest,
  turn: ModelTurn,
  model: string,
): void {
  const { text, toolCalls, finishReason } = turnOf(turn)
  if (isRecord(request.body) && request.body.stream === true) {
    response.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
    })
    const id = `chatcmpl-synthetic-${request.index}`
    const created = 1_800_000_000 + request.index
    const chunk = (delta: Record<string, unknown>, finish: string | null, extra?: object): void => {
      response.write(
        `data: ${JSON.stringify({
          id,
          object: 'chat.completion.chunk',
          created,
          model,
          choices: [{ index: 0, delta, finish_reason: finish }],
          ...extra,
        })}\n\n`,
      )
    }
    chunk({ role: 'assistant' }, null)
    if (text !== undefined && text !== '') chunk({ content: text }, null)
    for (const [index, call] of toolCalls.entries()) {
      const args =
        typeof call.arguments === 'string' ? call.arguments : JSON.stringify(call.arguments)
      chunk(
        {
          tool_calls: [
            {
              index,
              id: call.id ?? `call_${request.index}_${index}`,
              type: 'function',
              function: { name: call.name, arguments: args },
            },
          ],
        },
        null,
      )
    }
    chunk({}, finishReason, {
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    })
    response.end('data: [DONE]\n\n')
    return
  }
  writeJson(response, {
    id: `chatcmpl-synthetic-${request.index}`,
    object: 'chat.completion',
    created: 1_800_000_000 + request.index,
    model,
    choices: [
      {
        index: 0,
        message: {
          role: 'assistant',
          ...(text === undefined ? {} : { content: text }),
          ...(toolCalls.length === 0
            ? {}
            : {
                tool_calls: toolCalls.map((call, index) => ({
                  id: call.id ?? `call_${request.index}_${index}`,
                  type: 'function',
                  function: {
                    name: call.name,
                    arguments:
                      typeof call.arguments === 'string'
                        ? call.arguments
                        : JSON.stringify(call.arguments),
                  },
                })),
              }),
        },
        finish_reason: finishReason,
      },
    ],
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
  })
}

export async function modelFixture(script: ModelScript): Promise<ModelFixture> {
  const requests: ModelRequest[] = []
  const server = createServer((req, res) => {
    req.setEncoding('utf8')
    let raw = ''
    req.on('data', (chunk: string) => {
      raw += chunk
    })
    req.on('end', () => {
      if (req.url === undefined || req.method === undefined) {
        res.writeHead(400).end()
        return
      }
      const url = new URL(req.url, 'http://127.0.0.1')
      if (req.method === 'GET' && url.pathname.endsWith('/models')) {
        writeJson(res, {
          object: 'list',
          data: [{ id: 'synthetic-model', object: 'model', owned_by: 'synthetic' }],
        })
        return
      }
      if (req.method !== 'POST' || !url.pathname.endsWith('/chat/completions')) {
        writeJson(res, { error: { message: 'not found' } }, 404)
        return
      }
      let body: unknown
      try {
        body = raw === '' ? undefined : JSON.parse(raw)
      } catch {
        writeJson(res, { error: { message: 'invalid json' } }, 400)
        return
      }
      const record: ModelRequest = {
        index: requests.length,
        method: req.method,
        pathname: url.pathname,
        body,
        messages: isRecord(body) && Array.isArray(body.messages) ? body.messages : [],
        tools: isRecord(body) && Array.isArray(body.tools) ? body.tools : [],
        authorization: req.headers.authorization,
      }
      requests.push(record)
      const model =
        isRecord(body) && typeof body.model === 'string' ? body.model : 'synthetic-model'
      void Promise.resolve(script(record))
        .then((turn) => {
          writeCompletion(res, record, turn ?? { text: 'Synthetic model done.' }, model)
        })
        .catch((error: unknown) => {
          writeJson(res, { error: { message: String(error) } }, 500)
        })
    })
  })
  const ready = Promise.withResolvers<void>()
  server.once('error', ready.reject)
  server.listen(0, '127.0.0.1', ready.resolve)
  await ready.promise
  const address = server.address()
  if (address === null || typeof address === 'string') {
    throw new Error('model fixture listener is unavailable')
  }
  return {
    url: `http://127.0.0.1:${address.port}`,
    requests,
    close: async () => {
      await new Promise<void>((resolve) => {
        server.close(() => resolve())
        server.closeAllConnections()
      })
    },
  }
}

export function toolResultMessages(request: ModelRequest): unknown[] {
  return request.messages.filter((message) => isRecord(message) && message.role === 'tool')
}

export function assistantToolCalls(message: unknown): Array<{ name: string; arguments: string }> {
  if (!isRecord(message) || !Array.isArray(message.tool_calls)) return []
  const calls: Array<{ name: string; arguments: string }> = []
  for (const call of message.tool_calls) {
    if (!isRecord(call) || !isRecord(call.function)) continue
    const name = call.function.name
    const args = call.function.arguments
    if (typeof name === 'string' && typeof args === 'string') calls.push({ name, arguments: args })
  }
  return calls
}

export function isToolMessage(message: unknown): message is Record<string, unknown> {
  return isRecord(message) && message.role === 'tool'
}
