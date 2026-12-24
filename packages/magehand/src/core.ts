import core from 'magehand-core-wasm'

import type { CommandEntry, CommandView, SchemaResolver } from '#magehand/types'

export const isUnixAlias = core.is_unix_alias

export class CommandUsageError extends Error {}

export function isSchemaRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

type Destination =
  | { kind: 'alias'; name: string }
  | { kind: 'mcp'; layer: string; server: string; tool: string }
  | { kind: 'lsp'; method: string }

type Plan = { json: boolean; help: boolean; offset: number } & (
  | Destination
  | { kind: 'builtin'; topic: string }
  | { kind: 'list' }
)

interface Parsed {
  help: boolean
  json: boolean
  input: Record<string, unknown>
}

type Prepared =
  | { kind: 'list'; json: boolean }
  | { kind: 'output'; stdout: string }
  | { kind: 'invoke'; entry: CommandEntry; input: Record<string, unknown>; json: boolean }

// Only the parser's Err(String) denotes usage. Schema lookup and tool errors
// come from the host and must retain their runtime exit code.
function decode<T>(call: () => string): T {
  try {
    return JSON.parse(call()) as T
  } catch (error) {
    if (typeof error === 'string') throw new CommandUsageError(error)
    throw error
  }
}

export async function prepare(
  program: string,
  args: readonly string[],
  select: (destination: Destination) => CommandView,
  resolveSchema?: SchemaResolver,
): Promise<Prepared> {
  // wasm-bindgen copies the array into Vec<String>; it never mutates argv.
  const line = new core.CommandLine(args as string[])
  try {
    const plan = decode<Plan>(() => line.plan(program))
    if (plan.kind === 'builtin')
      return { kind: 'output', stdout: core.builtin_help(plan.topic, plan.json) }
    if (plan.kind === 'list') return plan
    const view = select(plan)
    const { entry, kind, layer, method, aliases } = view
    const raw = resolveSchema ? await resolveSchema(entry) : entry.schema
    if (!isSchemaRecord(raw))
      throw new Error(`schema resolver returned no schema object for '${entry.name}'`)
    const schema = JSON.stringify(raw)
    const lsp = kind === 'lsp'
    let json = plan.json
    if (!plan.help) {
      const parsed = decode<Parsed>(() => line.parse(plan.offset, lsp, schema))
      json ||= parsed.json
      if (!parsed.help) return { kind: 'invoke', entry, input: parsed.input, json }
    }
    const metadata = JSON.stringify({
      name: plan.kind === 'alias' ? plan.name : aliases[0],
      kind,
      layer,
      method,
      aliases,
      target: entry.target,
      server: entry.server,
      tool: entry.name,
      description: entry.description,
    })
    return { kind: 'output', stdout: core.command_help(metadata, schema, lsp, json) }
  } finally {
    line.free()
  }
}
