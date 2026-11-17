import { Client, ProtocolError, SdkError, SdkErrorCode } from '@modelcontextprotocol/client'
import { CoreError } from 'arcanist'

import { normalizeMcpConfig, resolveMcpLaunch } from '#dsh-grimoire/mcp/config'
import { stdioTransportFactory } from '#dsh-grimoire/mcp/transport'

import type { FailureCode, Json } from 'arcanist'

import type { McpLaunch, McpServerDefinition } from '#dsh-grimoire/mcp/config'
import type { McpTransportFactory } from '#dsh-grimoire/mcp/transport'

/**
 * The host plane's MCP stdio runtime.
 *
 * One runtime owns every MCP server the plugin configures. Configuration is
 * trusted plugin configuration, not a model-writable file: the plugin hands one
 * record to {@link createHostMcpRuntime}, every entry is validated once, and the
 * servers start eagerly. A server that cannot start does not take the runtime
 * down; its failure is retained and every later operation on that server answers
 * it instead of pretending the server is absent or starting it again.
 *
 * The surface is deliberately plain data. A later host `McpSource` consumes it
 * without importing the MCP SDK, so the SDK stays in this package and never
 * leaks into arcanist's port or source shapes.
 */

/** Client identity this runtime introduces itself with. */
export const MCP_CLIENT_INFO = { name: 'dsh-grimoire', version: '0.0.0' } as const

/** `data.reason` for a server whose process or handshake did not come up. */
export const REASON_MCP_START_FAILED = 'mcp_start_failed'

/** `data.reason` for an operation naming a server that is not running. */
export const REASON_MCP_STOPPED = 'mcp_stopped'

/** `data.reason` for a `tools/list` that failed. */
export const REASON_MCP_LIST_FAILED = 'mcp_list_failed'

/** `data.reason` for a `tools/call` that failed. */
export const REASON_MCP_CALL_FAILED = 'mcp_call_failed'

/** `data.reason` for a close that did not confirm for every server. */
export const REASON_MCP_CLOSE_FAILED = 'mcp_close_failed'

/**
 * The largest delay `setTimeout` accepts.
 *
 * A larger millisecond budget would overflow into an immediate timer, so it is
 * refused rather than silently firing at once. This is the JavaScript timer's
 * own bound, not a policy limit on MCP calls.
 */
const MAX_TIMER_MILLISECONDS = 2_147_483_647

/** One failure a caller can act on, with the code the adapter routes on. */
export interface McpFailure {
  /** Stable failure name, in the core's vocabulary. */
  readonly code: FailureCode
  /** Model-facing detail; never parsed. */
  readonly message: string
  /** Structured fields the failure carries, when it has any. */
  readonly data?: Json
}

/** One configured server's current lifecycle. */
export type McpServerStatus =
  | { readonly name: string; readonly status: 'running' }
  | { readonly name: string; readonly status: 'failed'; readonly error: McpFailure }
  | { readonly name: string; readonly status: 'closed' }

/** One tool as the upstream spelled it, JSON-normalized for the host plane. */
export type McpTool = Json

/** How one `mcp_tool_call` is bounded. */
export interface McpCallOptions {
  /** Caller cancellation; aborts the upstream request, never only the wait. */
  readonly signal?: AbortSignal
  /** Required cancellation budget in milliseconds, at least 1. */
  readonly timeout: number
}

/** The runtime a later host `McpSource` drives. */
export interface HostMcpRuntime {
  /** Every configured server, ordered by name, with its retained state. */
  listServers(): readonly McpServerStatus[]
  /** Enumerate one running server's tools; never a cached catalog. */
  listTools(server: string): Promise<readonly McpTool[]>
  /**
   * Run one tool.
   *
   * The upstream's own answer is returned untouched — a tool-level `isError`
   * result is a successful call, exactly as the node reports it. Caller
   * cancellation and the required timeout are this layer's failures, both of
   * which cancel the upstream request rather than abandoning it.
   */
  callTool(
    server: string,
    tool: string,
    args: Readonly<Record<string, unknown>>,
    options: McpCallOptions,
  ): Promise<Json>
  /** Close every server; resolves only when all of them confirmed. */
  close(): Promise<void>
}

/** Host-side options for one runtime. */
export interface HostMcpOptions {
  /** Environment `${NAME}` resolves against at start time; defaults to the host's. */
  readonly environment?: Readonly<Record<string, string | undefined>>
  /** How one server becomes a transport; defaults to the official stdio one. */
  readonly transport?: McpTransportFactory
}

/** One runtime slot; every configured server always has one. */
type Slot =
  | { readonly kind: 'running'; readonly client: Client }
  | { readonly kind: 'failed'; readonly error: McpFailure }
  | { readonly kind: 'closed' }

/** A thrown value's detail, without assuming the thrower is an `Error`. */
function detailOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Whether the caller already cancelled.
 *
 * Read through a call rather than inline property access: TypeScript narrows a
 * `readonly` `aborted` to `false` after the first check, and an `await` cannot
 * make it reconsider. The signal itself is the authority at every check.
 *
 * @param signal - the caller's signal, when it supplied one.
 * @returns whether cancellation has already been requested.
 */
