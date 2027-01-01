import { describeError } from 'sigil'

import { CONTRACTS } from '#arcanist/contracts/catalog'
import { requireAgentAccess } from '#arcanist/domain/access'
import { CoreError } from '#arcanist/domain/errors'
import { isRecord } from '#arcanist/domain/json'
import { isAbsolutePath } from '#arcanist/domain/path'
import { evaluateTarget } from '#arcanist/domain/permissions'
import { OPERATIONS } from '#arcanist/operations/index'
import { MemoryObservationStore } from '#arcanist/ports/types'
import { programFs } from '#arcanist/program/context'
import { prepareTransfer } from '#arcanist/runtime/arcanegate'
import { Bindings, NodeChains, WorkspaceCatalog } from '#arcanist/runtime/bindings'
import { Dispatch } from '#arcanist/runtime/dispatch'
import { DEFAULT_FANOUT, lspPort, mcpPort } from '#arcanist/runtime/fanout'
import { checkMemory, memoryTargets } from '#arcanist/runtime/memory'
import { Presentations } from '#arcanist/runtime/present'
import { ResultIndex } from '#arcanist/runtime/result-index'
import { MirroringRpc } from '#arcanist/runtime/rpc'
import { Sending } from '#arcanist/runtime/sending'
import { ShellSessions } from '#arcanist/runtime/shell-sessions'
import { createTargetStages } from '#arcanist/runtime/target-stages'
import { runTransfer } from '#arcanist/runtime/transfer-job'
import { UnseenServant } from '#arcanist/runtime/unseen-servant'
import { fsSource } from '#arcanist/sources/fs'
import { globalSource } from '#arcanist/sources/global'
import { jobSource } from '#arcanist/sources/job'
import { nodeSource } from '#arcanist/sources/node'
import { placeTarget, resultSource } from '#arcanist/sources/result'
import { shellSource } from '#arcanist/sources/shell'
import { workspaceSource } from '#arcanist/sources/workspace'
import { programBytes } from '#arcanist/tools/produced'
import { createContractTools } from '#arcanist/tools/registry'
import { ANONYMOUS_AGENT_ID } from '#arcanist/tools/spec'

import type { Json } from '#arcanist/domain/errors'
import type { Scope } from '#arcanist/domain/scope'
import type { ResolvedTarget } from '#arcanist/domain/target'
import type { TransferInput } from '#arcanist/operations/arcanegate'
import type { CodeModeInput } from '#arcanist/operations/code-mode'
import type { ObservationStore, RpcPort } from '#arcanist/ports/types'
import type { AdviceDocumentSync, AdviceOffer } from '#arcanist/runtime/advice'
import type { Arcanist, ArcanistOptions, ContextFor, RuntimePorts } from '#arcanist/runtime/types'
import type { RegisterResult } from '#arcanist/sources/result'
import type { FsSource, WorkspaceSource } from '#arcanist/sources/types'
import type { CallContext } from '#arcanist/tools/spec'

