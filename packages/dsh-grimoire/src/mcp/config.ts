import { CoreError } from 'arcanist'
import { NODE_NAME_REGEX } from 'sigil'

/**
 * The plugin's MCP configuration: stdio servers and nothing else.
 *
 * The dsh-grimoire plugin owns this configuration; it is read from the plugin
 * row, never from a file a model could write. One entry is a program and its
 * argument vector — never a shell line — plus environment additions that may
 * carry `${NAME}` placeholders.
 *
 * A remote transport is not part of this shape. An entry that names a `url` is
 * refused rather than interpreted, so a configuration copied from an editor's
 * MCP file cannot silently become an HTTP client.
 */

/** One configured server, exactly as the plugin configuration spells it. */
export interface McpServerConfigEntry {
  /** Program to run; never a shell line. */
  readonly command: string
  /** Arguments passed as one vector. */
  readonly args?: readonly string[]
  /** Environment additions; values may carry `${NAME}` placeholders. */
  readonly env?: Readonly<Record<string, string>>
  /** Working directory for the child process. */
  readonly cwd?: string
}

/** Every configured server, keyed by its address. */
export type McpServerConfig = Readonly<Record<string, McpServerConfigEntry>>

/**
 * One validated server whose `env` placeholders are still unexpanded.
 *
 * Expansion happens when the server starts, not when the plugin loads: a
 * variable that appears later still works, and a missing one fails exactly that
 * server instead of the whole runtime.
 */
export interface McpServerDefinition {
  /** Configured name, the selector `mcp_ls` and `mcp_tool_call` use. */
  readonly name: string
  /** Program to run. */
  readonly command: string
  /** Argument vector, never expanded. */
  readonly args: readonly string[]
  /** Environment additions with `${NAME}` still in place. */
  readonly env: Readonly<Record<string, string>>
  /** Working directory, when the configuration names one. */
  readonly cwd?: string
}

/** One server whose placeholders have been resolved; what a transport spawns. */
export interface McpLaunch {
  /** Configured name. */
  readonly name: string
  /** Program to run. */
  readonly command: string
  /** Argument vector, never expanded. */
  readonly args: readonly string[]
  /** Environment additions with every `${NAME}` resolved. */
  readonly env: Readonly<Record<string, string>>
  /** Working directory, when the configuration names one. */
  readonly cwd?: string
}

/** `data.reason` for a configuration this runtime cannot accept. */
export const REASON_MCP_INVALID_CONFIG = 'invalid_config'

/** `data.reason` for an `env` value naming a variable this host does not have. */
export const REASON_MCP_ENV_MISSING = 'mcp_env_missing'

/** The one name grammar every MCP server address follows. */
const SERVER_NAME = new RegExp(NODE_NAME_REGEX)

/**
 * One configuration defect, coded like the failures this surface already uses.
 *
 * @param message - model-facing detail naming the entry and the field.
 * @param data - structured fields; `server` is present whenever one entry is at
 * fault rather than the whole record.
 * @returns never; the failure is thrown.
 */
function invalid(message: string, data: Record<string, string>): never {
  throw new CoreError('bad_frame', message, { reason: REASON_MCP_INVALID_CONFIG, ...data })
}

/** The one record field, or `undefined` when the value is not one. */
function recordOf(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

/**
 * Validate one configured entry into its normalized definition.
 *
 * Unknown fields are ignored, matching the node's own `.mcp.json` reader: a
 * configuration that carries an editor-specific annotation is still usable.
 * `url` is the exception — it asks for a transport this runtime does not have,
 * so accepting the entry would run the wrong thing.
 *
 * @param name - configured server name, already grammatical.
 * @param entry - the raw configuration value.
 * @returns the normalized definition.
 */
function definitionOf(name: string, entry: unknown): McpServerDefinition {
  const body = recordOf(entry)
  if (body === undefined) {
    invalid(`MCP server \`${name}\` must be an object`, { server: name })
  }
  if ('url' in body) {
    throw new CoreError(
      'mcp_unsupported',
      `MCP server \`${name}\` configures a remote url; this runtime starts stdio servers only`,
      { reason: 'mcp_unsupported', server: name, field: 'url' },
    )
  }
  const command = body.command
  if (typeof command !== 'string' || command.trim().length === 0) {
    invalid(`MCP server \`${name}\` must declare a non-empty command`, {
      server: name,
      field: 'command',
    })
  }
  const declaredArgs = body.args
  if (declaredArgs !== undefined && !Array.isArray(declaredArgs)) {
    invalid(`MCP server \`${name}\` has args that are not an array`, {
      server: name,
      field: 'args',
    })
  }
  const args: string[] = []
  for (const argument of declaredArgs ?? []) {
    if (typeof argument !== 'string') {
      invalid(`MCP server \`${name}\` has a non-string argument`, {
        server: name,
        field: 'args',
      })
    }
    args.push(argument)
  }
  const declaredEnv = body.env
  if (declaredEnv !== undefined) {
    const envRecord = recordOf(declaredEnv)
    if (envRecord === undefined) {
      invalid(`MCP server \`${name}\` has env that is not an object`, {
        server: name,
        field: 'env',
      })
    }
  }
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(recordOf(declaredEnv) ?? {})) {
    if (typeof value !== 'string') {
      invalid(`MCP server \`${name}\` has a non-string env value for ${key}`, {
        server: name,
        field: 'env',
      })
    }
    env[key] = value
  }
  const cwd = body.cwd
  if (cwd !== undefined && (typeof cwd !== 'string' || cwd.length === 0)) {
    invalid(`MCP server \`${name}\` has cwd that is not a non-empty string`, {
      server: name,
      field: 'cwd',
    })
  }
  return {
    name,
    command,
    args,
    env,
    ...(cwd === undefined ? {} : { cwd }),
  }
}

