import { isDeepStrictEqual } from 'node:util'

import {
  Client,
  ProtocolError,
  SdkError,
  SdkErrorCode,
  SdkHttpError,
  SseError,
} from '@modelcontextprotocol/client'
import { CoreError } from 'arcanist'

import { normalizeMcpConfig, resolveMcpLaunch } from '#dsh-grimoire/mcp/config'
import { closeConnection, networkTransportFactory } from '#dsh-grimoire/mcp/transport'
import { McpUsage } from '#dsh-grimoire/mcp/usage'

import type { FailureCode, Json } from 'arcanist'
import type { ConfigChange, ReloadPreviewResult } from 'sigil'

import type { McpServerDefinition } from '#dsh-grimoire/mcp/config'
import type { McpTransportFactory } from '#dsh-grimoire/mcp/transport'

export type McpConfigChange = ConfigChange & { readonly family: 'mcp' }

/** Client identity this runtime introduces itself with. */
export const MCP_CLIENT_INFO = { name: 'dsh-grimoire', version: '0.0.0' } as const

/** `data.reason` for a server whose connection or handshake did not come up. */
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
  readonly consent?: { agent: string; revision: string; signal: AbortSignal; admit(): void }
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
export type McpReloadAction = 'started' | 'restarted' | 'removed'

/** The runtime a later host `McpSource` drives. */
export interface HostMcpRuntime {
  previewReload(agent: string, server?: string): ReloadPreviewResult
  releaseAgent(agent: string): void
  use<T>(agent: string, server: string, retain: boolean, run: () => Promise<T>): Promise<T>
  /** Observe a trusted mapping without connecting. Return only new notices. */
  observeConfig(config: unknown): readonly McpConfigChange[]
  /** Current unapplied differences, independent of server health. */
  pendingConfig(): readonly McpConfigChange[]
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
   * restarted. Calls selecting the same normalized definition share one
   * attempt per server, while a differing newer definition is queued and runs
   * after the accepted attempt. The caller's `timeout` bounds only its own wait:
   * the accepted work keeps running, and a later caller joins it. Nothing here
   * re-reads a configuration file — the trusted plugin map is the input.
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
  /** Per-server budget, including transport startup and version negotiation. */
  readonly connectTimeoutMs?: number
  /** By default the configured network transport. */
  readonly transport?: McpTransportFactory
}

/** One runtime slot; every configured server always has one. */
type Slot =
  | { readonly kind: 'running'; readonly client: Client }
  | { readonly kind: 'failed'; readonly error: McpFailure }
  | { readonly kind: 'closed' }

/** One accepted reload attempt, awaitable by every caller that selected it. */
interface ReloadJob {
  definition: McpServerDefinition | undefined
  readonly promise: Promise<McpReloadOutcome>
  readonly resolve: (outcome: McpReloadOutcome) => void
  readonly reject: (error: unknown) => void
}

/** One server's running reload plus the latest follow-up waiting behind it. */
interface ReloadState {
  running: ReloadJob
  pending: ReloadJob | undefined
  readonly done: Promise<void>
  readonly finish: () => void
}