function cancelledBy(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true
}

/** One value as lossless JSON, the shape every host-plane answer uses. */
function jsonValue(value: unknown): Json {
  return JSON.parse(JSON.stringify(value)) as Json
}

/**
 * One core failure for an operation the upstream rejected or could not serve.
 *
 * The code follows the node's own mapping: a transport that is already gone is
 * `mcp_unavailable`, an upstream JSON-RPC error is `upstream_error`, and anything
 * else is `upstream_error` with its detail kept. `reason` distinguishes the verb
 * that failed; a caller can therefore tell a catalog walk from a tool call.
 *
 * @param reason - `data.reason` for the failed verb.
 * @param server - the addressed server.
 * @param error - whatever the SDK threw.
 * @returns the coded failure to throw.
 */
function serviceFailure(reason: string, server: string, error: unknown): CoreError {
  if (error instanceof ProtocolError) {
    return new CoreError(
      'upstream_error',
      `MCP server ${server} answered with an error: ${error.message}`,
      {
        reason,
        server,
        upstream: {
          code: String(error.code),
          message: error.message,
          ...(error.data === undefined ? {} : { data: jsonValue(error.data) }),
        },
      },
    )
  }
  if (
    error instanceof SdkError &&
    (error.code === SdkErrorCode.NotConnected ||
      error.code === SdkErrorCode.ConnectionClosed ||
      error.code === SdkErrorCode.SendFailed)
  ) {
    return new CoreError('mcp_unavailable', `MCP server ${server} is no longer connected`, {
      reason,
      server,
      upstream: { code: error.code, message: error.message },
    })
  }
  return new CoreError('upstream_error', `MCP server ${server} failed: ${detailOf(error)}`, {
    reason,
    server,
    ...(error instanceof SdkError
      ? { upstream: { code: error.code, message: error.message } }
      : {}),
  })
}

/** One runtime; constructed only by {@link createHostMcpRuntime}. */
class McpRuntime implements HostMcpRuntime {
  readonly #definitions: readonly McpServerDefinition[]
  readonly #slots = new Map<string, Slot>()
  readonly #environment: Readonly<Record<string, string | undefined>>
  readonly #transport: McpTransportFactory
  #closed = false
  #closing: Promise<void> | undefined

  constructor(definitions: readonly McpServerDefinition[], options: HostMcpOptions) {
    this.#definitions = definitions
    this.#environment = options.environment ?? process.env
    this.#transport = options.transport ?? stdioTransportFactory
  }

