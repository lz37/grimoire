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

/** `data.reason` for a `resources/list` or `resources/templates/list` walk that failed. */
export const REASON_MCP_RESOURCES_FAILED = 'mcp_resources_failed'

/** `data.reason` for a `resources/read` that failed. */
export const REASON_MCP_RESOURCE_FAILED = 'mcp_resource_failed'

/** `data.reason` for a describe of a tool the server does not list. */
export const REASON_MCP_UNKNOWN_TOOL = 'mcp_unknown_tool'

/** `data.reason` for a capabilities refusal: the feature is not declared at all. */
export const REASON_MCP_UNSUPPORTED = 'mcp_unsupported'

/** `data.reason` for a close that did not confirm for every server. */
export const REASON_MCP_CLOSE_FAILED = 'mcp_close_failed'

/**
 * `data.reason` for a reload still running when the caller's wait expired.
 *
 * The reload itself was accepted and continues; the model observes it through
 * `mcp_ls` and must not send a second reload to "retry" it.
 */
export const REASON_MCP_RELOAD_IN_PROGRESS = 'mcp_reload_in_progress'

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

/**
 * One server's complete resource inventory.
 *
 * The runtime walks every upstream page itself, so a caller never sees a
 * `nextCursor`: what it pages is this snapshot, by its own item selector.
 * Templates are listed, never expanded.
 */
export interface McpResourceListing {
  /** Every resource the server listed, in upstream order. */
  readonly resources: readonly Json[]
  /** Every URI template the server listed, in upstream order. */
  readonly templates: readonly Json[]
}

/** How one `mcp_reload` caller is bounded. */
export interface McpReloadOptions {
  /**
   * Required caller wait budget in milliseconds, at least 1.
   *
   * This is a wait budget, not a cancellation token: an accepted reload keeps
   * running after it expires.
   */
  readonly timeout: number
}

/** What one reload did to one server. */
export interface McpReloadOutcome {
  /** Configured server name. */
  readonly server: string
  /** `restarted` when a running server's client was closed and replaced. */
  readonly action: McpReloadAction
  /** The server's state after the reload; `failed` carries its reason. */
  readonly status: 'running' | 'failed' | 'closed'
  /** Why the server is not running, when it is not. */
  readonly error?: McpFailure
}

/** Which half of the reconcile one reload performed. */
export type McpReloadAction = 'started' | 'restarted'

/** The runtime a later host `McpSource` drives. */
export interface HostMcpRuntime {
  /** Every configured server, ordered by name, with its retained state. */
  listServers(): readonly McpServerStatus[]
  /** Enumerate one running server's tools; never a cached catalog. */
  listTools(server: string): Promise<readonly McpTool[]>
  /**
   * Enumerate one running server's complete resource inventory.
   *
   * Every upstream page is walked here, so a caller pages this answer by its own
   * item selector and never by an upstream cursor. A server that never declared
   * the `resources` capability answers `mcp_unsupported`.
   */
  listResources(server: string): Promise<McpResourceListing>
  /**
   * Read one resource exactly as the server answered it.
   *
   * The upstream `ReadResourceResult` is returned JSON-normalized and unpaged:
   * line selection is the caller's, so a static answer never becomes a stored
   * result and the runtime never decides what a page is.
   */
  readResource(server: string, uri: string): Promise<Json>
  /**
   * One tool's exact catalog entry.
   *
   * This walks the catalog, so it answers with the server's current entry rather
   * than a held one; a tool the server does not list is `path_invalid` with
   * `data.reason = mcp_unknown_tool` and the names it does list.
   */
  describeTool(server: string, tool: string): Promise<McpTool>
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
  /**
   * Reconcile the trusted configuration's lifecycle for one server or all of them.
   *
   * A server that is down, failed or closed is started; a running server is
   * restarted. Work is per-server single-flight, so a named reload and an
   * all-server reload never restart the same server twice. The caller's
   * `timeout` bounds only its own wait: the accepted work keeps running, and a
   * later caller joins it. Nothing here re-reads a configuration file — the
   * trusted plugin map is the input.
   */
  reload(
    server: string | undefined,
    options: McpReloadOptions,
  ): Promise<readonly McpReloadOutcome[]>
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
 * One required millisecond budget, validated before anything is accepted.
 *
 * The same bound `setTimeout` takes: a larger value would overflow into an
 * immediate timer, and a fractional or non-positive one is not a budget at all.
 *
 * @param timeout - the caller's budget in milliseconds.
 * @throws CoreError `bad_frame` when it is not a whole millisecond count.
 */
function requireTimeout(timeout: number): void {
  if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > MAX_TIMER_MILLISECONDS) {
    throw new CoreError(
      'bad_frame',
      `timeout must be a whole number of milliseconds between 1 and ${MAX_TIMER_MILLISECONDS}`,
      { reason: 'invalid_arguments', field: 'timeout' },
    )
  }
}

