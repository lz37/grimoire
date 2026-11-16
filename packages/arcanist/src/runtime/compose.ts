import { describeError } from 'sigil'

import { MemoryAnchorStore } from '#arcanist/domain/anchor'
import { MemoryObservationStore } from '#arcanist/ports/types'
import { Bindings, NodeChains, WorkspaceCatalog } from '#arcanist/runtime/bindings'
import { DEFAULT_FANOUT, lspPort, mcpPort } from '#arcanist/runtime/fanout'
import { MirroringRpc } from '#arcanist/runtime/rpc'
import { createTargetStages } from '#arcanist/runtime/target-stages'
import { fsSource } from '#arcanist/sources/fs'
import { globalSource } from '#arcanist/sources/global'
import { jobSource } from '#arcanist/sources/job'
import { nodeSource } from '#arcanist/sources/node'
import { resultSource } from '#arcanist/sources/result'
import { shellSource } from '#arcanist/sources/shell'
import { workspaceSource } from '#arcanist/sources/workspace'
import { ANONYMOUS_AGENT_ID } from '#arcanist/tools/spec'

import type { Json } from '#arcanist/domain/errors'
import type { ObservationStore } from '#arcanist/ports/types'
import type { RpcPort } from '#arcanist/ports/types'
import type { AdviceOffer } from '#arcanist/runtime/advice'
import type { Arcanist, ArcanistOptions, ContextFor, RuntimePorts } from '#arcanist/runtime/types'
import type { FsSource, WorkspaceSource } from '#arcanist/sources/types'
import type { CallContext } from '#arcanist/tools/spec'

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
 * The stable identity behind one registry alias.
 *
 * Advice is filed under the identity, not the alias: a node that came back after
 * a reinstall kept its name and lost everything the previous machine was told.
 * @param ports - the ports holding the registry projection.
 * @param node - registry alias the call addressed.
 * @returns the identity, or the empty string when the alias is not online.
 */
function nodeIdentity(ports: RuntimePorts, node: string): string {
  return ports.registry.nodeId(node) ?? ''
}

/** Where a successful call records what an advice provider may act on. */
type AdviceRecorder = (offer: AdviceOffer) => void

/**
 * The filesystem source plus the mutation fact a successful write or edit owes.
 *
 * The provider is not consulted here: the call only records that a file changed,
 * on which node identity and in which workspace, and the adapter collects the
 * advice at the result exit. A recorder that is absent — no provider mounted, or
 * a call outside any Agent — leaves the source exactly as it was.
 */
function fsPort(
  rpc: RpcPort,
  ports: RuntimePorts,
  observations: ObservationStore,
  call: CallContext,
  record: AdviceRecorder | undefined,
): FsSource {
  const inner = fsSource(rpc, ports.image, observations, call)
  if (record === undefined) return inner
  const advise = record
  /**
   * Report one mutation the node associated with a workspace.
   *
   * The workspace is the node's own answer when it named one, so a write by
   * absolute path is advice about the same workspace a workspace-bound write
   * would be; the scope is the fallback for a node that omits the field.
   */
  const report = (
    tool: 'write' | 'edit',
    node: string,
    scoped: string | undefined,
    value: Json,
  ): void => {
    const path = resultPathOf(value)
    const named = recordOf(value)?.['workspace']
    const workspace = typeof named === 'string' && named.length > 0 ? named : scoped
    if (path === undefined || workspace === undefined) return
    advise({ tool, node, nodeId: nodeIdentity(ports, node), workspace, path, trigger: 'mutation' })
  }
  return {
    ...inner,
    async write(scope, path, content) {
      const outcome = await inner.write(scope, path, content)
      report('write', scope.node, scope.workspace, outcome.value)
      return outcome
    },
    async edit(scope, path, op) {
      const outcome = await inner.edit(scope, path, op)
      report('edit', scope.node, scope.workspace, outcome.value)
      return outcome
    },
  }
}

/**
 * The workspace source plus the fact and one projection a lifecycle owes.
 *
 * An open records the registered workspace for the advice provider and appends
 * this Agent's context push, in that order, from one answer. Neither reaction can
 * fail the call, and neither sees what the other produced.
 */
function workspacePort(
  rpc: RpcPort,
  bindings: Bindings,
  ports: RuntimePorts,
  call: CallContext,
  record: AdviceRecorder | undefined,
): WorkspaceSource {
  const inner = workspaceSource(rpc, bindings)
  const agentId = call.agentId === ANONYMOUS_AGENT_ID ? undefined : call.agentId
  const push = agentId === undefined ? undefined : ports.push
  if (record === undefined && push === undefined) return inner
  return {
    ...inner,
    async open(node, path, name, enforceUniqueName) {
      const outcome = await inner.open(node, path, name, enforceUniqueName)
      const opened = recordOf(outcome.value)
      const workspace = typeof opened?.name === 'string' ? opened.name : undefined
      if (workspace === undefined) return outcome
      record?.({
        tool: 'workspace',
        node,
        nodeId: nodeIdentity(ports, node),
        workspace,
        trigger: 'open',
      })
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
  }
}

/**
 * Build the runtime every Arcanist tool runs on.
 *
 * One instance per process owns the anchor table, the read observations, and
 * the workspace mirror; only the RPC face and the alias table are per call,
 * because only they carry a signal and an Agent label.
 */
export function createArcanist(ports: RuntimePorts, options: ArcanistOptions = {}): Arcanist {
  const anchors = new MemoryAnchorStore()
  const observations = new MemoryObservationStore()
  const catalog = new WorkspaceCatalog()
  const targetStages = createTargetStages(catalog)
  const chains = new NodeChains()
  const fanout = options.fanout ?? DEFAULT_FANOUT
  const identity = (node: string): string => nodeIdentity(ports, node)

  const contextFor: ContextFor = (call) => {
    const rpc = new MirroringRpc(ports.rpc, catalog, call, identity, options.deadlines)
    const bindings = new Bindings(ports.registry, catalog, rpc, chains)
    // An anonymous call has no conversation to advise, and a deployment that
    // mounted no provider has nothing to advise: both record nothing, so the
    // sources keep the exact shape they had before the seam existed.
    const provider = call.agentId === ANONYMOUS_AGENT_ID ? undefined : ports.advice
    const offers: AdviceOffer[] = []
    const record =
      provider === undefined
        ? undefined
        : (offer: AdviceOffer): void => {
            offers.push(offer)
          }
    const runtime = {
      anchors,
      bindings,
      node: nodeSource(ports.registry),
      workspace: workspacePort(rpc, bindings, ports, call, record),
      fs: fsPort(rpc, ports, observations, call, record),
      mcp: mcpPort(rpc, bindings, fanout),
      lsp: lspPort(rpc, bindings, fanout),
      global: globalSource(ports.global),
      results: resultSource(rpc),
      shell: shellSource(rpc),
      job: jobSource(rpc),
      metrics: ports.metrics,
    }
    return {
      ...call,
      ...runtime,
      anchor: anchors.get(call.agentId),
      access: ports.access.get(call.agentId),
      setDefaultTarget: (target) => ports.access.setDefaultTarget(call.agentId, target),
      ...(provider === undefined ? {} : { advice: { provider, offers } }),
    }
  }

  return {
    anchors,
    access: ports.access,
    targetStages,
    observations,
    contextFor,
    forgetNodeId: (nodeId) => catalog.clearNodeId(nodeId),
  }
}
