import core from '#wasm'

import type {
  BuiltinFamily,
  CommandEntry,
  CommandRoute,
  CommandView,
  SchemaResolver,
} from '#magehand/types'

export const isUnixAlias = core.is_unix_alias

export class CommandUsageError extends Error {}

export function isSchemaRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export type Destination =
  | { kind: 'alias'; name: string }
  | { kind: 'mcp'; layer: string; server: string; tool: string }
  | { kind: 'lsp'; method: string }
  | { kind: 'reload'; layer: string }
  | { kind: 'entry'; family: BuiltinFamily; verb: string; layer?: string }

type Parsed = {
  help: boolean
  json: boolean
  input: Record<string, unknown>
}

export type Prepared =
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

/** Classify argv through the shared WASM grammar without touching a catalog. */
export function classify(command: string, args: readonly string[]): CommandRoute {
  const line = new core.CommandLine(args as string[])
  try {
    return decode<CommandRoute>(() => line.plan(command))
  } finally {
    line.free()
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
    const plan = decode<CommandRoute>(() => line.plan(program))
    if (plan.kind === 'builtin')
      return { kind: 'output', stdout: core.builtin_help(plan.topic, plan.json) }
    if (plan.kind === 'list') return { kind: 'list', json: plan.json }
    const view = select(plan)
    const { entry, kind, layer, method, aliases } = view
    const raw = resolveSchema ? await resolveSchema(entry) : entry.schema
    if (!isSchemaRecord(raw))
      throw new Error(`schema resolver returned no schema object for '${entry.name}'`)
    const schema = JSON.stringify(raw)
    const mode = kind === 'lsp' ? 1 : kind === 'builtin' ? 2 : 0
    let json = plan.json
    if (!plan.help) {
      const parsed = decode<Parsed>(() => line.parse(plan.offset, mode, schema))
      json ||= parsed.json
      if (!parsed.help) return { kind: 'invoke', entry, input: parsed.input, json }
    }
    const reload = plan.kind === 'reload'
    const name = reload
      ? 'reload'
      : plan.kind === 'alias'
        ? plan.name
        : kind === 'builtin'
          ? `${entry.family ?? plan.kind} ${entry.name}`
          : aliases[0]
    const metadata = JSON.stringify({
      name,
      kind: reload ? 'reload' : kind,
      layer,
      method,
      ...(kind === 'builtin' ? {} : { aliases }),
      target: entry.target,
      server: entry.server,
      tool: entry.name,
      description: entry.description,
      ...(kind === 'builtin' && !reload ? { family: entry.family } : {}),
    })
    return { kind: 'output', stdout: core.command_help(metadata, schema, mode, json) }
  } finally {
    line.free()
  }
}