/**
 * Validate the plugin's MCP configuration into definitions ordered by name.
 *
 * An absent configuration is an empty runtime rather than an error; anything
 * else that cannot describe a stdio server is refused with the entry named, so
 * a typo cannot look like a deployment that simply has no MCP servers.
 *
 * @param config - the plugin's MCP configuration value.
 * @returns every configured server, ordered by name.
 */
export function normalizeMcpConfig(config: unknown): readonly McpServerDefinition[] {
  if (config === undefined || config === null) return []
  const servers = recordOf(config)
  if (servers === undefined) {
    invalid('MCP configuration must be a record of server names to entries', {})
  }
  const definitions: McpServerDefinition[] = []
  for (const [name, entry] of Object.entries(servers)) {
    if (!SERVER_NAME.test(name) || name === '.' || name === '..') {
      invalid(
        `MCP server name ${JSON.stringify(name)} must match ${NODE_NAME_REGEX} and must not be a dot path segment`,
        { server: name, field: 'name' },
      )
    }
    definitions.push(definitionOf(name, entry))
  }
  return definitions.toSorted((left, right) =>
    left.name < right.name ? -1 : left.name > right.name ? 1 : 0,
  )
}

/**
 * Replace every `${NAME}` in `value` from `lookup`.
 *
 * The node's expansion semantics, spelled the same way: only an identifier is a
 * variable, `command`, `args` and `cwd` are never touched, and a variable the
 * host does not have is an error naming the server and the variable rather than
 * an empty string that could look like a working configuration.
 *
 * @param value - one `env` value, placeholders unexpanded.
 * @param server - the server the value belongs to, for the failure.
 * @param lookup - resolves one variable name, or `undefined` when it is unset.
 * @returns the value with every recognized placeholder resolved.
 */
export function expandEnvValue(
  value: string,
  server: string,
  lookup: (name: string) => string | undefined,
): string {
  let out = ''
  let rest = value
  for (;;) {
    const start = rest.indexOf('${')
    if (start < 0) break
    out += rest.slice(0, start)
    const after = rest.slice(start + 2)
    const end = after.indexOf('}')
    if (end < 0) {
      out += rest.slice(start)
      return out
    }
    const name = after.slice(0, end)
    const stop = start + 2 + end + 1
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
      out += rest.slice(start, stop)
      rest = rest.slice(stop)
      continue
    }
    const resolved = lookup(name)
    if (resolved === undefined) {
      throw new CoreError(
        'upstream_error',
        `MCP server ${server} needs environment variable ${name}, which this host does not have`,
        { reason: REASON_MCP_ENV_MISSING, server, variable: name },
      )
    }
    out += resolved
    rest = rest.slice(stop)
  }
  return out + rest
}

/**
 * Resolve one definition into the launch a transport spawns.
 *
 * Only `env` is expanded; a `${...}` in a command or an argument is a literal
 * string because expanding it would let a shell-looking placeholder change what
 * runs.
 *
 * @param definition - one configured server.
 * @param environment - the host environment placeholders resolve against.
 * @returns the launch with every `env` placeholder resolved.
 */
export function resolveMcpLaunch(
  definition: McpServerDefinition,
  environment: Readonly<Record<string, string | undefined>>,
): McpLaunch {
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(definition.env)) {
    env[key] = expandEnvValue(value, definition.name, (name) => environment[name])
  }
  return {
    name: definition.name,
    command: definition.command,
    args: definition.args,
    env,
    ...(definition.cwd === undefined ? {} : { cwd: definition.cwd }),
  }
}
