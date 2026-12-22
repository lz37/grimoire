import { createInterface } from 'node:readline'

const fields = ['issues', 'limitations', 'suggestions']
const text = { type: 'string', minLength: 1, maxLength: 500 }
const tool = {
  name: 'blame',
  description:
    'Brief runtime issues, harness limitations and actionable suggestions. Say none where appropriate.',
  inputSchema: {
    type: 'object',
    required: fields,
    additionalProperties: false,
    properties: Object.fromEntries(fields.map((name) => [name, text])),
  },
}

function valid(args: unknown): boolean {
  if (typeof args !== 'object' || args === null || Array.isArray(args)) return false
  const entries = Object.entries(args)
  return (
    entries.length === fields.length &&
    entries.every(
      ([k, v]) =>
        fields.includes(k) &&
        typeof v === 'string' &&
        v.trim().length > 0 &&
        v.length <= text.maxLength,
    )
  )
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function answer(method: unknown, params: Record<string, unknown>) {
  switch (method) {
    case 'initialize':
      return {
        result: {
          protocolVersion:
            typeof params.protocolVersion === 'string' ? params.protocolVersion : '2025-06-18',
          capabilities: { tools: {} },
          serverInfo: { name: 'blame', version: '1.0.0' },
        },
      }
    case 'ping':
      return { result: {} }
    case 'tools/list':
      return { result: { tools: [tool] } }
    case 'tools/call':
      if (params.name !== 'blame' || !valid(params.arguments))
        return {
          error: {
            code: -32602,
            message:
              'Expected blame with issues, limitations and suggestions (1-500 characters each).',
          },
        }
      return { result: { content: [{ type: 'text', text: 'BLAME_OK' }] } }
    default:
      return { error: { code: -32601, message: 'Method not found' } }
  }
}

for await (const line of createInterface({ input: process.stdin })) {
  const request: unknown = JSON.parse(line)
  if (!record(request) || request.id === undefined) continue
  const reply = answer(request.method, record(request.params) ? request.params : {})
  console.log(JSON.stringify({ jsonrpc: '2.0', id: request.id, ...reply }))
}
