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
function decode(call: () => string): unknown {
  try {
    return JSON.parse(call())
  } catch (error) {
    if (typeof error === 'string') throw new CommandUsageError(error)
    throw error
  }
}

function commandLine(args: readonly string[]): InstanceType<typeof core.CommandLine> {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The generated binding copies argv into Rust's Vec<String>; it does not mutate the JS array.
  return new core.CommandLine(args as string[])
}

function planRoute(line: InstanceType<typeof core.CommandLine>, command: string): CommandRoute {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- CommandLine.plan serializes the shared Rust route plan as JSON.
  return decode(() => line.plan(command)) as CommandRoute
}

/** Classify argv through the shared WASM grammar without touching a catalog. */
export function classify(command: string, args: readonly string[]): CommandRoute {
  const line = commandLine(args)
  try {
    return planRoute(line, command)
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
  const line = commandLine(args)
  try {
    const plan = planRoute(line, program)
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
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- CommandLine.parse serializes the shared Rust parser's Parsed result as JSON.
      const parsed = decode(() => line.parse(plan.offset, mode, schema)) as Parsed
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
