import { MAX_PROGRAM_BYTES } from 'sigil'

import { requireAgentAccess } from '#arcanist/domain/access'
import { CoreError } from '#arcanist/domain/errors'
import { assertTargetAllowed } from '#arcanist/domain/permissions'
import { formatTarget } from '#arcanist/domain/target'
import { resultPath } from '#arcanist/operations/result'
import { BudgetError } from '#arcanist/runtime/budget'
import { programBytes } from '#arcanist/tools/produced'

import type { RequestBinding } from 'sigil'

import type { ResolvedTarget } from '#arcanist/domain/target'
import type { ObservationStore } from '#arcanist/ports/types'
import type { WorkspaceCatalog, WorkspaceFence } from '#arcanist/runtime/bindings'
import type { BudgetLease } from '#arcanist/runtime/budget'
import type { Origin, ResultIndex } from '#arcanist/runtime/result-index'
import type { RuntimePorts } from '#arcanist/runtime/types'
import type { ValidatedArgs } from '#arcanist/tools/pipeline'
import type { Produced } from '#arcanist/tools/produced'
import type { CallContext } from '#arcanist/tools/spec'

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
    const { signal } = this.#call
    const access = this.access()
    if (signal.aborted) throw beforeSendCancelled()
    this.#call.program?.checkOrigin?.()
    const target = this.#target
    if (target === undefined) return
    // An owned result pins the physical route, not a new execution grant.
    if (!this.#readingResult) {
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
