/**
 * The per-call RPC face: deadlines, cancellation, failure labels, and the
 * workspace mirror.
 *
 * The transport below this wrapper only routes and sends. Everything a core
 * caller needs — the method budget, the Agent label, the node prefix on a
 * failure, and the alias mirror that a successful workspace answer updates — is
 * decided here, exactly once for every source.
 */
import type { RpcPort } from '#arcanist/ports/types'
import type { WorkspaceCatalog } from '#arcanist/runtime/bindings'
import { deadlineFor } from '#arcanist/runtime/deadlines'
import type { CallContext } from '#arcanist/tools/spec'
import {
  SigilError,
  isSigilError,
  METHOD_WORKSPACE_CLOSE,
  METHOD_WORKSPACE_LIST,
  METHOD_WORKSPACE_OPEN,
  METHOD_WORKSPACE_RELOAD,
  METHOD_WORKSPACE_STATUS,
} from 'sigil'
import type { WorkspaceInfo } from 'sigil'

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

/** The transport plus the two facts every request carries from its call. */
export class MirroringRpc implements RpcPort {
  readonly #inner: RpcPort
  readonly #catalog: WorkspaceCatalog
  readonly #call: CallContext
  readonly #identity: (node: string) => string
  readonly #deadlines: Readonly<Record<string, number>> | undefined

  constructor(
    inner: RpcPort,
    catalog: WorkspaceCatalog,
    call: CallContext,
    identity: (node: string) => string,
    deadlines?: Readonly<Record<string, number>>,
  ) {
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
    } = {},
  ): Promise<Result> {
    let result: Result
    try {
      result = await this.#inner.request<Result>(node, method, params, {
        deadlineMs: deadlineFor(method, this.#deadlines, options.deadlineMs),
        signal: options.signal ?? this.#call.signal,
        agent: options.agent ?? this.#call.agentId,
        ...(options.onEvent === undefined ? {} : { onEvent: options.onEvent }),
      })
    } catch (error) {
      if (!isSigilError(error)) throw error
      // The node's own code is the repair the model needs; the prefix says which
      // machine answered, which a multi-node conversation cannot infer.
      throw new SigilError(error.code, `${node}: ${error.message}`, {
        cause: error,
        data: error.data,
      })
    }
    if (options.mirror ?? true) this.#mirror(node, method, params, result)
    return result
  }

  /** Keep the alias mirror aligned with whatever a `workspace.*` answer said. */
  #mirror(node: string, method: string, params: unknown, result: unknown): void {
    const nodeId = this.#identity(node)
    if (nodeId === '') return
    if (method === METHOD_WORKSPACE_LIST) {
      const rows = recordOf(result)?.workspaces
      this.#catalog.replace(node, nodeId, Array.isArray(rows) ? rows.filter(isWorkspaceInfo) : [])
      return
    }
    if (method === METHOD_WORKSPACE_CLOSE) {
      const name = recordOf(params)?.name
      if (typeof name === 'string') this.#catalog.remove(node, name)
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
