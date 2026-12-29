import {
  CAPABILITY_SHELL_RESULT_RECOVERY,
  SigilError,
  isSigilError,
  METHOD_FS_READ,
  METHOD_FS_LIST,
  METHOD_SEARCH_GLOB,
  METHOD_SEARCH_GREP,
  METHOD_SHELL_RUN,
  METHOD_SHELL_START,
  METHOD_MCP_RESOURCE,
  METHOD_MCP_CALL,
  METHOD_LSP_DEFINITION,
  METHOD_LSP_TYPE_DEFINITION,
  METHOD_LSP_IMPLEMENTATION,
  METHOD_LSP_HOVER,
  METHOD_LSP_REFERENCES,
  METHOD_LSP_SYMBOLS,
  METHOD_LSP_DIAGNOSTICS,
  METHOD_WORKSPACE_CLOSE,
  METHOD_WORKSPACE_LIST,
  METHOD_WORKSPACE_OPEN,
  METHOD_WORKSPACE_RELOAD,
  METHOD_WORKSPACE_STATUS,
} from 'sigil'

import { deadlineFor } from '#arcanist/runtime/deadlines'
import { ANONYMOUS_AGENT_ID } from '#arcanist/tools/spec'

import type { WorkspaceInfo, RequestBinding } from 'sigil'

import type { RpcPort } from '#arcanist/ports/types'
import type { WorkspaceCatalog } from '#arcanist/runtime/bindings'
import type { Dispatch } from '#arcanist/runtime/dispatch'
import type { CallContext } from '#arcanist/tools/spec'

const PROGRAM_METHODS = new Set<string>([
  METHOD_FS_READ,
  METHOD_FS_LIST,
  METHOD_SEARCH_GLOB,
  METHOD_SEARCH_GREP,
  METHOD_SHELL_RUN,
  METHOD_MCP_CALL,
  METHOD_MCP_RESOURCE,
  METHOD_LSP_DEFINITION,
  METHOD_LSP_TYPE_DEFINITION,
  METHOD_LSP_IMPLEMENTATION,
  METHOD_LSP_HOVER,
  METHOD_LSP_REFERENCES,
  METHOD_LSP_SYMBOLS,
  METHOD_LSP_DIAGNOSTICS,
])

