// Never retain arbitrary values, nested objects (notably headers/environment),
// or unparsed argument strings.
export function object(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function kind(value: unknown) {
  if (value === null) return 'null'
  return Array.isArray(value) ? 'array' : typeof value
}

export interface Shape {
  state: 'missing' | 'invalid' | 'empty' | 'populated'
  type: string
  fields: Record<string, string>
}

export function shape(value: unknown): Shape {
  const names = object(value) ? Object.keys(value) : []
  const fields = object(value)
    ? Object.fromEntries(names.map((name) => [name, kind(value[name])]))
    : {}
  const state =
    value === undefined
      ? 'missing'
      : !object(value)
        ? 'invalid'
        : names.length
          ? 'populated'
          : 'empty'
  return { state, type: kind(value), fields }
}

export function toolArguments(tool: string, value: unknown) {
  return {
    input: shape(value),
    arguments: tool === 'mcp_tool_call' && object(value) ? shape(value.arguments) : null,
  }
}

export interface ProviderCall {
  callId: string
  tool: string
  request: number
  input: Shape
  arguments: Shape | null
  elapsedMs: number
  delegated?: boolean
  phase?: string
}