  /** Start every configured server, retaining each failure. */
  async start(): Promise<void> {
    await Promise.all(this.#definitions.map((definition) => this.#startOne(definition)))
  }

  async #startOne(definition: McpServerDefinition): Promise<void> {
    let client: Client | undefined
    try {
      // Resolution stays here, not in validation: a variable that appears after
      // the plugin loaded still works, and a missing one fails one server.
      const launch: McpLaunch = resolveMcpLaunch(definition, this.#environment)
      const transport = this.#transport(launch)
      client = new Client(MCP_CLIENT_INFO)
      await client.connect(transport)
      this.#slots.set(definition.name, { kind: 'running', client })
    } catch (error) {
      if (client !== undefined) await client.close().catch(() => undefined)
      this.#slots.set(definition.name, {
        kind: 'failed',
        error:
          error instanceof CoreError
            ? { code: error.code, message: error.message, data: error.data }
            : {
                code: 'mcp_unavailable',
                message: `MCP server ${definition.name} failed to start: ${detailOf(error)}`,
                data: { reason: REASON_MCP_START_FAILED, server: definition.name },
              },
      })
    }
  }

  listServers(): readonly McpServerStatus[] {
    return this.#definitions.map(({ name }): McpServerStatus => {
      const slot = this.#slots.get(name)
      if (slot?.kind === 'running') return { name, status: 'running' }
      if (slot?.kind === 'failed') return { name, status: 'failed', error: slot.error }
      return { name, status: 'closed' }
    })
  }

  /** The live client for one server, or the failure that explains why there is none. */
  #client(server: string): Client {
    const slot = this.#slots.get(server)
    if (slot === undefined) {
      throw new CoreError('bad_frame', `the plugin configures no MCP server named ${server}`, {
        reason: 'invalid_params',
        field: 'servers',
        unknown: [server],
        known: [...this.#slots.keys()].toSorted(),
      })
    }
    if (this.#closed) {
      throw new CoreError('mcp_unavailable', 'the MCP runtime is closed', {
        reason: REASON_MCP_STOPPED,
        server,
      })
    }
    if (slot.kind === 'running') return slot.client
    if (slot.kind === 'failed') {
      throw new CoreError(
        'mcp_unavailable',
        `MCP server ${server} failed to start: ${slot.error.message}`,
        {
          reason: REASON_MCP_START_FAILED,
          server,
          cause: {
            code: slot.error.code,
            message: slot.error.message,
            ...(slot.error.data === undefined ? {} : { data: slot.error.data }),
          },
        },
      )
    }
    throw new CoreError('mcp_unavailable', `MCP server ${server} is not running`, {
      reason: REASON_MCP_STOPPED,
      server,
    })
  }

  async listTools(server: string): Promise<readonly McpTool[]> {
    const client = this.#client(server)
    let tools: readonly unknown[]
    try {
      // `refresh` re-walks the server every time: the catalog this answers with
      // is the server's current one, not a held entry from an earlier call.
      const result = await client.listTools(undefined, { cacheMode: 'refresh' })
      tools = result.tools
    } catch (error) {
      throw serviceFailure(REASON_MCP_LIST_FAILED, server, error)
    }
    return tools.map((tool) => jsonValue(tool))
  }

  async callTool(
    server: string,
    tool: string,
    args: Readonly<Record<string, unknown>>,
    options: McpCallOptions,
  ): Promise<Json> {
    const { timeout, signal } = options
    if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > MAX_TIMER_MILLISECONDS) {
      throw new CoreError(
        'bad_frame',
        `timeout must be a whole number of milliseconds between 1 and ${MAX_TIMER_MILLISECONDS}`,
        { reason: 'invalid_arguments', field: 'timeout' },
      )
    }
    if (tool.length === 0) {
      throw new CoreError('bad_frame', 'mcp_tool_call needs a tool name', {
        reason: 'invalid_arguments',
        field: 'tool',
      })
    }
    const client = this.#client(server)
    const cancelled = new CoreError('cancelled', 'request cancelled', {
      reason: 'cancelled',
      server,
      tool,
    })
    if (cancelledBy(signal)) throw cancelled
    const expired = new CoreError('timeout', `deadline of ${timeout} ms exceeded`, {
      reason: 'deadline',
      deadline_ms: timeout,
      server,
      tool,
    })
    // One abort source for both budgets: the SDK turns an abort into
    // `notifications/cancelled`, so the upstream request is cancelled rather
    // than only the host's wait.
    const call = new AbortController()
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      call.abort()
    }, timeout)
    const forwardAbort = () => call.abort()
    signal?.addEventListener('abort', forwardAbort, { once: true })
    // The signal may have aborted between the check above and this listener.
    if (cancelledBy(signal)) call.abort()
    let result: unknown
    try {
      result = await client.callTool(
        { name: tool, arguments: { ...args } },
        { signal: call.signal, timeout },
      )
    } catch (error) {
      // Cancellation and the caller's budget are this layer's failures; the SDK
      // reports both as a request timeout, so the flags decide, not the error.
      if (cancelledBy(signal)) throw cancelled
      if (timedOut || (error instanceof SdkError && error.code === SdkErrorCode.RequestTimeout)) {
        throw expired
      }
      throw serviceFailure(REASON_MCP_CALL_FAILED, server, error)
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener('abort', forwardAbort)
    }
    if (cancelledBy(signal)) throw cancelled
    if (timedOut) throw expired
    return jsonValue(result)
  }

  close(): Promise<void> {
    this.#closing ??= this.#shut()
    return this.#closing
  }

  async #shut(): Promise<void> {
    this.#closed = true
    const failures: { server: string; message: string }[] = []
    await Promise.all(
      [...this.#slots.entries()].map(async ([server, slot]) => {
        if (slot.kind !== 'running') return
        try {
          await slot.client.close()
        } catch (error) {
          failures.push({ server, message: detailOf(error) })
        }
      }),
    )
    for (const [server, slot] of this.#slots) {
      if (slot.kind !== 'running') continue
      const failure = failures.find((row) => row.server === server)
      this.#slots.set(
        server,
        failure === undefined
          ? { kind: 'closed' }
          : {
              kind: 'failed',
              error: {
                code: 'upstream_error',
                message: `MCP server ${server} did not close: ${failure.message}`,
                data: { reason: REASON_MCP_CLOSE_FAILED, server },
              },
            },
      )
    }
    if (failures.length > 0) {
      throw new CoreError(
        'upstream_error',
        `closing ${failures.length} MCP server(s) failed: ${failures.map((row) => row.server).join(', ')}`,
        { reason: REASON_MCP_CLOSE_FAILED, servers: failures.map((row) => row.server) },
      )
    }
  }
}

/**
 * Validate the plugin's MCP configuration and start every server.
 *
 * Configuration defects throw here, before any process starts: a bad name or a
 * missing command is a plugin bug, not a server that mysteriously cannot run.
 * Startup failures are different — one unusable server is retained on its slot
 * and the other servers still start.
 *
 * @param config - the plugin's MCP configuration (`name → stdio entry`).
 * @param options - environment and transport seams; production uses neither.
 * @returns a runtime whose servers have all been attempted.
 */
export async function createHostMcpRuntime(
  config: unknown,
  options: HostMcpOptions = {},
): Promise<HostMcpRuntime> {
  const runtime = new McpRuntime(normalizeMcpConfig(config), options)
  await runtime.start()
  return runtime
}
