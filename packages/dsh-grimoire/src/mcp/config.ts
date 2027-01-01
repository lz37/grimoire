import { isIPv4 } from 'node:net'

import { CoreError } from 'arcanist'
import { isNodeName } from 'sigil'

/** Only trusted plugin configuration can select a global endpoint. */
export interface McpServerConfigEntry {
  readonly type: 'http' | 'sse'
  readonly url: string
  readonly headers?: Readonly<Record<string, string>>
  readonly allowInsecureHttp?: boolean
}

export type McpServerConfig = Readonly<Record<string, McpServerConfigEntry>>

/** Normalized, unexpanded configuration. No resolved secrets enter the change ledger. */
export interface McpServerDefinition extends Required<McpServerConfigEntry> {
  readonly name: string
}

/** Headers are resolved afresh for this connection only. */
export type McpLaunch = Omit<McpServerDefinition, 'allowInsecureHttp'>

export const REASON_MCP_INVALID_CONFIG = 'invalid_config'
export const REASON_MCP_ENV_MISSING = 'mcp_env_missing'

const RESERVED: Record<string, true> = {
  accept: true,
  'content-type': true,
  'content-length': true,
  'transfer-encoding': true,
  connection: true,
  host: true,
  'keep-alive': true,
  'proxy-connection': true,
  te: true,
  trailer: true,
  upgrade: true,
  'last-event-id': true,
  expect: true,
}
const CREDENTIAL =
  /(?:^|[-_])(?:auth|authorization|api[-_]?key|token|cookie|secret|password)(?:[-_]|$)/i
const VARIABLE = /\$\{[A-Za-z_][A-Za-z0-9_]*\}/
const HEADER_VALUE = /^[\t -~]*$/

function invalid(server: string | undefined, field: string, detail: string): never {
  const label = server === undefined ? 'MCP configuration' : `MCP server ${server}`
  throw new CoreError('bad_frame', `${label}: ${field} ${detail}`, {
    reason: REASON_MCP_INVALID_CONFIG,
    field,
    ...(server === undefined ? {} : { server }),
  })
}

function record(value: unknown): value is Record<string, unknown> {
  return (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)
  )
}

/** URL has already canonicalized numeric IPv4 and compressed IPv6 spellings. */
function addressScope(host: string): 'loopback' | 'private' | 'public' {
  if (
    host === 'localhost' ||
    host === '[::1]' ||
    /^\[::ffff:7f[\da-f]{2}:[\da-f]{1,4}\]$/.test(host)
  )
    return 'loopback'
  if (isIPv4(host)) {
    const [first, second] = host.split('.').map(Number)
    if (first === 127) return 'loopback'
    if (
      first === 10 ||
      (first === 172 && second >= 16 && second <= 31) ||
      (first === 192 && second === 168) ||
      (first === 169 && second === 254)
    )
      return 'private'
  }
  if (/^\[(?:f[cd][\da-f]{2}|fe[89ab][\da-f]):/.test(host)) return 'private'
  return 'public'
}

function definitionOf(name: string, body: unknown): McpServerDefinition {
  if (!record(body)) invalid(name, 'entry', 'must be an object')
  const { type, url, headers = {}, allowInsecureHttp = false } = body
  const migration =
    'is not valid for global MCP; use an http or sse endpoint, or configure stdio under node: or ws:'
  if (type !== 'http' && type !== 'sse') invalid(name, 'type', migration)
  for (const key of ['command', 'args', 'env', 'cwd']) {
    if (key in body) invalid(name, key, migration)
  }
  if (typeof allowInsecureHttp !== 'boolean') invalid(name, 'allowInsecureHttp', 'must be boolean')
  if (
    typeof url !== 'string' ||
    !/^https?:\/\/[^/?#\\\s]+/i.test(url) ||
    /[\\\s]/.test(url) ||
    /^https?:\/\/[^/?#]*@/i.test(url) ||
    !URL.canParse(url)
  ) {
    invalid(name, 'url', 'must be absolute HTTP(S) without embedded credentials')
  }
  const endpoint = new URL(url)
  const scope = endpoint.protocol === 'http:' ? addressScope(endpoint.hostname) : undefined
  const plaintext = scope !== undefined && scope !== 'loopback'
  if (plaintext && (!allowInsecureHttp || scope !== 'private')) {
    invalid(
      name,
      'url',
      'requires TLS except on loopback or a private IP with allowInsecureHttp enabled',
    )
  }
  if (!record(headers)) invalid(name, 'headers', 'must be a string mapping')
  const normalized: Record<string, string> = {}
  Object.setPrototypeOf(normalized, null)
  for (const [key, value] of Object.entries(headers)) {
    const lower = key.toLowerCase()
    if (
      !/^[!#$%&'*+.^_`|~\w-]+$/.test(key) ||
      Object.hasOwn(RESERVED, lower) ||
      lower.startsWith('mcp-') ||
      Object.hasOwn(normalized, lower) ||
      typeof value !== 'string' ||
      !HEADER_VALUE.test(value)
    ) {
      invalid(name, 'headers', 'contains an invalid, duplicate or reserved header')
    }
    const reference = VARIABLE.test(value)
    if (CREDENTIAL.test(lower) && !reference)
      invalid(name, 'headers', 'must use environment references for credentials')
    if (plaintext && reference)
      invalid(name, 'headers', 'cannot send credentials over non-loopback HTTP')
    normalized[lower] = value
  }
  return { name, type, url: endpoint.href, headers: normalized, allowInsecureHttp }
}

export function normalizeMcpConfig(config: unknown): readonly McpServerDefinition[] {
  if (config === undefined || config === null) return []
  if (!record(config)) invalid(undefined, 'mcp', 'must be a mapping')
  const names = Object.keys(config)
  names.sort()
  return names.map((name) => {
    if (!isNodeName(name) || name === '.' || name === '..')
      invalid(undefined, 'name', 'is not a valid server name')
    return definitionOf(name, config[name])
  })
}

export function resolveMcpLaunch(
  definition: McpServerDefinition,
  environment: Readonly<Record<string, string | undefined>>,
): McpLaunch {
  const { name, type, url } = definition
  const headers: Record<string, string> = {}
  Object.setPrototypeOf(headers, null)
  for (const [key, template] of Object.entries(definition.headers)) {
    const value = template.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, variable: string) => {
      const resolved = Object.hasOwn(environment, variable) ? environment[variable] : undefined
      if (!resolved) {
        throw new CoreError(
          'upstream_error',
          `MCP server ${name}: required header variable is missing`,
          {
            reason: REASON_MCP_ENV_MISSING,
            server: name,
            field: 'headers',
          },
        )
      }
      return resolved
    })
    if (!HEADER_VALUE.test(value)) invalid(name, 'headers', 'resolved to an invalid header value')
    headers[key] = value
  }
  return { name, type, url, headers }
}
