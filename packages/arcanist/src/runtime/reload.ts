import {
  CAPABILITY_SCOPED_RELOAD,
  METHOD_RELOAD_COMMIT,
  METHOD_RELOAD_PREVIEW,
  REASON_RELOAD_IN_PROGRESS,
} from 'sigil'

import { CoreError } from '#arcanist/domain/errors'
import { isJson } from '#arcanist/domain/json'
import { formatTarget } from '#arcanist/domain/target'
import { deadlineFor } from '#arcanist/runtime/deadlines'

import type { ReloadCommitResult, ReloadPreviewParams, ReloadPreviewResult } from 'sigil'

import type { Json } from '#arcanist/domain/errors'
import type { ReloadInput } from '#arcanist/operations/reload'
import type { WorkspaceCatalog } from '#arcanist/runtime/bindings'
import type { Dispatch } from '#arcanist/runtime/dispatch'
import type { RuntimePorts } from '#arcanist/runtime/types'
import type { CallContext } from '#arcanist/tools/spec'

export interface ReloadOperation {
  /** Final outcome, including accepted work that outlived the caller's wait. */
  readonly completion: Promise<ReloadResult>
  /**
   * Wait for the caller's budget only. Expiry rejects with `reload_in_progress`
   * while `completion` keeps observing the accepted operation.
   */
  wait(signal: AbortSignal | undefined, timeout: number): Promise<ReloadResult>
}

export interface ReloadRoute {
  preview(signal: AbortSignal, timeout: number): Promise<ReloadPreviewResult>
  commit(revision: string, signal: AbortSignal, timeout: number, admit: () => void): ReloadOperation
}

export type ReloadResult = Omit<ReloadCommitResult, 'outcomes'> & {
  outcomes: readonly {
    component: string
    server?: string
    status: string
    action?: string
    error?: { code: string; message: string; data?: unknown }
  }[]
}

/** Model-facing reload summary, without internal identities or revisions. */
export interface ReloadReport {
  readonly value: {
    readonly target: string
    readonly status: string
    readonly outcomes: Json[]
  }
  readonly text: string
}

/** Do not forward internal Agent ids, registration ids or revision tokens. */
export function reloadResult(input: ReloadInput, result: ReloadResult): ReloadReport {
  const target = formatTarget(input.target)
  const overallStatus = result.outcomes.some((row) => row.status === 'failed')
    ? 'partial'
    : 'completed'
  const lines: string[] = []
  const outcomes = result.outcomes.map(({ component, server, status, error, action }): Json => {
    const row: Record<string, Json> = { component, status }
    if (server !== undefined) row.server = server
    if (action) row.action = action
    if (error)
      row.error = {
        code: error.code,
        message: error.message,
        ...(isJson(error.data) ? { data: error.data } : {}),
      }
    const state = status === 'restarted' ? 'running' : status
    const name = (server ?? component).replace(/[\r\n]/gu, ' ')
    lines.push(
      `${name}: ${action ? `${action} ` : ''}${state}${error ? ` (${error.code}: ${error.message})` : ''}`,
    )
    return row
  })
  return {
    value: { target, status: overallStatus, outcomes },
    text: [`reload ${target}: ${overallStatus}`, ...lines].join('\n'),
  }
}

function stale(): never {
  throw new CoreError('precondition_failed', 'Reload target or deployment has changed', {
    reason: 'reload_stale',
  })
}

