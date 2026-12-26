import { MAX_PROGRAM_BYTES } from 'sigil'

import { requireAgentAccess } from '#arcanist/domain/access'
import { CoreError } from '#arcanist/domain/errors'
import { isRecord } from '#arcanist/domain/json'
import { assertTargetAllowed } from '#arcanist/domain/permissions'
import { formatTarget } from '#arcanist/domain/target'
import { resultPath } from '#arcanist/operations/result'
import { BudgetError } from '#arcanist/runtime/budget'
import { checkMemory, memoryUnavailable } from '#arcanist/runtime/memory'
import { programBytes } from '#arcanist/tools/produced'

import type { MemoryRequest, MemoryResult } from 'legendlore'
import type { RequestBinding } from 'sigil'

import type { ResolvedTarget } from '#arcanist/domain/target'
import type { MemoryBinding, MemoryPort } from '#arcanist/ports/memory'
import type { ObservationStore } from '#arcanist/ports/types'
import type { WorkspaceCatalog, WorkspaceFence } from '#arcanist/runtime/bindings'
import type { BudgetLease } from '#arcanist/runtime/budget'
import type { Origin, ResultIndex } from '#arcanist/runtime/result-index'
import type { RuntimePorts } from '#arcanist/runtime/types'
import type { ValidatedArgs } from '#arcanist/tools/pipeline'
import type { Produced } from '#arcanist/tools/produced'
import type { CallContext } from '#arcanist/tools/spec'

interface MemoryAdmission {
  readonly binding: MemoryBinding
  readonly port: MemoryPort
  readonly write: boolean
  readonly checkSession?: () => void
  dispatched: boolean
}

/** A call's authority is settled before any queue wait, and never selected again. */
export class Dispatch {
  readonly #ports: RuntimePorts
  readonly #catalog: WorkspaceCatalog
  readonly #call: CallContext
  #target?: ResolvedTarget
  #readingResult = false
  #fence?: WorkspaceFence
  #staged?: Array<() => void>
  #lease?: BudgetLease
  #memory?: MemoryAdmission
  #openedWorkspace?: MemoryBinding
  origin?: Origin

  readonly #results?: ResultIndex

  constructor(
    ports: RuntimePorts,
    catalog: WorkspaceCatalog,
    call: CallContext,
    results?: ResultIndex,
  ) {
    this.#results = results
    this.#ports = ports
    this.#catalog = catalog
    this.#call = call
  }

  pin(target: ResolvedTarget | undefined): void {
    this.#target = target
    this.#fence = undefined
    this.#memory = undefined
    this.origin = undefined
    if (target === undefined) return
    if (target.kind === 'global') {
      this.origin = { target: 'global' }
      return
    }
    const nodeId = this.#ports.registry.nodeId(target.node)
    const fence =
      target.kind === 'workspace' ? this.#catalog.fence(target.node, target.workspace) : undefined
    if (fence !== undefined && fence.nodeId !== nodeId) throw staleBinding()
    this.#fence = fence
    this.origin = {
      target: formatTarget(target),
      nodeId,
      storeId:
        nodeId === undefined ? undefined : this.#ports.registry.resultRetention?.(nodeId)?.store_id,
      root: fence?.path,
      registration: fence?.registration,
    }
  }