/** A record view of a JSON value, for the fields a projection reads. */
function recordOf(value: unknown): Record<string, unknown> | undefined {
  return isRecord(value) ? value : undefined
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
  dispatch: Dispatch,
): FsSource {
  const inner = fsSource(
    rpc,
    {
      read: (scope, path, options) =>
        ports.image.read(scope, path, { ...options, binding: dispatch.binding(scope.node) }),
    },
    observations,
    call,
    { origin: () => dispatch.origin },
  )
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
      nodeId: dispatch.origin?.nodeId ?? nodeIdentity(ports, scope.node),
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
  rpc: MirroringRpc,
  bindings: Bindings,
  ports: RuntimePorts,
  call: CallContext,
  record: AdviceRecorder | undefined,
  dispatch: Dispatch,
): WorkspaceSource {
  const inner = workspaceSource(rpc, bindings)
  const agentId = call.agentId === ANONYMOUS_AGENT_ID ? undefined : call.agentId
  const push = agentId === undefined ? undefined : ports.push
  const observeMemory = agentId !== undefined && ports.memory?.opened !== undefined
  const { onWorkspaceOpen } = call
  if (record === undefined && push === undefined && !observeMemory && !onWorkspaceOpen) return inner
  return {
    ...inner,
    async open(node, path, name, options) {
      const outcome = await inner.open(node, path, name, options)
      const opened = recordOf(outcome.value)
      const workspace = typeof opened?.name === 'string' ? opened.name : undefined
      if (workspace === undefined) return outcome
      const binding = rpc.openedBinding(workspace)
      if (
        onWorkspaceOpen &&
        binding?.registration !== undefined &&
        typeof opened?.path === 'string'
      ) {
        onWorkspaceOpen({
          node,
          nodeId: binding.node_id,
          workspace,
          root: opened.path,
          registration: binding.registration,
        })
      }
      if (binding !== undefined && binding.node_id !== nodeIdentity(ports, node)) return outcome
      if (
        observeMemory &&
        binding?.registration !== undefined &&
        typeof opened?.path === 'string'
      ) {
        dispatch.rememberWorkspaceOpen({
          target: { kind: 'workspace', node, workspace },
          nodeId: binding.node_id,
          root: opened.path,
          registration: binding.registration,
        })
      }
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
        const beforeSend = () => {
          dispatch.check()
          const current = ports.access.get(agentId)
          if (
            !current ||
            evaluateTarget(current.permissions, { kind: 'workspace', workspace }, node) !== 'allow'
          ) {
            throw new CoreError('target_required', 'workspace context is not authorized')
          }
        }
        beforeSend()
        block = await push.deliver({
          agentId,
          beforeSend,
          node,
          workspace,
          signal: call.signal,
          ...(binding === undefined ? {} : { binding }),
        })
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
  const presentations = new Presentations(ports, catalog)
  const results = new ResultIndex(ports, catalog)
  const targetStages = createTargetStages(catalog)
  const shells = new ShellSessions(ports.shellLink)
  const controller = new UnseenServant(ports.jobFinished, ports.publishOutput)
  const sending = new Sending(ports, catalog, (id) => controller.instance(id), shells)
  catalog.onRemoved(() => sending.revalidate())
  const toolSpecs = createContractTools(
    CONTRACTS.filter((contract) => !contract.adapter.startsWith('subagent.')),
    targetStages,
    OPERATIONS,
  )
  const chains = new NodeChains()
  const fanout = options.fanout ?? DEFAULT_FANOUT
  const identity = (node: string): string => nodeIdentity(ports, node)

  const contextFor: ContextFor = (context) => {
    const overall = context.program?.budget?.signal ?? context.bridge?.budget.signal
    const call =
      overall === undefined
        ? context
        : { ...context, signal: AbortSignal.any([context.signal, overall]) }
    const dispatch = new Dispatch(ports, catalog, call, results, shells.capture(call))
    const versions =
      programFs(call)?.observations ??
      call.bridge?.files?.observations ??
      (call.program === undefined && call.bridge === undefined
        ? observations
        : dispatch.observations(observations))
    const register: RegisterResult = (place, id, facts) => {
      const origin = dispatch.origin
      if (origin === undefined || origin.target !== placeTarget(place)) return undefined
      return results.register(call.agentId, origin, id, facts)
    }
    const rpc = new MirroringRpc(ports.rpc, catalog, call, identity, options.deadlines, dispatch)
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
    const openCommands = ports.shellCommands
    const runtime = {
      nodeId: (alias: string) => ports.registry.nodeId(alias),
      bindings,
      node: nodeSource(ports.registry),
      workspace: workspacePort(rpc, bindings, ports, call, record, dispatch),
      fs: fsPort(rpc, bindings, ports, versions, call, record, dispatch),
      mcp: mcpPort(
        rpc,
        bindings,
        fanout,
        ports.hostMcp?.forAgent?.(call.agentId) ?? ports.hostMcp,
        register,
      ),
      reload: sending.capture(call, dispatch),
      lsp: lspPort(rpc, bindings, fanout, register),
      global: globalSource(ports.global, call, versions),
      results: resultSource(rpc, call.agentId, results, ports.hostResults, call.program?.maxBytes),
      shell: shellSource(rpc, register, {
        open:
          openCommands &&
          ((scope, background) => {
            dispatch.check()
            const shell = dispatch.shell
            if (shell === undefined) return openCommands(call, scope, background)
            shell.check()
            return shell.prepare((signal) =>
              openCommands({ ...call, signal, execution: shell.execution }, scope, background),
            )
          }),
        reset: () => dispatch.shell?.reset,
        programBytes: call.program?.maxBytes,
      }),
      controllerJobs: controller.owner(call),
      hostTools: ports.hostTools,
      present: (target: ResolvedTarget | undefined, files: Json | undefined) =>
        presentations.declare(call, dispatch, target, files),
      codeMode:
        ports.codeMode &&
        ((input: CodeModeInput) => {
          const cap = ports.kernelTimeoutMs ?? 120_000
          return controller.run(
            call,
            'code_mode',
            input,
            Math.min(input.timeout_ms ?? cap, cap),
            (active) => ports.codeMode!(active, input),
          )
        }),
      transfer: (input: TransferInput) => {
        const prepared = prepareTransfer(input, {
          dispatch,
          locator: catalog,
          link: ports.transferLink,
          agent: call.agentId,
          signal: call.signal,
          access: requireAgentAccess(access, call.agentId),
        })
        const admit = () =>
          controller.run(
            call,
            'transfer',
            input,
            prepared.check(),
            (active) => runTransfer(prepared, active, ports.publishOutput),
            prepared.origins,
          )
        if (!call.program?.budget) return admit()
        // The wait for a program slot belongs to the original transfer deadline.
        const expiry = AbortSignal.timeout(
          Math.max(1, Math.ceil(prepared.deadline - performance.now())),
        )
        return dispatch
          .withSlot('transfer', AbortSignal.any([call.signal, expiry]), admit, (answer) =>
            programBytes(answer.value),
          )
          .catch((error: unknown) => {
            if (expiry.aborted && !call.signal.aborted)
              throw new CoreError('timeout', 'transfer deadline elapsed')
            throw error
          })
      },
      memory: ports.memory,
      job: jobSource(rpc),
      wait: ports.wait,
      metrics: ports.metrics,
    }
    return {
      ...call,
      ...runtime,
      dispatch,
      access,
      setDefaultTarget: (target) => ports.access.setDefaultTarget(call.agentId, target),
      ...(provider === undefined ? {} : { advice: { provider, offers } }),
    }
  }

  return {
    access: ports.access,
    targetStages,
    observations,
    presentations,
    toolSpecs,
    contextFor,
    claimShellAgent(id, instance) {
      const previous = controller.instance(id)
      if (previous && previous !== instance) sending.release(id, previous)
      controller.claim(id, instance)
      shells.claim(id, instance)
    },
    releaseShellAgent(id, instance) {
      const owner = controller.instance(id)
      if (owner && (instance === undefined || owner === instance)) {
        presentations.release(owner)
        sending.release(id, owner)
      }
      controller.release(id, instance)
      shells.release(id, instance)
    },
    releaseConfirmed(agentId, instance) {
      sending.releaseConfirmed(agentId, instance)
    },
    disposeShellAgents() {
      sending.dispose()
      controller.dispose()
      shells.close()
    },
    memoryTargets: (agentId) => memoryTargets(ports, catalog, agentId),
    checkMemory: (agentId, binding) => checkMemory(ports, catalog, agentId, binding),
    registerProgramResult: (agent, id, facts) =>
      results.register(agent, { target: 'global' }, id, facts),
    canReuseProgramResult: (agent, path) => results.canReuse(agent, path),
    finishJob: (agent, node, nodeId, job, workspace) => {
      shells.finishJob(agent, nodeId, job.id)
      return results.finishJob(agent, node, nodeId, job, workspace)
    },
    forgetNodeId: (nodeId) => catalog.clearNodeId(nodeId),
    forgetWorkspace: (nodeId, name, registration) =>
      catalog.removeByIdentity(nodeId, name, registration),
    locateWorkspace: (name, expectedNodeId) => catalog.locate(name, expectedNodeId),
  }
}