/** Bound the follow-through RPC independently of the caller's wait expiry. */
function waitForCompletion<Result>(
  completion: Promise<Result>,
  signal: AbortSignal | undefined,
  timeout: number,
): Promise<Result> {
  const { promise, resolve, reject } = Promise.withResolvers<Result>()
  let settled = false
  let timer: NodeJS.Timeout | undefined
  const finish = (settle: () => void) => {
    if (settled) return
    settled = true
    clearTimeout(timer)
    signal?.removeEventListener('abort', onAbort)
    settle()
  }
  const onAbort = () => {
    finish(() =>
      reject(
        new CoreError('cancelled', 'reload wait was cancelled; accepted work continues', {
          reason: REASON_RELOAD_IN_PROGRESS,
        }),
      ),
    )
  }
  timer = setTimeout(
    () =>
      finish(() =>
        reject(
          new CoreError('timeout', `reload wait of ${timeout} ms expired`, {
            reason: REASON_RELOAD_IN_PROGRESS,
          }),
        ),
      ),
    Math.max(1, timeout),
  )
  if (signal?.aborted === true) onAbort()
  else signal?.addEventListener('abort', onAbort, { once: true })
  completion.then(
    (result) => finish(() => resolve(result)),
    (error: unknown) => finish(() => reject(error)),
  )
  return promise
}

/** Capture the physical link and WS registration now, not at the eventual vote. */
export function routeFor(
  ports: RuntimePorts,
  catalog: WorkspaceCatalog,
  dispatch: Dispatch,
  { agentId }: CallContext,
  { target, component, server }: ReloadInput,
): ReloadRoute {
  dispatch.check()
  if (target.kind === 'global') {
    const host = ports.hostMcp
    if (!host?.previewReload)
      throw new CoreError('mcp_unavailable', 'Global MCP reload is not available')
    const preview = host.previewReload.bind(host)
    return {
      preview: (signal, timeout) => preview(agentId, server, { signal, timeout }),
      commit(revision, signal, timeout, admit) {
        const completion = host
          .reload(server, {
            timeout,
            consent: { agent: agentId, revision, admit, signal },
          })
          .then((rows) => ({
            affected: [],
            notify_agents: [],
            outcomes: rows.map(({ action, status, server: name, error }) => ({
              component: 'mcp',
              server: name,
              action,
              error,
              status: status === 'running' ? 'restarted' : status === 'closed' ? 'stopped' : status,
            })),
          }))
        return { completion, wait: () => completion }
      },
    }
  }
  const { node } = target
  const binding = dispatch.binding(node)
  if (!binding) stale()
  const nodeId = binding.node_id
  const link = ports.shellLink?.(nodeId)
  if (!link) throw new CoreError('node_offline', `Node ${node} is offline`)
  if (!link.supports(CAPABILITY_SCOPED_RELOAD)) {
    throw new CoreError('precondition_failed', 'This node does not support scoped reload', {
      reason: 'reload_unsupported',
    })
  }
  const fence = target.kind === 'workspace' ? catalog.fence(node, target.workspace) : undefined
  if (fence && (!fence.registration || fence.registration !== binding.registration)) stale()
  const params: ReloadPreviewParams = { workspace: fence?.name, component, server }
  const check = () => {
    if (
      ports.registry.nodeId(node) !== nodeId ||
      ports.shellLink?.(nodeId) !== link ||
      link.lifetime.aborted ||
      (fence && !catalog.current(node, fence))
    )
      stale()
  }
  return {
    async preview(signal, timeout) {
      check()
      const snapshot = await link.request<ReloadPreviewResult>(METHOD_RELOAD_PREVIEW, params, {
        agent: agentId,
        signal,
        binding,
        deadlineMs: timeout,
      })
      check()
      return snapshot
    },
    commit(revision, _signal, timeout, admit) {
      check()
      admit()
      const completion = link
        .request<ReloadCommitResult>(
          METHOD_RELOAD_COMMIT,
          { ...params, revision, timeout_ms: timeout },
          { agent: agentId, binding, deadlineMs: deadlineFor(METHOD_RELOAD_COMMIT) },
        )
        .then((result) => {
          if (fence?.path && fence.name && result.registration_id) {
            catalog.upsert(
              node,
              nodeId,
              { name: fence.name, path: fence.path, registration: result.registration_id },
              fence,
            )
          }
          return result
        })
      return {
        completion,
        wait: (signal, waitTimeout) => waitForCompletion(completion, signal, waitTimeout),
      }
    },
  }
}