  access() {
    const { agentId } = this.#call
    return requireAgentAccess(this.#ports.access.get(agentId), agentId)
  }

  check(): void {
    const { agentId, signal } = this.#call
    const memory = this.#memory
    const access = memory === undefined ? this.access() : undefined
    if (signal.aborted) {
      if (memory?.dispatched) throw new CoreError('cancelled', 'memory execution interrupted')
      throw beforeSendCancelled()
    }
    this.#call.program?.checkOrigin?.()
    if (memory !== undefined) {
      memory.checkSession?.()
      checkMemory(this.#ports, this.#catalog, agentId, memory.binding)
      if (memory.write && !memory.port.canWrite(agentId)) {
        throw new CoreError('target_denied', 'only the root agent may write memory', {
          reason: 'memory_write_denied',
        })
      }
      return
    }
    const target = this.#target
    if (target === undefined) return
    // An owned result pins the physical route, not a new execution grant.
    if (access !== undefined && !this.#readingResult) {
      assertTargetAllowed(
        access.permissions,
        target,
        target.kind === 'workspace' ? target.node : undefined,
      )
    }
    if (target.kind === 'global') return
    const nodeId = this.#ports.registry.nodeId(target.node)
    if (nodeId !== this.origin?.nodeId) throw staleBinding()
    if (
      nodeId !== undefined &&
      this.#ports.registry.resultRetention?.(nodeId)?.store_id !== this.origin?.storeId
    )
      throw staleBinding()
    if (this.#fence !== undefined && !this.#catalog.current(target.node, this.#fence))
      throw staleBinding()
  }

  binding(node: string): RequestBinding | undefined {
    this.check()
    const target = this.#target
    if (target === undefined || target.kind === 'global' || target.node !== node) return undefined
    if (!this.origin?.nodeId) throw new CoreError('node_unknown', `unknown node ${node}`)
    return {
      node_id: this.origin.nodeId,
      ...(this.#fence?.registration === undefined
        ? {}
        : {
            workspace: this.#fence.name,
            registration: this.#fence.registration,
          }),
    }
  }

  async executeMemory(request: MemoryRequest): Promise<MemoryResult> {
    const memory = this.#memory
    if (memory === undefined) throw memoryUnavailable()
    const { agentId, signal } = this.#call
    const check = () => this.check()
    check()
    memory.dispatched = true
    this.markDispatched()
    const result = await memory.port.execute({ ...memory.binding, agentId, signal, check }, request)
    check()
    return result
  }

  /** Close the last await gap between dispatch and projection of a memory result. */
  checkDelivery(): void {
    if (this.#memory !== undefined) this.check()
  }

  /** Pin the open's own receipt, not whichever registration is visible at delivery. */
  rememberWorkspaceOpen(binding: MemoryBinding): void {
    this.#openedWorkspace = binding
  }

  #notifyMemoryOpen(
    adapter: string,
    outcome: Produced,
    checkSession: (() => void) | undefined,
  ): void {
    const port = this.#ports.memory
    const { agentId, signal } = this.#call
    if (port?.opened === undefined || outcome.isError || signal.aborted) return
    if (adapter !== 'node.info' && adapter !== 'workspace.open') return
    if (!isRecord(outcome.value)) return

    const target = this.#target
    const nodeId = this.origin?.nodeId
    let binding: MemoryBinding | undefined
    if (adapter === 'node.info' && target?.kind === 'node' && nodeId !== undefined) {
      if (outcome.value.nodeId === nodeId) binding = { target, nodeId }
    } else if (adapter === 'workspace.open' && this.#openedWorkspace !== undefined) {
      const opened = this.#openedWorkspace
      if (
        outcome.value.target === formatTarget(opened.target) &&
        outcome.value.path === opened.root
      ) {
        binding = opened
      }
    }
    if (binding === undefined) return
    try {
      checkSession?.()
      this.check()
      checkMemory(this.#ports, this.#catalog, agentId, binding)
    } catch (error) {
      if (error instanceof CoreError) return
      throw error
    }
    port.opened(agentId, binding)
  }

  /** Program observations are per agent and registration, not per alias or connection. */
  observations(store: ObservationStore): ObservationStore {
    const key = (path: string) => JSON.stringify([this.#call.agentId, this.origin, path])
    return {
      get: (scope, path) => store.get(scope, key(path)),
      record: (scope, path, version) => {
        const address = key(path)
        if (this.#staged === undefined) store.record(scope, address, version)
        else this.#staged.push(() => store.record(scope, address, version))
      },
      clear: () => store.clear(),
    }
  }

  /** Local validation may fail after admission; count only the actual send. */
  markDispatched(): void {
    this.#lease?.markDispatched()
  }

  /** Multi-target controls pin each destination before waiting for a slot. */
  fork(target: ResolvedTarget): Dispatch {
    const route = new Dispatch(this.#ports, this.#catalog, this.#call)
    route.pin(target)
    route.check()
    return route
  }

  async withSlot<T>(
    service: string,
    signal: AbortSignal,
    send: (binding: RequestBinding | undefined, markDispatched?: () => void) => Promise<T>,
    measure?: (outcome: T) => number,
  ): Promise<T> {
    const { agentId, program } = this.#call
    const target = this.#target
    const node = target !== undefined && target.kind !== 'global' ? target.node : undefined
    let lease: BudgetLease | undefined
    try {
      if (program?.budget !== undefined) {
        lease = await program.budget.acquire({ agent: agentId, node, service, signal })
      }
      if (signal.aborted) throw beforeSendCancelled()
      if (node === undefined) this.check()
      const binding = node === undefined ? undefined : this.binding(node)
      this.#lease = lease
      const outcome = await send(
        binding,
        lease === undefined ? undefined : () => lease?.markDispatched(),
      )
      if (lease !== undefined) {
        // A successfully completed host-local operation may have no outbound RPC.
        if (!lease.cancelled) lease.markDispatched()
        const bytes = measure?.(outcome) ?? 0
        const settled = lease
        lease = undefined
        settled.complete(bytes)
      }
      return outcome
    } finally {
      this.#lease = undefined
      lease?.release()
    }
  }

  async run(
    target: ResolvedTarget | undefined,
    adapter: string,
    args: ValidatedArgs,
    send: () => Promise<Produced>,
  ): Promise<Produced> {
    const { program, signal, agentId } = this.#call
    if (
      program !== undefined &&
      (!Number.isSafeInteger(program.maxBytes) ||
        program.maxBytes < 0 ||
        program.maxBytes > MAX_PROGRAM_BYTES)
    ) {
      throw new CoreError(
        'bad_frame',
        `program.maxBytes must be an integer from 0 to ${MAX_PROGRAM_BYTES}`,
      )
    }
    // The operation still receives the logical resource, not an execution
    // target. Resolve again inside the slot to recheck ownership after queuing.
    this.#readingResult = adapter === 'fs.read' && args.target === 'result'
    if (this.#readingResult && program?.budget && this.#results) {
      const path = resultPath(args)
      if (path !== '.') {
        const { place } = this.#results.resolve(agentId, path)
        target =
          'kind' in place
            ? place
            : place.workspace === undefined
              ? { kind: 'node', node: place.node }
              : { kind: 'workspace', node: place.node, workspace: place.workspace }
      }
    }
    this.pin(target)
    if (this.origin && !this.#readingResult) program?.pin?.(this.origin)
    const port = this.#ports.memory
    const checkOpenSession =
      port?.opened !== undefined &&
      target?.kind === 'node' &&
      (adapter === 'node.info' || adapter === 'workspace.open')
        ? port.capture?.(agentId)
        : undefined
    if (adapter.startsWith('memory.')) {
      if (port === undefined || target === undefined || this.origin === undefined) {
        throw memoryUnavailable()
      }
      const { nodeId, root, registration } = this.origin
      this.#memory = {
        binding: { target, nodeId, root, registration },
        port,
        write: adapter !== 'memory.recall',
        checkSession: port.capture?.(agentId),
        dispatched: false,
      }
    }
    const admitted =
      adapter === 'shell.run' && args.run_in_background === true && this.origin
        ? this.#results?.admitting(this.#call.agentId, this.origin)
        : undefined
    try {
      this.check()
      // Fan-out acquires one slot per real destination, never an outer slot
      // that would deadlock its children at perAgent = 1.
      if (adapter === 'job.list' || adapter === 'wait.settle') {
        return await send()
      }
      if (program?.budget === undefined) {
        const outcome = await send()
        if (
          program === undefined &&
          target &&
          !outcome.isError &&
          (adapter === 'node.info' || adapter === 'workspace.status')
        ) {
          await this.#results?.recover(this.#call, target, this)
        }
        this.#notifyMemoryOpen(adapter, outcome, checkOpenSession)
        return outcome
      }
      if (adapter === 'fs.read') this.#staged = []
      const service = JSON.stringify([
        target !== undefined && target.kind !== 'global' ? target.node : undefined,
        this.origin?.target,
        adapter.split('.')[0],
        args.server,
      ])
      let produced: Produced | undefined
      try {
        const outcome = await this.withSlot(service, signal, send, (answer) => {
          produced = answer
          const data = answer.program?.value
          return data === undefined ? 0 : programBytes(data)
        })
        if (outcome.program?.status === 'complete' && !signal.aborted) {
          for (const commit of this.#staged ?? []) commit()
        }
        this.#notifyMemoryOpen(adapter, outcome, checkOpenSession)
        return outcome
      } catch (error) {
        if (produced === undefined || !(error instanceof BudgetError) || error.code !== 'bytes')
          throw error
        return { ...produced, program: { status: 'limit', reason: 'total_bytes' } }
      }
    } catch (error) {
      if (!(error instanceof BudgetError) || error.code === 'lease') throw error
      const code =
        error.code === 'timeout'
          ? 'timeout'
          : error.code === 'aborted' || error.code === 'closed'
            ? 'cancelled'
            : 'overloaded'
      throw new CoreError(code, error.message, { reason: error.code, dispatched: false })
    } finally {
      this.#staged = undefined
      this.#openedWorkspace = undefined
      admitted?.()
    }
  }
}

function beforeSendCancelled(): CoreError {
  return new CoreError('cancelled', 'cancelled before dispatch', { dispatched: false })
}

function staleBinding(): CoreError {
  return new CoreError('precondition_failed', 'target changed before dispatch; resolve it again', {
    reason: 'stale_registration',
  })
}