/** A record view of a JSON value, for the fields a projection reads. */
function recordOf(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

/** Whether a value has the two fields a workspace alias is addressed by. */
function isWorkspaceInfo(value: unknown): value is WorkspaceInfo {
  if (typeof value !== 'object' || value === null) return false
  const row = value as { readonly name?: unknown; readonly path?: unknown }
  return typeof row.name === 'string' && typeof row.path === 'string'
}

/**
 * The transport plus the two facts every request carries from its call.
 *
 * The transport below this wrapper only routes and sends. Everything a core
 * caller needs — the method budget, the Agent label, the node prefix on a
 * failure, and the alias mirror that a successful workspace answer updates — is
 * decided here, exactly once for every source.
 */
export class MirroringRpc implements RpcPort {
  readonly #inner: RpcPort
  readonly #catalog: WorkspaceCatalog
  readonly #call: CallContext
  readonly #identity: (node: string) => string
  readonly #deadlines: Readonly<Record<string, number>> | undefined
  readonly #dispatch: Dispatch | undefined
  #opened?: RequestBinding

  /** Context push and post-open RPCs must address the registration the open returned. */
  openedBinding(workspace: string): RequestBinding | undefined {
    return this.#opened?.workspace === workspace ? this.#opened : undefined
  }

  constructor(
    inner: RpcPort,
    catalog: WorkspaceCatalog,
    call: CallContext,
    identity: (node: string) => string,
    deadlines?: Readonly<Record<string, number>>,
    dispatch?: Dispatch,
  ) {
    this.#dispatch = dispatch
    this.#inner = inner
    this.#catalog = catalog
    this.#call = call
    this.#identity = identity
    this.#deadlines = deadlines
  }

  async request<Result = unknown>(
    node: string,
    method: string,
    params: unknown,
    options: {
      readonly signal?: AbortSignal
      readonly deadlineMs?: number
      readonly agent?: string
      readonly onEvent?: (event: unknown) => void
      readonly mirror?: boolean
      readonly binding?: RequestBinding
    } = {},
  ): Promise<Result> {
    // A call outside any Agent has no label to send: an absent `agent` is what
    // the node reads as its shared `anonymous` holder, and the one thing this
    // side must not do is invent a name that would become a holder of its own.
    const agent =
      options.agent ?? (this.#call.agentId === ANONYMOUS_AGENT_ID ? undefined : this.#call.agentId)
    const nodeId = this.#identity(node)
    const input = recordOf(params)
    const workspace =
      method === METHOD_WORKSPACE_STATUS ||
      method === METHOD_WORKSPACE_OPEN ||
      method === METHOD_WORKSPACE_RELOAD ||
      method === METHOD_WORKSPACE_CLOSE
        ? input?.name
        : input?.workspace
    const name = typeof workspace === 'string' ? workspace : undefined
    const fence = this.#catalog.fence(node, name)
    const bound = this.#dispatch?.binding(node) ?? options.binding
    const opened = name === undefined ? undefined : this.openedBinding(name)
    const binding =
      opened ??
      bound ??
      (nodeId === ''
        ? undefined
        : {
            node_id: nodeId,
            ...(name === undefined || fence.registration === undefined
              ? {}
              : { workspace: name, registration: fence.registration }),
          })
    if (
      opened !== undefined &&
      (opened.node_id !== nodeId || opened.registration !== fence.registration)
    ) {
      throw new SigilError('precondition_failed', 'opened workspace registration changed', {
        data: { reason: 'stale_registration' },
        delivery: 'unsent',
      })
    }
    const program = this.#call.program
    const programFields =
      program !== undefined && PROGRAM_METHODS.has(method)
        ? { ...input, program_bytes: program.maxBytes }
        : undefined
    const shell =
      method === METHOD_SHELL_RUN || method === METHOD_SHELL_START
        ? this.#dispatch?.shell
        : undefined
    // Otherwise give the node time to reap the child and return its receipt.
    const budget =
      options.deadlineMs ??
      this.#deadlines?.[method] ??
      (method === METHOD_SHELL_RUN && typeof input?.timeout_ms === 'number'
        ? input.timeout_ms + 5000
        : deadlineFor(method))
    let mayRecoverShell = false
    const link = shell?.link
    const saveInterrupted =
      method === METHOD_SHELL_RUN &&
      agent === this.#call.agentId &&
      link?.supports(CAPABILITY_SHELL_RESULT_RECOVERY)
    const request = (wire: unknown, deadlineMs: number): Promise<Result> => {
      const submission = saveInterrupted ? this.#dispatch?.submitShell(deadlineMs) : undefined
      // Direct-link sends and anonymous requests have no host release wait;
      // every host-gated request marks in beforeSend after its recheck.
      if (method !== METHOD_WORKSPACE_OPEN && (link !== undefined || agent === undefined))
        this.#dispatch?.markDispatched()
      const auto = shell?.auto && method === METHOD_SHELL_RUN && deadlineMs > 5000
      if (auto) wire = { ...recordOf(wire), handoff: true }
      const dispatch = this.#dispatch
      const beforeSend =
        dispatch === undefined
          ? undefined
          : () => {
              dispatch.check()
              dispatch.markDispatched()
            }
      const requestOptions = {
        ...(binding === undefined ? {} : { binding }),
        deadlineMs,
        signal: shell?.signal ?? options.signal ?? this.#call.signal,
        ...(agent === undefined ? {} : { agent }),
        ...(beforeSend === undefined ? {} : { beforeSend }),
        onEvent: options.onEvent,
      }
      if (link !== undefined) {
        const linkOptions = auto
          ? {
              ...requestOptions,
              onEvent: (event: import('sigil').RequestEvent) => {
                if (event.stream === 'shell_started') shell.started(event.id)
                else options.onEvent?.(event)
              },
            }
          : requestOptions
        if (submission === undefined) return link.request<Result>(method, wire, linkOptions)
        return (async () => {
          try {
            return await link.request<Result>(
              method,
              { ...recordOf(wire), result_submission: submission.id },
              linkOptions,
            )
          } catch (error) {
            mayRecoverShell = isSigilError(error) && error.delivery === 'sent'
            throw error
          } finally {
            submission.finish(mayRecoverShell)
          }
        })()
      }
      return this.#inner.request<Result>(node, method, wire, requestOptions)
    }
    let result: Result
    try {
      result =
        shell === undefined
          ? await request(programFields ?? params, budget)
          : await shell.transmit(budget, (deadlineMs, fields) =>
              request(
                fields === undefined
                  ? (programFields ?? params)
                  : { ...(programFields ?? input), ...fields },
                deadlineMs,
              ),
            )
    } catch (error) {
      if (!isSigilError(error)) throw error
      // The node's own code is the repair the model needs; the prefix says which
      // machine answered, which a multi-node conversation cannot infer.
      const inspection = name === undefined ? 'node_info' : 'ws_stat'
      const hint = mayRecoverShell
        ? ` To look for interrupted output, run ${inspection} on the original target, then read { target: "result", path: "." }. Do not repeat the command.`
        : ''
      throw new SigilError(error.code, `${node}: ${error.message}${hint}`, {
        cause: error,
        data: error.data,
        ...(error.delivery === undefined ? {} : { delivery: error.delivery }),
      })
    }
    if (method === METHOD_WORKSPACE_OPEN && nodeId !== '' && isWorkspaceInfo(result)) {
      this.#opened = {
        node_id: nodeId,
        workspace: result.name,
        ...(result.registration === undefined ? {} : { registration: result.registration }),
      }
    }
    if (
      (options.mirror ?? true) &&
      nodeId !== '' &&
      nodeId === this.#identity(node) &&
      (this.#catalog.current(node, fence) ||
        (method === METHOD_WORKSPACE_OPEN &&
          isWorkspaceInfo(result) &&
          (name === undefined || !fence.present) &&
          !this.#catalog.fence(node, result.name).present))
    ) {
      this.#mirror(node, nodeId, method, params, result)
    }
    return result
  }

  /** Keep the alias mirror aligned with whatever a `workspace.*` answer said. */
  #mirror(node: string, nodeId: string, method: string, params: unknown, result: unknown): void {
    if (method === METHOD_WORKSPACE_LIST) {
      const rows = recordOf(result)?.workspaces
      this.#catalog.replace(node, nodeId, Array.isArray(rows) ? rows.filter(isWorkspaceInfo) : [])
      return
    }
    if (method === METHOD_WORKSPACE_CLOSE) {
      const name = recordOf(params)?.name
      if (typeof name === 'string')
        this.#catalog.remove(
          node,
          name,
          nodeId,
          isWorkspaceInfo(result) ? result.registration : undefined,
        )
      return
    }
    if (
      method === METHOD_WORKSPACE_OPEN ||
      method === METHOD_WORKSPACE_RELOAD ||
      method === METHOD_WORKSPACE_STATUS
    ) {
      if (isWorkspaceInfo(result)) this.#catalog.upsert(node, nodeId, result)
    }
  }
}