/** One tool's own name, as the catalog spells it. */
function toolName(tool: McpTool): string | undefined {
  if (tool === null || typeof tool !== 'object' || Array.isArray(tool)) return undefined
  const name = tool['name']
  return typeof name === 'string' ? name : undefined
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
  /**
   * Accepted reloads, one per server.
   *
   * A named reload and an all-server reload that both select the same server
   * must await the same work rather than restart it twice, so this map is the
   * single-flight ledger. An entry is removed only when its own promise settles,
   * so a caller that stopped waiting still leaves the work addressable.
   */
  readonly #reloads = new Map<string, Promise<McpReloadOutcome>>()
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
    // A start accepted before disposal must not spawn after it: the runtime is
    // resident, and a close is never undone by work that was already queued.
    if (this.#closed) {
      this.#slots.set(definition.name, { kind: 'closed' })
      return
    }
    let client: Client | undefined
    try {
      // Resolution stays here, not in validation: a variable that appears after
      // the plugin loaded still works, and a missing one fails one server.
      const launch: McpLaunch = resolveMcpLaunch(definition, this.#environment)
      const transport = this.#transport(launch)
      client = new Client(MCP_CLIENT_INFO)
      await client.connect(transport)
      if (this.#closed) {
        await client.close().catch(() => undefined)
        this.#slots.set(definition.name, { kind: 'closed' })
        return
      }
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

  /** One configured server, or the broken request that named something else. */
  #definition(server: string): McpServerDefinition {
    const found = this.#definitions.find((definition) => definition.name === server)
    if (found !== undefined) return found
    throw new CoreError('bad_frame', `the plugin configures no MCP server named ${server}`, {
      reason: 'invalid_params',
      field: 'servers',
      unknown: [server],
      known: this.#definitions.map((definition) => definition.name),
    })
  }

  /** The live client for one server, or the failure that explains why there is none. */
  #client(server: string): Client {
    const { name } = this.#definition(server)
    const slot = this.#slots.get(name)
    if (this.#closed) {
      throw new CoreError('mcp_unavailable', 'the MCP runtime is closed', {
        reason: REASON_MCP_STOPPED,
        server: name,
      })
    }
    if (slot?.kind === 'running') return slot.client
    if (slot?.kind === 'failed') {
      throw new CoreError(
        'mcp_unavailable',
        `MCP server ${name} failed to start: ${slot.error.message}`,
        {
          reason: REASON_MCP_START_FAILED,
          server: name,
          cause: {
            code: slot.error.code,
            message: slot.error.message,
            ...(slot.error.data === undefined ? {} : { data: slot.error.data }),
          },
        },
      )
    }
    throw new CoreError('mcp_unavailable', `MCP server ${name} is not running`, {
      reason: REASON_MCP_STOPPED,
      server: name,
    })
  }

  /**
   * A `resources` operation against a server that never declared it.
   *
   * The node's own rule: an undeclared capability is `mcp_unsupported`, never an
   * empty list that could be mistaken for a server with no resources.
   */
  #requireResources(client: Client, server: string): void {
    if (client.getServerCapabilities()?.resources !== undefined) return
    throw new CoreError(
      'mcp_unsupported',
      `MCP server ${server} does not declare the resources capability`,
      { reason: REASON_MCP_UNSUPPORTED, server, capability: 'resources' },
    )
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

  async listResources(server: string): Promise<McpResourceListing> {
    const client = this.#client(server)
    this.#requireResources(client, server)
    try {
      // Both walks aggregate every upstream page themselves and `refresh` keeps
      // the answer current: the caller pages this snapshot, never a cursor the
      // server minted and never an entry this host held from an earlier call.
      const [resources, templates] = await Promise.all([
        client.listResources(undefined, { cacheMode: 'refresh' }),
        client.listResourceTemplates(undefined, { cacheMode: 'refresh' }),
      ])
      return {
        resources: resources.resources.map((resource) => jsonValue(resource)),
        templates: templates.resourceTemplates.map((template) => jsonValue(template)),
      }
    } catch (error) {
      throw serviceFailure(REASON_MCP_RESOURCES_FAILED, server, error)
    }
  }

  async readResource(server: string, uri: string): Promise<Json> {
    const client = this.#client(server)
    this.#requireResources(client, server)
    try {
      // `refresh` rather than a cached entry: a resource read answers with what
      // the server holds now, and this layer neither pages nor stores it.
      const answer = await client.readResource({ uri }, { cacheMode: 'refresh' })
      return jsonValue(answer)
    } catch (error) {
      throw serviceFailure(REASON_MCP_RESOURCE_FAILED, server, error)
    }
  }

  async describeTool(server: string, tool: string): Promise<McpTool> {
    if (tool.length === 0) {
      throw new CoreError('bad_frame', 'mcp_tool_describe needs a tool name', {
        reason: 'invalid_arguments',
        field: 'tool',
      })
    }
    // One fresh walk, so the entry described is the server's current one. A
    // name it does not list is a request defect, not a transport failure.
    const tools = await this.listTools(server)
    const known = tools.flatMap((entry) => {
      const name = toolName(entry)
      return name === undefined ? [] : [name]
    })
    const found = tools.find((entry) => toolName(entry) === tool)
    if (found !== undefined) return found
    throw new CoreError(
      'path_invalid',
      `MCP server ${server} lists no tool named ${JSON.stringify(tool)}`,
      { reason: REASON_MCP_UNKNOWN_TOOL, server, tool, known },
    )
  }

  async callTool(
    server: string,
    tool: string,
    args: Readonly<Record<string, unknown>>,
    options: McpCallOptions,
  ): Promise<Json> {
    const { timeout, signal } = options
    requireTimeout(timeout)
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

  async reload(
    server: string | undefined,
    options: McpReloadOptions,
  ): Promise<readonly McpReloadOutcome[]> {
    const { timeout } = options
    requireTimeout(timeout)
    // A disposed runtime is not a configuration to reconcile: resurrecting a
    // server after close would leave a process nothing can address.
    if (this.#closed) {
      throw new CoreError('mcp_unavailable', 'the MCP runtime is closed', {
        reason: REASON_MCP_STOPPED,
        ...(server === undefined ? {} : { server }),
      })
    }
    const selected = server === undefined ? this.#definitions : [this.#definition(server)]
    // Every selected server's work is accepted before the first wait begins: the
    // caller's budget bounds its own patience, never the reconcile.
    const work = selected.map((definition) => this.#reloadOne(definition))
    return this.#withinBudget(work, server, timeout)
  }

  /**
   * One server's reload work, joining the accepted one when it is already running.
   *
   * The map is the single-flight ledger, so an all-server reload and a named
   * reload that overlap restart a server exactly once.
   */
  #reloadOne(definition: McpServerDefinition): Promise<McpReloadOutcome> {
    const accepted = this.#reloads.get(definition.name)
    if (accepted !== undefined) return accepted
    const work = this.#performReload(definition).finally(() => {
      if (this.#reloads.get(definition.name) === work) this.#reloads.delete(definition.name)
    })
    this.#reloads.set(definition.name, work)
    return work
  }

  /** Start a server that is not running, or replace the one that is. */
  async #performReload(definition: McpServerDefinition): Promise<McpReloadOutcome> {
    const { name } = definition
    if (this.#closed) return { server: name, action: 'started', status: 'closed' }
    const slot = this.#slots.get(name)
    if (slot?.kind !== 'running') {
      await this.#startOne(definition)
      return this.#outcomeOf(name, 'started')
    }
    try {
      await slot.client.close()
    } catch (error) {
      // The old process was not confirmed gone, so starting another would leave
      // two. The failure is retained and a later reload may start this server.
      const failure: McpFailure = {
        code: 'upstream_error',
        message: `MCP server ${name} did not close: ${detailOf(error)}`,
        data: { reason: REASON_MCP_CLOSE_FAILED, server: name },
      }
      this.#slots.set(name, { kind: 'failed', error: failure })
      return { server: name, action: 'restarted', status: 'failed', error: failure }
    }
    // The client this slot held is gone; an operation arriving before the new
    // one is running must see a stopped server rather than a dead client.
    this.#slots.set(name, { kind: 'closed' })
    await this.#startOne(definition)
    return this.#outcomeOf(name, 'restarted')
  }

  /** One server's state, as the reload that just touched it reports it. */
  #outcomeOf(name: string, action: McpReloadAction): McpReloadOutcome {
    const slot = this.#slots.get(name)
    if (slot?.kind === 'running') return { server: name, action, status: 'running' }
    if (slot?.kind === 'failed') {
      return { server: name, action, status: 'failed', error: slot.error }
    }
    return { server: name, action, status: 'closed' }
  }

  /**
   * Wait for accepted reloads within one caller's budget.
   *
   * Expiry rejects with `timeout` and leaves the work running: nothing here
   * aborts a client, closes a slot or starts a second attempt.
   */
  async #withinBudget(
    work: readonly Promise<McpReloadOutcome>[],
    server: string | undefined,
    timeout: number,
  ): Promise<readonly McpReloadOutcome[]> {
    const expired = new CoreError('timeout', `reload wait of ${timeout} ms expired`, {
      reason: REASON_MCP_RELOAD_IN_PROGRESS,
      ...(server === undefined ? {} : { server }),
      timeout,
    })
    const deadline = Promise.withResolvers<readonly McpReloadOutcome[]>()
    const timer = setTimeout(() => deadline.reject(expired), timeout)
    // The accepted work may outlive this wait; its rejection must not surface as
    // an unhandled one once the deadline has already settled the race.
    deadline.promise.catch(() => undefined)
    try {
      return await Promise.race([Promise.all(work), deadline.promise])
    } finally {
      clearTimeout(timer)
    }
  }

  close(): Promise<void> {
    this.#closing ??= this.#shut()
    return this.#closing
  }

  async #shut(): Promise<void> {
    this.#closed = true
    // An accepted reload either finishes or refuses to start a new client; the
    // closing pass below must see its final slot, not race it.
    await Promise.allSettled(this.#reloads.values())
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