function byName(definitions: readonly McpServerDefinition[]): Map<string, McpServerDefinition> {
  return new Map(definitions.map((definition) => [definition.name, definition]))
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
  // oxlint-disable-next-line no-unsafe-type-assertion -- A successful stringify/parse round trip produces only JSON values.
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

/** SDK messages and response bodies may include reflected headers and URLs. */
function serviceFailure(reason: string, server: string, error: unknown): CoreError {
  const status =
    error instanceof SdkHttpError
      ? error.status
      : error instanceof SseError
        ? error.code
        : undefined
  if (status === 401 || status === 403) {
    return new CoreError('unauthorized', `MCP server ${server} denied access`, {
      reason: 'mcp_auth_failed',
      server,
      status,
    })
  }
  if (error instanceof SdkError && error.code === SdkErrorCode.RequestTimeout) {
    return new CoreError('timeout', `MCP server ${server} timed out`, { reason, server })
  }
  if (error instanceof SdkError && error.code === SdkErrorCode.InvalidResult) {
    return new CoreError('upstream_error', `MCP server ${server} returned an invalid result`, {
      reason,
      server,
    })
  }
  if (error instanceof ProtocolError) {
    return new CoreError(
      'upstream_error',
      `MCP server ${server} rejected the request (${error.code})`,
      {
        reason,
        server,
        upstream: { code: String(error.code) },
      },
    )
  }
  if (status !== undefined) {
    return new CoreError('upstream_error', `MCP server ${server} returned HTTP ${status}`, {
      reason,
      server,
      status,
    })
  }
  return new CoreError('mcp_unavailable', `MCP server ${server} connection failed`, {
    reason,
    server,
  })
}

/** One runtime; constructed only by {@link createHostMcpRuntime}. */
class McpRuntime implements HostMcpRuntime {
  readonly #usage = new McpUsage()
  readonly #applied: Map<string, McpServerDefinition>
  #observed: Map<string, McpServerDefinition> | CoreError
  readonly #connectTimeout: number
  readonly #slots = new Map<string, Slot>()
  /**
   * Accepted reload queues, one per server.
   *
   * A call selecting the same normalized definition joins the running attempt.
   * A differing newer definition becomes the follow-up (superseding an older
   * waiting follow-up), so it is applied only after the accepted attempt ends.
   * A queue entry is removed only when it drains, so callers that stopped
   * waiting still leave the accepted work addressable and closable.
   */
  readonly #reloads = new Map<string, ReloadState>()
  readonly #environment: Readonly<Record<string, string | undefined>>
  readonly #transport: McpTransportFactory
  #closed = false
  #closing: Promise<void> | undefined

  constructor(definitions: readonly McpServerDefinition[], options: HostMcpOptions) {
    this.#applied = byName(definitions)
    this.#observed = new Map(this.#applied)
    this.#environment = options.environment ?? process.env
    this.#transport = options.transport ?? networkTransportFactory
    this.#connectTimeout = options.connectTimeoutMs ?? 15_000
    requireTimeout(this.#connectTimeout)
  }

  observeConfig(config: unknown): readonly McpConfigChange[] {
    if (this.#closed) return []
    const before = this.#observed
    try {
      this.#observed = byName(normalizeMcpConfig(config))
    } catch (error) {
      if (!(error instanceof CoreError)) throw error
      this.#observed = error
      return before instanceof CoreError ? [] : this.pendingConfig()
    }
    const after = this.#observed
    for (const server of new Set([
      ...(before instanceof CoreError ? [] : before.keys()),
      ...after.keys(),
    ])) {
      if (before instanceof CoreError || !isDeepStrictEqual(before.get(server), after.get(server)))
        this.#usage.changed(server)
    }
    return this.pendingConfig().filter(
      ({ server }) =>
        before instanceof CoreError ||
        (server !== undefined && !isDeepStrictEqual(before.get(server), after.get(server))),
    )
  }

  #names(observed: ReadonlyMap<string, McpServerDefinition>): string[] {
    return [
      ...new Set([...this.#applied.keys(), ...observed.keys(), ...this.#reloads.keys()]),
    ].sort()
  }

  pendingConfig(): McpConfigChange[] {
    if (this.#closed) return []
    if (this.#observed instanceof CoreError) return [{ family: 'mcp', kind: 'invalid' }]
    const changes: McpConfigChange[] = []
    for (const server of this.#names(this.#observed)) {
      const applied = this.#applied.get(server)
      const next = this.#observed.get(server)
      if (!isDeepStrictEqual(applied, next)) {
        const kind = !next ? 'removed' : !applied ? 'added' : 'modified'
        changes.push({ family: 'mcp', kind, server })
      }
    }
    return changes
  }

  async start(): Promise<void> {
    await Promise.all(
      Array.from(this.#applied.values(), (definition) => this.#startOne(definition)),
    )
  }

  async #startOne(definition: McpServerDefinition): Promise<void> {
    const { name } = definition
    if (this.#closed) return
    const client = new Client(MCP_CLIENT_INFO, {
      versionNegotiation: { mode: definition.type === 'http' ? 'auto' : 'legacy' },
      inputRequired: { autoFulfill: false },
    })
    let timer: NodeJS.Timeout | undefined
    try {
      const transport = this.#transport(resolveMcpLaunch(definition, this.#environment))
      // The SDK request timeout starts after transport.start(), which may
      // itself wait forever for the legacy SSE endpoint event.
      const deadline = Promise.withResolvers<never>()
      timer = setTimeout(
        () => deadline.reject(new SdkError(SdkErrorCode.RequestTimeout, 'Connect timeout')),
        this.#connectTimeout,
      )
      await Promise.race([
        client.connect(transport, { timeout: this.#connectTimeout }),
        deadline.promise,
      ])
      if (this.#closed) {
        await closeConnection(client)
        return
      }
      this.#slots.set(name, { kind: 'running', client })
      // A legacy stream identifies its POST endpoint. Reconnecting the stream
      // behind the client's back would not renegotiate that MCP session.
      // oxlint-disable-next-line prefer-add-event-listener -- The MCP Client exposes an onerror callback, not EventTarget.
      client.onerror = (error) => {
        if (error instanceof SseError) void client.close()
      }
      // oxlint-disable-next-line prefer-add-event-listener -- The MCP Client exposes an onclose callback, not EventTarget.
      client.onclose = () => {
        const current = this.#slots.get(name)
        if (current?.kind === 'running' && current.client === client) {
          this.#usage.disconnect(name)
          this.#slots.set(name, { kind: 'closed' })
        }
      }
    } catch (error) {
      await client.close().catch(() => undefined)
      const failure =
        error instanceof CoreError ? error : serviceFailure(REASON_MCP_START_FAILED, name, error)
      this.#slots.set(name, {
        kind: 'failed',
        error: { code: failure.code, message: failure.message, data: failure.data },
      })
    } finally {
      clearTimeout(timer)
    }
  }

  listServers(): readonly McpServerStatus[] {
    return [...this.#applied.keys()].sort().map((name): McpServerStatus => {
      const slot = this.#slots.get(name)
      if (slot?.kind === 'running') return { name, status: 'running' }
      if (slot?.kind === 'failed') return { name, status: 'failed', error: slot.error }
      return { name, status: 'closed' }
    })
  }

  #unknown(server: string, known: string[]): never {
    throw new CoreError('bad_frame', `the plugin configures no MCP server named ${server}`, {
      reason: 'invalid_params',
      field: 'servers',
      unknown: [server],
      known,
    })
  }

  /** The live client for one server, or the failure that explains why there is none. */
  #client(name: string): Client {
    if (!this.#applied.has(name)) this.#unknown(name, [...this.#applied.keys()].sort())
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
        slot.error.code === 'unauthorized' || slot.error.code === 'timeout'
          ? slot.error.code
          : 'mcp_unavailable',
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

  releaseAgent(agent: string) {
    this.#usage.release(agent)
  }

  use<T>(agent: string, server: string, retain: boolean, run: () => Promise<T>) {
    return this.#usage.run(server, this.#client(server), agent, retain, run)
  }

  previewReload(agent: string, server?: string) {
    const { names } = this.#selection(server)
    if (names.some((name) => this.#reloads.has(name))) {
      throw new CoreError('precondition_failed', 'Selected MCP server is already reloading', {
        reason: 'reload_busy',
      })
    }
    return this.#usage.snapshot(names, agent, false)
  }

  #selection(server: string | undefined) {
    // Disposal is final even when a trusted mapping update is queued.
    if (this.#closed) {
      throw new CoreError('mcp_unavailable', 'the MCP runtime is closed', {
        reason: REASON_MCP_STOPPED,
        ...(server === undefined ? {} : { server }),
      })
    }
    const observed = this.#observed
    if (observed instanceof CoreError) throw observed
    if (
      server !== undefined &&
      !observed.has(server) &&
      !this.#applied.has(server) &&
      !this.#reloads.has(server)
    ) {
      this.#unknown(server, this.#names(observed))
    }
    return { names: server === undefined ? this.#names(observed) : [server], observed }
  }

  async reload(
    server: string | undefined,
    options: McpReloadOptions,
  ): Promise<readonly McpReloadOutcome[]> {
    const { timeout, consent } = options
    requireTimeout(timeout)
    const { names, observed } = this.#selection(server)
    if (consent) {
      consent.signal.throwIfAborted()
      const snapshot = this.#usage.snapshot(names, consent.agent, true)
      if (snapshot.revision !== consent.revision || names.some((name) => this.#reloads.has(name))) {
        throw new CoreError('precondition_failed', 'Global MCP configuration or usage changed', {
          reason: 'reload_revision_changed',
        })
      }
      consent.admit()
    }
    const work = names.map((name) => this.#reloadOne(name, observed.get(name)))
    return this.#withinBudget(work, server, timeout)
  }

  #reloadOne(name: string, definition?: McpServerDefinition): Promise<McpReloadOutcome> {
    const accepted = this.#reloads.get(name)
    if (accepted !== undefined) {
      const pending = accepted.pending
      if (pending !== undefined) {
        if (isDeepStrictEqual(pending.definition, definition)) return pending.promise
        if (isDeepStrictEqual(accepted.running.definition, definition)) {
          // The latest request is what the running attempt already applies;
          // waiters on the superseded follow-up observe that same outcome.
          accepted.pending = undefined
          accepted.running.promise.then(pending.resolve, pending.reject)
          return accepted.running.promise
        }
        pending.definition = definition
        return pending.promise
      }
      if (isDeepStrictEqual(accepted.running.definition, definition)) {
        return accepted.running.promise
      }
      const follow = Promise.withResolvers<McpReloadOutcome>()
      const pendingJob: ReloadJob = { definition, ...follow }
      accepted.pending = pendingJob
      return pendingJob.promise
    }
    const runningDeferred = Promise.withResolvers<McpReloadOutcome>()
    const running: ReloadJob = { definition, ...runningDeferred }
    const { promise: done, resolve: finish } = Promise.withResolvers<void>()
    const state: ReloadState = { running, pending: undefined, done, finish }
    this.#reloads.set(name, state)
    void this.#drainReloads(name, state)
    return running.promise
  }

  /** Run accepted attempt(s) for one server in order until its queue drains. */
  async #drainReloads(name: string, state: ReloadState): Promise<void> {
    let job = state.running
    for (;;) {
      let result:
        | { readonly ok: true; readonly outcome: McpReloadOutcome }
        | { readonly ok: false; readonly error: unknown }
      try {
        // oxlint-disable-next-line no-await-in-loop -- Finish this server's active restart before installing its pending definition.
        result = { ok: true, outcome: await this.#performReload(name, job.definition) }
      } catch (error) {
        result = { ok: false, error }
      }
      const next = state.pending
      if (next !== undefined) {
        state.pending = undefined
        state.running = next
        if (result.ok) job.resolve(result.outcome)
        else job.reject(result.error)
        job = next
        continue
      }
      if (this.#reloads.get(name) === state) this.#reloads.delete(name)
      state.finish()
      if (result.ok) job.resolve(result.outcome)
      else job.reject(result.error)
      return
    }
  }

  async #performReload(name: string, definition?: McpServerDefinition): Promise<McpReloadOutcome> {
    this.#usage.disconnect(name)
    const slot = this.#slots.get(name)
    const action = !definition ? 'removed' : slot?.kind === 'running' ? 'restarted' : 'started'
    if (slot?.kind === 'running') {
      this.#slots.set(name, { kind: 'closed' })
      try {
        await closeConnection(slot.client)
      } catch {
        const error: McpFailure = {
          code: 'upstream_error',
          message: `MCP server ${name} did not close`,
          data: { reason: REASON_MCP_CLOSE_FAILED, server: name },
        }
        this.#slots.set(name, { kind: 'failed', error })
        return { server: name, action, status: 'failed', error }
      }
    }
    if (!definition) {
      this.#slots.delete(name)
      this.#applied.delete(name)
    } else {
      await this.#startOne(definition)
      // Apply the accepted snapshot, never a newer observation. A failed
      // connection is health state, not an unapplied configuration change.
      this.#applied.set(name, definition)
    }
    return this.#outcomeOf(name, action)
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
    await Promise.allSettled([...this.#reloads.values()].map((state) => state.done))
    const failures: { server: string; message: string }[] = []
    await Promise.all(
      [...this.#slots.entries()].map(async ([server, slot]) => {
        if (slot.kind !== 'running') return
        try {
          await closeConnection(slot.client)
        } catch {
          failures.push({ server, message: 'connection close failed' })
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
 * Configuration defects throw before any network connection is attempted.
 * Startup failures are different — one unusable server is retained on its slot
 * and the other servers still start.
 *
 * @param config - the trusted plugin mapping of names to network endpoints.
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
