import { describeError } from 'sigil'

import { CONTRACTS } from '#arcanist/contracts/catalog'
import { isAbsolutePath } from '#arcanist/domain/path'
import { evaluateTarget } from '#arcanist/domain/permissions'
import { OPERATIONS } from '#arcanist/operations/index'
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
import { createContractTools } from '#arcanist/tools/registry'
import { ANONYMOUS_AGENT_ID } from '#arcanist/tools/spec'

import type { Json } from '#arcanist/domain/errors'
import type { Scope } from '#arcanist/domain/scope'
import type { ObservationStore } from '#arcanist/ports/types'
import type { RpcPort } from '#arcanist/ports/types'
import type { AdviceDocumentSync, AdviceOffer } from '#arcanist/runtime/advice'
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

/** One file below a workspace root, with the node's own path spelling preserved. */
function workspaceRelativePath(root: string, candidate: string): string | undefined {
  if (root.length === 0) return undefined
  const windows = /^[A-Za-z]:[\\/]/u.test(root) || root.startsWith('\\\\')
  const prefixes = windows
    ? root.endsWith('/') || root.endsWith('\\')
      ? [root]
      : [`${root}/`, `${root}\\`]
    : [root.endsWith('/') ? root : `${root}/`]
  const prefix = prefixes.find((item) => candidate.startsWith(item))
  if (prefix === undefined || candidate.length === prefix.length) return undefined
  return candidate.slice(prefix.length)
}

/**
 * The document versions one mutation queued for language servers.
 *
 * The node's own answer is the receipt: it already named every server it handed
 * the new document to, and the version each will see. That answer is the only
 * honest source for "this mutation's diagnostics" — a fresh read observes
 * whatever the file is now, and asking a server for its latest version mixes a
 * later write into this one's advice. A result without receipts yields no field
 * at all, which is the same answer as "no server matched this document".
 * @param value - the mutation's own result body.
 * @returns the receipts to carry, or nothing when the node named none.
 */
function documentSyncsOf(value: Json): { lsp?: readonly AdviceDocumentSync[] } {
  const receipts = recordOf(value)?.['lsp']
  if (!Array.isArray(receipts)) return {}
  const syncs: AdviceDocumentSync[] = []
  for (const receipt of receipts) {
    const record = recordOf(receipt)
    const server = record?.['server']
    const version = record?.['version']
    if (typeof server !== 'string' || server.length === 0) continue
    if (typeof version !== 'number' || !Number.isSafeInteger(version) || version < 0) continue
    syncs.push({ server, version })
  }
  return syncs.length === 0 ? {} : { lsp: syncs }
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
  bindings: Bindings,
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
  const report = (tool: 'write' | 'edit', scope: Scope, requestPath: string, value: Json): void => {
    const path = resultPathOf(value)
    const named = recordOf(value)?.['workspace']
    const workspace = typeof named === 'string' && named.length > 0 ? named : scope.workspace
    if (path === undefined || workspace === undefined) return
    // A workspace-relative mutation already has the exact path spelling the
    // node accepted. An absolute-path mutation needs the root of the workspace
    // the node actually named, never a fresh deepest-root attribution.
    const root = scope.workspace === workspace ? scope.root : undefined
    const workspacePath =
      scope.workspace === workspace && !isAbsolutePath(requestPath)
        ? requestPath
        : workspaceRelativePath(root ?? bindings.root(scope.node, workspace), path)
    advise({
      tool,
      node: scope.node,
      nodeId: nodeIdentity(ports, scope.node),
      workspace,
      path,
      ...(workspacePath === undefined ? {} : { workspacePath }),
      trigger: 'mutation',
      // The mutation's own receipts travel with the fact: they are the version
      // the node queued, so advice about this write is never about a later one.
      ...documentSyncsOf(value),
    })
  }
  return {
    ...inner,
    async write(scope, path, content) {
      const outcome = await inner.write(scope, path, content)
      report('write', scope, path, outcome.value)
      return outcome
    },
    async edit(scope, path, op) {
      const outcome = await inner.edit(scope, path, op)
      report('edit', scope, path, outcome.value)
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
    async open(node, path, name, options) {
      const outcome = await inner.open(node, path, name, options)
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
 * One instance per process owns access, the read observations, and
 * the workspace mirror; only the RPC face and the alias table are per call,
 * because only they carry a signal and an Agent label.
 */
export function createArcanist(ports: RuntimePorts, options: ArcanistOptions = {}): Arcanist {
  const observations = new MemoryObservationStore()
  const catalog = new WorkspaceCatalog()
  const targetStages = createTargetStages(catalog)
  const toolSpecs = createContractTools(
    CONTRACTS.filter((contract) => contract.adapter !== 'subagent.start'),
    targetStages,
    OPERATIONS,
  )
  const chains = new NodeChains()
  const fanout = options.fanout ?? DEFAULT_FANOUT
  const identity = (node: string): string => nodeIdentity(ports, node)

  const contextFor: ContextFor = (call) => {
    const rpc = new MirroringRpc(ports.rpc, catalog, call, identity, options.deadlines)
    const bindings = new Bindings(ports.registry, catalog, rpc, chains)
    // An anonymous call has no conversation to advise, and a deployment that
    // mounted no provider has nothing to advise: both record nothing, so the
    // sources keep the exact shape they had before the seam existed.
    const access = ports.access.get(call.agentId)
    const provider = call.agentId === ANONYMOUS_AGENT_ID ? undefined : ports.advice
    const offers: AdviceOffer[] = []
    const record =
      provider === undefined
        ? undefined
        : (offer: AdviceOffer): void => {
            // An open via node: can bind an alias this Agent may not address.
            if (
              offer.trigger === 'open' &&
              (!access ||
                evaluateTarget(
                  access.permissions,
                  { kind: 'workspace', workspace: offer.workspace },
                  offer.node,
                ) !== 'allow')
            )
              return
            offers.push(offer)
          }
    const runtime = {
      nodeId: (alias: string) => ports.registry.nodeId(alias),
      bindings,
      node: nodeSource(ports.registry),
      workspace: workspacePort(rpc, bindings, ports, call, record),
      fs: fsPort(rpc, bindings, ports, observations, call, record),
      mcp: mcpPort(rpc, bindings, fanout, ports.hostMcp),
      lsp: lspPort(rpc, bindings, fanout),
      global: globalSource(ports.global),
      results: resultSource(rpc, call.agentId, ports.hostResults),
      shell: shellSource(rpc),
      job: jobSource(rpc),
      wait: ports.wait,
      metrics: ports.metrics,
    }
    return {
      ...call,
      ...runtime,
      access,
      setDefaultTarget: (target) => ports.access.setDefaultTarget(call.agentId, target),
      ...(provider === undefined ? {} : { advice: { provider, offers } }),
    }
  }

  return {
    access: ports.access,
    targetStages,
    observations,
    toolSpecs,
    contextFor,
    forgetNodeId: (nodeId) => catalog.clearNodeId(nodeId),
    forgetWorkspace: (nodeId, name) => catalog.removeByIdentity(nodeId, name),
    locateWorkspace: (name, expectedNodeId) => catalog.locate(name, expectedNodeId),
  }
}
