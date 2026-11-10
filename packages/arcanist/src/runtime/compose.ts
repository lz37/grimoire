/**
 * Build the runtime every Arcanist tool runs on.
 *
 * One instance per process owns the anchor table, the read observations, and
 * the workspace mirror; only the RPC face and the alias table are per call,
 * because only they carry a signal and an Agent label.
 */
import { MemoryAnchorStore } from '#arcanist/domain/anchor'
import type { Json } from '#arcanist/domain/errors'
import { MemoryObservationStore } from '#arcanist/ports/types'
import type { ObservationStore } from '#arcanist/ports/types'
import { fsSource } from '#arcanist/sources/fs'
import { globalSource } from '#arcanist/sources/global'
import { jobSource } from '#arcanist/sources/job'
import { nodeSource } from '#arcanist/sources/node'
import { resultSource } from '#arcanist/sources/result'
import { shellSource } from '#arcanist/sources/shell'
import { workspaceSource } from '#arcanist/sources/workspace'
import type { FsSource, WorkspaceSource } from '#arcanist/sources/types'
import { Bindings, NodeChains, WorkspaceCatalog } from '#arcanist/runtime/bindings'
import { DEFAULT_FANOUT, lspPort, mcpPort } from '#arcanist/runtime/fanout'
import { MirroringRpc } from '#arcanist/runtime/rpc'
import type { Arcanist, ArcanistOptions, ContextFor, RuntimePorts } from '#arcanist/runtime/types'
import type { RpcPort } from '#arcanist/ports/types'
import { describeError } from 'sigil'
import { ANONYMOUS_AGENT_ID, type CallContext } from '#arcanist/tools/spec'

/** A record view of a JSON value, for the fields a projection reads. */
function recordOf(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

/** The result path a successful mutation reported, when it named one. */
function resultPathOf(value: Json): string | undefined {
  const path = recordOf(value)?.['path']
  return typeof path === 'string' ? path : undefined
}

/**
 * The filesystem source plus the mutation fact a successful write or edit owes.
 *
 * The observer is optional and synchronous by contract: a tool never waits for
 * a listener, and a listener cannot turn a successful mutation into a failure.
 */
function fsPort(
  rpc: RpcPort,
  ports: RuntimePorts,
  observations: ObservationStore,
  call: CallContext,
): FsSource {
  const inner = fsSource(rpc, ports.image, observations, call)
  const observer = call.agentId === ANONYMOUS_AGENT_ID ? undefined : ports.observer
  if (observer === undefined) return inner
  const agentId = call.agentId
  const report = (node: string, workspace: string | undefined, value: Json): void => {
    const resultPath = resultPathOf(value)
    if (workspace === undefined || resultPath === undefined) return
    observer.mutationSucceeded({ agentId, node, workspace, resultPath })
  }
  return {
    ...inner,
    async write(scope, path, content) {
      const outcome = await inner.write(scope, path, content)
      report(scope.node, scope.workspace, outcome.value)
      return outcome
    },
    async edit(scope, path, op) {
      const outcome = await inner.edit(scope, path, op)
      report(scope.node, scope.workspace, outcome.value)
      return outcome
    },
  }
}

/**
 * The workspace source plus the two facts and one projection a lifecycle owes.
 *
 * An open reports the registered workspace to the observer and appends this
 * Agent's context push, in that order, from one answer. A close ends the open
 * generation. Neither reaction can fail the call.
 */
function workspacePort(
  rpc: RpcPort,
  bindings: Bindings,
  ports: RuntimePorts,
  call: CallContext,
): WorkspaceSource {
  const inner = workspaceSource(rpc, bindings)
  const observer = ports.observer
  const agentId = call.agentId === ANONYMOUS_AGENT_ID ? undefined : call.agentId
  const push = agentId === undefined ? undefined : ports.push
  if (observer === undefined && push === undefined) return inner
  return {
    ...inner,
    async open(node, path, name) {
      const outcome = await inner.open(node, path, name)
      const opened = recordOf(outcome.value)
      const workspace = typeof opened?.name === 'string' ? opened.name : undefined
      if (workspace === undefined) return outcome
      if (agentId !== undefined && observer !== undefined) {
        observer.workspaceOpened({
          agentId,
          node,
          workspace,
          root: typeof opened?.path === 'string' ? opened.path : '',
        })
      }
      if (agentId === undefined || push === undefined) return outcome
      let block: string | undefined
      try {
        block = await push.deliver({ agentId, node, workspace, signal: call.signal })
      } catch (error) {
        block = `[context push] unavailable — ${describeError(error)}`
      }
      if (block === undefined) return outcome
      return {
        ...outcome,
        parts: [...(outcome.parts ?? []), { type: 'text' as const, text: block }],
      }
    },
    async close(node, name) {
      const outcome = await inner.close(node, name)
      observer?.workspaceClosed(node, name)
      return outcome
    },
  }
}

/** Build the process-wide core. */
export function createArcanist(ports: RuntimePorts, options: ArcanistOptions = {}): Arcanist {
  const anchors = new MemoryAnchorStore()
  const observations = new MemoryObservationStore()
  const catalog = new WorkspaceCatalog()
  const chains = new NodeChains()
  const fanout = options.fanout ?? DEFAULT_FANOUT
  const identity = (node: string): string => ports.registry.nodeId(node) ?? ''

  const contextFor: ContextFor = (call) => {
    const rpc = new MirroringRpc(ports.rpc, catalog, call, identity, options.deadlines)
    const bindings = new Bindings(ports.registry, catalog, rpc, chains)
    const runtime = {
      anchors,
      bindings,
      node: nodeSource(ports.registry),
      workspace: workspacePort(rpc, bindings, ports, call),
      fs: fsPort(rpc, ports, observations, call),
      mcp: mcpPort(rpc, bindings, fanout),
      lsp: lspPort(rpc, bindings, fanout),
      global: globalSource(ports.global),
      results: resultSource(ports.results),
      shell: shellSource(rpc),
      job: jobSource(rpc),
      metrics: ports.metrics,
    }
    return { ...call, ...runtime, anchor: anchors.get(call.agentId) }
  }

  return {
    anchors,
    observations,
    contextFor,
    forgetNodeId: (nodeId) => catalog.clearNodeId(nodeId),
  }
}
