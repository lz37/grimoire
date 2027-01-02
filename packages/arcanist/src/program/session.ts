import { FS_WATCH_TTL_MS, MAX_PROGRAM_BYTES, REASON_WATCH_EXPIRED } from 'sigil'

import { CoreError } from '#arcanist/domain/errors'
import { isRecord } from '#arcanist/domain/json'
import { formatTarget, parseTarget } from '#arcanist/domain/target'
import { isMemoryAdapter, memoryVisible } from '#arcanist/memory/visibility'
import { collectCatalog, sameOrigin, staleTarget } from '#arcanist/program/catalog'
import { PROGRAM_FS, PROGRAM_MEMORY } from '#arcanist/program/context'
import {
  hostDescribeResult,
  hostMethodMap,
  hostToolsResult,
  programOutcome,
  sameHostMethods,
} from '#arcanist/program/host'
import {
  DESCRIBE,
  DESCRIBE_PARAMETERS,
  EMPTY_PARAMETERS,
  MCP_DESCRIBE,
  RECEIVER_METHODS,
  projectMemoryMethods,
  projectMethods,
} from '#arcanist/program/methods'
import { interactionUnavailable } from '#arcanist/runtime/foreground'
import { executeContract, validateArguments } from '#arcanist/tools/pipeline'
import { programBytes, programOf } from '#arcanist/tools/produced'

import type { Json } from '#arcanist/domain/errors'
import type { MemoryBinding, MemoryPort } from '#arcanist/ports/memory'
import type { ProgramOrigin } from '#arcanist/program/catalog'
import type { ProgramOptions } from '#arcanist/program/context'
import type { HostMethodView, HostSnapshot } from '#arcanist/program/host'
import type {
  ProgramMemoryMethods,
  ProgramMethod,
  ProgramMethods,
  Receiver,
} from '#arcanist/program/methods'
import type { Arcanist } from '#arcanist/runtime/types'
import type { Produced } from '#arcanist/tools/produced'
import type { CallContext, ToolSpec } from '#arcanist/tools/spec'

export { programCatalog } from '#arcanist/program/catalog'
export { PROGRAM_METHODS } from '#arcanist/program/methods'
export { programValue } from '#arcanist/program/value'

export interface ProgramSessionOptions {
  readonly renderMcpSdk?: (server: string, tool: Json) => Promise<string>
}

export interface ProgramRequest {
  readonly handle: number
  readonly target: string
  readonly method: string
  readonly args: Record<string, unknown>
  readonly generation?: string
}

interface Authority {
  readonly origin: ProgramOrigin
  readonly versions: Map<string, Proof>
  users: number
}

interface Proof {
  readonly authority: Authority
  readonly path: string
  readonly version: string
  readonly bytes: number
  readonly sequence: number
  readonly expiresAt: number
}

interface Handle {
  readonly target: string
  authority?: Authority
  /** Null means capture was unavailable; a function rechecks the mode that first used this receiver. */
  memoryCheck?: (() => void) | null
}

interface MemoryRoute {
  readonly binding: MemoryBinding
  readonly identity?: string
}

interface PreparedRoute extends MemoryRoute {
  readonly generation: string
}

interface Prepared {
  readonly agentId: string
  readonly claimGeneration: number
  readonly snapshotGeneration?: string
  readonly claimCheck?: () => void
  readonly grantCheck?: () => void
  readonly routes: ReadonlyMap<string, PreparedRoute>
}

function memoryFence(call: CallContext, prepared: Prepared): () => void {
  return () => {
    call.checkOrigin?.()
    prepared.grantCheck?.()
    prepared.claimCheck?.()
  }
}

interface Claim {
  readonly agentId: string
  readonly generation: number
  readonly check: () => void
}

/** Workspace identity probes share one bounded preflight budget per cell. */
export const MEMORY_PREFLIGHT_CONCURRENCY = 4
export const MEMORY_PREFLIGHT_DEADLINE_MS = 1_500

function memoryAvailable(memory: MemoryPort, binding: MemoryBinding, agentId: string): boolean {
  try {
    return memory.available(binding, agentId)
  } catch {
    return false
  }
}

function memoryBindingValid(core: Arcanist, agentId: string, binding: MemoryBinding): boolean {
  try {
    core.checkMemory(agentId, binding)
    return true
  } catch {
    return false
  }
}

function sameMemoryBinding(left: MemoryBinding, right: MemoryBinding): boolean {
  return (
    formatTarget(left.target) === formatTarget(right.target) &&
    left.nodeId === right.nodeId &&
    left.root === right.root &&
    left.registration === right.registration
  )
}

// An upstream can change without replacing a workspace registration. Node
// and Global identities do not depend on an observation cached by the port.
function workspaceMemoryIdentity(
  memory: MemoryPort | undefined,
  binding: MemoryBinding,
  agentId: string,
): string | undefined {
  return binding.target.kind === 'workspace' ? memory?.identity?.(binding, agentId) : undefined
}

function pinMemoryRoute(
  route: MemoryRoute,
  binding: MemoryBinding,
  port: MemoryPort,
  agentId: string,
): string | undefined {
  const { identity } = route
  if (
    !sameMemoryBinding(route.binding, binding) ||
    (identity !== undefined && port.identity?.(binding, agentId) !== identity)
  ) {
    throw staleTarget(formatTarget(binding.target))
  }
  return identity
}

async function workspaceReady(
  core: Arcanist,
  memory: MemoryPort,
  binding: MemoryBinding,
  agentId: string,
  signal: AbortSignal,
): Promise<boolean> {
  if (signal.aborted) return false
  try {
    if (memory.prepare && !(await memory.prepare(binding, agentId, signal))) return false
    if (signal.aborted) return false
    core.checkMemory(agentId, binding)
    return memory.available(binding, agentId)
  } catch {
    return false
  }
}

async function preflightWorkspaces(
  core: Arcanist,
  memory: MemoryPort,
  workspaces: readonly MemoryBinding[],
  agentId: string,
  parent: AbortSignal,
): Promise<Map<string, MemoryBinding>> {
  const ready = new Map<string, MemoryBinding>()
  if (workspaces.length === 0) return ready
  const deadline = new AbortController()
  const timer = setTimeout(() => deadline.abort(), MEMORY_PREFLIGHT_DEADLINE_MS)
  const signal = AbortSignal.any([parent, deadline.signal])
  const expired = Promise.withResolvers<void>()
  const onAbort = () => expired.resolve()
  if (signal.aborted) onAbort()
  else signal.addEventListener('abort', onAbort, { once: true })
  let next = 0
  const worker = async (): Promise<void> => {
    while (!signal.aborted && next < workspaces.length) {
      const binding = workspaces[next++]
      // oxlint-disable-next-line no-await-in-loop -- A worker must finish its probe before claiming another workspace.
      if ((await workspaceReady(core, memory, binding, agentId, signal)) && !signal.aborted) {
        ready.set(formatTarget(binding.target), binding)
      }
    }
  }
  const width = Math.min(MEMORY_PREFLIGHT_CONCURRENCY, workspaces.length)
  try {
    await Promise.race([Promise.all(Array.from({ length: width }, worker)), expired.promise])
  } finally {
    clearTimeout(timer)
    signal.removeEventListener('abort', onAbort)
  }
  return ready
}

const RAW_ADAPTERS: Readonly<Record<string, true>> = {
  'fs.read': true,
  'fs.glob': true,
  'fs.grep': true,
  'mcp.tool_call': true,
  'mcp.resource': true,
  'lsp.code_actions': true,
  'lsp.definition': true,
  'lsp.type_definition': true,
  'lsp.implementation': true,
  'lsp.hover': true,
  'lsp.references': true,
  'lsp.symbols': true,
  'lsp.diagnostics': true,
}

function freshVersion(proof: Proof | undefined): string | undefined {
  if (proof === undefined) return undefined
  if (performance.now() >= proof.expiresAt) {
    throw new CoreError('precondition_failed', `observe ${proof.path} again before mutating it`, {
      reason: REASON_WATCH_EXPIRED,
      path: proof.path,
      ttl_ms: FS_WATCH_TTL_MS,
    })
  }
  return proof.version
}

function invalid(field: string, message: string): never {
  throw new CoreError('bad_frame', message, { reason: 'invalid_arguments', field })
}

function boundedResult(
  outcome: Produced,
  adapter: string,
  background: boolean,
  maxBytes: number,
): Produced {
  if (
    (outcome.isError && outcome.execution?.facts === undefined) ||
    outcome.program !== undefined
  ) {
    return outcome
  }
  if (Object.hasOwn(RAW_ADAPTERS, adapter) || (adapter === 'shell.run' && !background)) {
    // These operations have a distinct lossless payload. Their display value is
    // never a substitute for a missing producer payload.
    return { ...outcome, program: { status: 'partial', reason: 'missing_program_data' } }
  }
  const value = outcome.value
  if (isRecord(value)) {
    if (adapter === 'mcp.tool_describe') {
      const program = programOf({ tool: value.tool }, maxBytes)
      return { ...outcome, program }
    }
    if (adapter === 'lsp.request') {
      const data = programOf(value.result, maxBytes)
      const program =
        data?.status === 'limit' && outcome.execution?.stored !== undefined
          ? { ...data, reason: 'stored_result' }
          : data
      return { ...outcome, program }
    }
    const page = value.page
    if (
      (isRecord(page) && page.truncated === true) ||
      value.truncated === true ||
      Array.isArray(value.next_selector)
    ) {
      return { ...outcome, program: { status: 'partial', reason: 'upstream_page' } }
    }
    if (isRecord(page) && Object.hasOwn(value, 'page')) {
      const { page: _page, ...body } = value
      return { ...outcome, program: programOf(body, maxBytes) }
    }
  }
  return { ...outcome, program: programOf(value, maxBytes) }
}

/** The host gives one of these to one worker epoch; no receiver is an access grant. */
export class ProgramSession {
  readonly #core: Arcanist
  readonly #specs: ReadonlyMap<string, ToolSpec>
  readonly #transferSpec: ToolSpec | undefined
  readonly #memoryMethods: ProgramMemoryMethods
  readonly #renderMcpSdk?: ProgramSessionOptions['renderMcpSdk']
  #host?: HostSnapshot
  readonly #handles = new Map<number, Handle>()
  readonly #authorities = new Map<string, Authority>()
  readonly #proofs = new Set<Proof>()
  #proofBytes = 0
  #proofSequence = 0
  #agentId?: string
  #claimSequence = 0
  #claim?: Claim
  #prepared?: Prepared

  constructor(core: Arcanist, options: ProgramSessionOptions = {}) {
    this.#core = core
    this.#specs = new Map(core.toolSpecs.map((spec) => [spec.name, spec]))
    this.#transferSpec = core.toolSpecs.find((spec) => spec.contract?.adapter === 'transfer.run')
    this.#memoryMethods = projectMemoryMethods(core.toolSpecs.map(({ contract }) => contract))
    this.#renderMcpSdk = options.renderMcpSdk
  }

  /**
   * Build the current Code Mode method table for one Agent and cell.
   *
   * Every authorized physical candidate is gated by the host port's synchronous
   * availability, and a workspace is additionally preflighted asynchronously so
   * a drifted or forged identity never receives memory methods merely because a
   * cached binding still exists. Failures remove that target's memory surface.
   */
  async methodTable(call: CallContext, grant?: () => void): Promise<ProgramMethods> {
    const { agentId } = call
    if (this.#agentId !== undefined && this.#agentId !== agentId) {
      throw new CoreError('target_denied', 'program session belongs to a different Agent')
    }
    this.#agentId = agentId
    const bindings = new Map<string, MemoryBinding>()
    let writable = false
    let claimGeneration = 0
    let claimCheck: (() => void) | undefined
    let memory: MemoryPort | undefined
    let snapshotReady = false
    try {
      if (grant !== undefined) grant()
      memory = this.#core.contextFor(call).memory
      if (memory !== undefined && this.#memoryMethods.size !== 0) {
        const captured = memory.capture?.(agentId)
        let claim = this.#claim?.agentId === agentId ? this.#claim : undefined
        if (claim !== undefined) {
          try {
            claim.check()
          } catch {
            claim = undefined
            this.#claim = undefined
          }
        }
        if (claim === undefined) {
          if (captured !== undefined) captured()
          claim = {
            agentId,
            generation: ++this.#claimSequence,
            check: captured ?? (() => {}),
          }
          this.#claim = claim
        }
        const activeClaim = claim
        claimGeneration = activeClaim.generation
        claimCheck = activeClaim.check
        writable = memory.canWrite(agentId)
        const workspaces: MemoryBinding[] = []
        for (const binding of this.#core.memoryTargets(agentId)) {
          if (!memoryBindingValid(this.#core, agentId, binding)) continue
          if (binding.target.kind === 'workspace') {
            workspaces.push(binding)
            continue
          }
          if (memoryAvailable(memory, binding, agentId)) {
            bindings.set(formatTarget(binding.target), binding)
          }
        }
        for (const [address, binding] of await preflightWorkspaces(
          this.#core,
          memory,
          workspaces,
          agentId,
          call.signal,
        )) {
          bindings.set(address, binding)
        }
        if (grant !== undefined) grant()
        activeClaim.check()
        snapshotReady = true
      }
    } catch {
      // Fail closed: a missing policy or memory failure exposes no memory methods.
      bindings.clear()
      writable = false
    }
    const previous =
      this.#prepared !== undefined &&
      this.#prepared.agentId === agentId &&
      claimGeneration !== 0 &&
      this.#prepared.claimGeneration === claimGeneration
        ? this.#prepared
        : undefined
    const routes = new Map<string, PreparedRoute>()
    const tokens: Record<string, string> = {}
    const snapshotGeneration = snapshotReady
      ? (previous?.snapshotGeneration ?? crypto.randomUUID())
      : undefined
    if (snapshotGeneration !== undefined) tokens.result = snapshotGeneration
    for (const [address, binding] of bindings) {
      const old = previous?.routes.get(address)
      const identity = workspaceMemoryIdentity(memory, binding, agentId)
      const generation =
        old !== undefined && old.identity === identity && sameMemoryBinding(old.binding, binding)
          ? old.generation
          : crypto.randomUUID()
      routes.set(address, { binding, generation, identity })
      tokens[address] = generation
    }
    this.#prepared = {
      agentId,
      claimGeneration,
      snapshotGeneration,
      ...(claimCheck === undefined ? {} : { claimCheck }),
      ...(grant === undefined ? {} : { grantCheck: grant }),
      routes,
    }
    const host = this.#observeHost(call)
    return {
      ...projectMethods(
        bindings,
        writable,
        tokens,
        this.#transferSpec !== undefined,
        this.#memoryMethods,
      ),
      host: [...host.methods.keys()],
      hostGeneration: host.generation,
    }
  }

  /** Snapshot the host session tools for this cell without exposing host tokens. */
  #observeHost(call: CallContext): HostSnapshot {
    let port: HostSnapshot['port']
    let methods = new Map<string, HostMethodView>()
    try {
      port = this.#core.contextFor(call).hostTools
      if (port !== undefined) methods = hostMethodMap(port.list(call))
    } catch {
      port = undefined
      methods = new Map()
    }
    const previous = this.#host
    const generation =
      previous !== undefined &&
      previous.agentId === call.agentId &&
      previous.agentInstance === call.agentInstance &&
      previous.port === port &&
      sameHostMethods(previous.methods, methods)
        ? previous.generation
        : crypto.randomUUID()
    const snapshot: HostSnapshot = {
      generation,
      agentId: call.agentId,
      ...(call.agentInstance === undefined ? {} : { agentInstance: call.agentInstance }),
      ...(port === undefined ? {} : { port }),
      methods,
    }
    this.#host = snapshot
    return snapshot
  }

  #memoryBinding(
    call: CallContext,
    memory: MemoryPort,
    target: string,
    generation: string | undefined,
  ): { readonly route?: MemoryRoute; readonly stale: boolean } {
    if (this.#prepared !== undefined) {
      if (this.#prepared.agentId !== call.agentId) return { stale: false }
      const route = this.#prepared.routes.get(target)
      // The kernel sends an empty token for receivers created without a memory route.
      if (route === undefined) return { stale: Boolean(generation) }
      if (generation === undefined || route.generation !== generation) return { stale: true }
      try {
        this.#prepared.grantCheck?.()
        this.#prepared.claimCheck?.()
      } catch {
        return { stale: true }
      }
      if (!memoryBindingValid(this.#core, call.agentId, route.binding)) return { stale: false }
      if (
        route.identity !== undefined &&
        memory.identity?.(route.binding, call.agentId) !== route.identity
      ) {
        return { stale: true }
      }
      return memoryAvailable(memory, route.binding, call.agentId)
        ? { route, stale: false }
        : { stale: false }
    }
    let candidates: readonly MemoryBinding[] = []
    try {
      candidates = this.#core.memoryTargets(call.agentId)
    } catch {
      return { stale: false }
    }
    const binding = candidates.find((candidate) => formatTarget(candidate.target) === target)
    if (binding === undefined) return { stale: false }
    if (!memoryBindingValid(this.#core, call.agentId, binding)) return { stale: false }
    return memoryAvailable(memory, binding, call.agentId)
      ? {
          route: { binding, identity: workspaceMemoryIdentity(memory, binding, call.agentId) },
          stale: false,
        }
      : { stale: false }
  }

  #surface(
    call: CallContext,
    target: string,
    receiver: Receiver,
    memoryCheck: (() => void) | null | undefined,
    generation: string | undefined,
  ): {
    readonly methods: ReadonlyMap<string, ProgramMethod>
    readonly route?: MemoryRoute
    readonly stale: boolean
  } {
    if (receiver === 'result') {
      return { methods: RECEIVER_METHODS.result, stale: false }
    }
    let memoryValid = true
    try {
      memoryCheck?.()
    } catch {
      memoryValid = false
    }
    let writable = false
    let route: MemoryRoute | undefined
    let stale = false
    if (memoryValid) {
      const memory = this.#core.contextFor(call).memory
      if (memory !== undefined) {
        try {
          writable = memory.canWrite(call.agentId)
        } catch {
          writable = false
        }
        const resolved = this.#memoryBinding(call, memory, target, generation)
        route = resolved.route
        stale = resolved.stale
      }
    }
    const base = RECEIVER_METHODS[receiver]
    if (route === undefined) return { methods: base, stale }
    const methods = new Map(base)
    const role = writable ? 'writer' : 'reader'
    for (const [name, descriptor] of this.#memoryMethods) {
      if (
        descriptor.kinds.includes(route.binding.target.kind) &&
        memoryVisible(role, descriptor.contract.adapter)
      ) {
        methods.set(name, descriptor)
      }
    }
    return { methods, route, stale }
  }

  #snapshotCheck(
    call: CallContext,
    generation: string | undefined,
  ): NonNullable<CallContext['checkMemorySnapshot']> {
    const prepared = this.#prepared
    return (bindings) => {
      if (
        prepared?.snapshotGeneration === undefined ||
        generation !== prepared.snapshotGeneration ||
        this.#prepared?.snapshotGeneration !== generation
      ) {
        throw staleTarget('result')
      }
      prepared.grantCheck?.()
      prepared.claimCheck?.()
      call.checkMemorySnapshot?.(bindings)
    }
  }

  /** IDs are worker-internal and only released once their queued work drains. */
  release(handles: readonly number[]): void {
    for (const id of handles) {
      const handle = this.#handles.get(id)
      if (handle === undefined) continue
      this.#handles.delete(id)
      const { authority } = handle
      if (authority === undefined) continue
      authority.users -= 1
      this.#releaseUnused(authority)
    }
  }

  #releaseUnused(authority: Authority): void {
    const { target } = authority.origin
    if (
      authority.users === 0 &&
      authority.versions.size === 0 &&
      this.#authorities.get(target) === authority
    ) {
      this.#authorities.delete(target)
    }
  }

  #forget(proof: Proof): void {
    proof.authority.versions.delete(proof.path)
    this.#proofs.delete(proof)
    this.#proofBytes -= proof.bytes
  }

  #observe(authority: Authority, path: string, version: string | null): void {
    const previous = authority.versions.get(path)
    if (previous !== undefined) this.#forget(previous)
    // An unobserved path already gets a create-only guard; don't keep tombstones.
    if (version === null) return
    // Bound the retained UTF-16 strings and allow for the entry and its indexes.
    const bytes = 128 + 2 * (authority.origin.target.length + path.length + version.length)
    if (bytes > MAX_PROGRAM_BYTES) return
    while (this.#proofBytes + bytes > MAX_PROGRAM_BYTES) {
      const oldest = this.#proofs.values().next().value!
      this.#forget(oldest)
      this.#releaseUnused(oldest.authority)
    }
    const proof = {
      authority,
      path,
      version,
      bytes,
      sequence: ++this.#proofSequence,
      expiresAt: performance.now() + FS_WATCH_TTL_MS,
    }
    authority.versions.set(path, proof)
    this.#proofs.add(proof)
    this.#proofBytes += bytes
  }

  #pin(handle: Handle, kind: Receiver, origin: ProgramOrigin): Authority | undefined {
    if (kind === 'result') return undefined
    const { target } = handle
    if (origin.target !== target) throw staleTarget(target)
    let current = this.#authorities.get(target)
    if (current !== undefined && !sameOrigin(current.origin, origin)) {
      for (const proof of current.versions.values()) this.#forget(proof)
      this.#authorities.delete(target)
      current = undefined
    }
    if (handle.authority !== undefined && handle.authority !== current) throw staleTarget(target)
    if (kind === 'ws' && (origin.registration === undefined || origin.root === undefined)) {
      throw staleTarget(target)
    }
    if (kind !== 'global' && origin.nodeId === undefined) return undefined
    if (current === undefined) {
      current = { origin: { ...origin }, versions: new Map(), users: 0 }
      this.#authorities.set(target, current)
    }
    if (handle.authority === undefined) {
      handle.authority = current
      current.users += 1
    }
    return current
  }

  async #invokeHost(
    call: CallContext,
    request: ProgramRequest,
    args: Readonly<Record<string, unknown>>,
  ): Promise<Produced> {
    const { handle: id, method, generation } = request
    const existing = this.#handles.get(id)
    if (existing !== undefined && existing.target !== 'host') {
      invalid('handle', 'a target receiver cannot change addresses')
    }
    if (existing === undefined) this.#handles.set(id, { target: 'host' })
    const snapshot = this.#host
    if (snapshot === undefined || snapshot.agentId !== call.agentId) {
      throw new CoreError('target_denied', 'program session belongs to a different Agent')
    }
    if (typeof generation !== 'string' || snapshot.generation !== generation) {
      throw staleTarget('host')
    }
    if (snapshot.agentInstance !== call.agentInstance) throw staleTarget('host')
    call.checkOrigin?.()
    const context = this.#core.contextFor(call)
    const port = context.hostTools
    if (port !== snapshot.port) throw staleTarget('host')
    const maxBytes = call.program?.maxBytes ?? MAX_PROGRAM_BYTES
    if (method === 'tools' || method === 'describe') {
      const current =
        port === undefined ? new Map<string, HostMethodView>() : hostMethodMap(port.list(call))
      if (method === 'tools') {
        validateArguments(EMPTY_PARAMETERS, args)
        return hostToolsResult(current, maxBytes)
      }
      const validated = validateArguments(DESCRIBE_PARAMETERS, args)
      const name = validated.name
      if (typeof name !== 'string') invalid('name', 'describe requires a name')
      const described = current.get(name)
      if (described === undefined) invalid('name', `host tool ${name} is not available`)
      return hostDescribeResult(described, maxBytes)
    }
    const found = snapshot.methods.get(method)
    if (found === undefined && method === 'ask_user_question') throw interactionUnavailable()
    if (found === undefined) invalid('method', `host tool ${method} is not available`)
    if (port === undefined) throw new CoreError('overloaded', 'host tools are unavailable')
    // The live HostTools port revalidates this registration token before dispatch
    // and again after any budget queue wait.
    const outcome = await port.invoke(call, method, args, undefined, found.token)
    return programOutcome(outcome, maxBytes)
  }

  async #invokeTransfer(
    call: CallContext,
    method: string,
    args: Readonly<Record<string, unknown>>,
  ): Promise<Produced> {
    if (method !== 'transfer') {
      invalid('method', `method ${method} is not available on transfer`)
    }
    const spec = this.#transferSpec
    if (spec === undefined) {
      throw new CoreError('overloaded', 'transfer is unavailable on this host')
    }
    const maxBytes = call.program?.maxBytes ?? MAX_PROGRAM_BYTES
    const context: CallContext =
      call.program === undefined
        ? { ...call, program: { maxBytes } }
        : { ...call, program: { ...call.program, maxBytes } }
    const outcome = await spec.execute(args, this.#core.contextFor(context))
    return programOutcome(outcome, maxBytes)
  }

  async #invokeMemory(call: CallContext, request: ProgramRequest): Promise<Produced> {
    const { handle, method, args } = request
    const spec = this.#specs.get(method)
    const prepared = this.#prepared
    if (
      spec === undefined ||
      !this.#memoryMethods.has(method) ||
      prepared === undefined ||
      prepared.routes.size === 0
    ) {
      invalid('method', `standalone memory method ${method} is not available`)
    }
    if (!Object.hasOwn(args, 'targets'))
      invalid('targets', 'standalone memory calls require targets')
    if (Object.hasOwn(args, 'selector')) {
      invalid('selector', 'display selectors are only allowed on result.read')
    }
    const existing = this.#handles.get(handle)
    if (existing !== undefined && existing.target !== 'memory') {
      invalid('handle', 'a target receiver cannot change addresses')
    }
    if (existing === undefined) this.#handles.set(handle, { target: 'memory' })

    const maxBytes = call.program?.maxBytes ?? MAX_PROGRAM_BYTES
    const program: ProgramOptions = {
      ...call.program,
      maxBytes,
      [PROGRAM_MEMORY](bindings, port) {
        let identities: Map<string, string> | undefined
        for (const binding of bindings) {
          const address = formatTarget(binding.target)
          const route = prepared.routes.get(address)
          // Discovery is not an authority check. An explicit address may not
          // have resolved during preflight; the ordinary memory path handles it.
          if (route === undefined) continue
          const identity = pinMemoryRoute(route, binding, port, call.agentId)
          if (identity !== undefined) {
            identities ??= new Map()
            identities.set(address, identity)
          }
        }
        return identities
      },
    }
    const context = this.#core.contextFor({
      ...call,
      program,
      checkOrigin: memoryFence(call, prepared),
    })
    return programOutcome(await spec.execute(args, context), maxBytes)
  }

  async invoke(call: CallContext, request: ProgramRequest): Promise<Produced> {
    const { handle: id, target, method, args, generation } = request
    if (!Number.isSafeInteger(id) || id < 0) invalid('handle', 'invalid target receiver handle')
    if (!isRecord(args)) invalid('args', 'program method arguments must be an object')
    const prototype = Reflect.getPrototypeOf(args)
    if (prototype !== null && prototype !== Object.prototype) {
      invalid('args', 'program method arguments must be a plain object')
    }
    if (target === 'host' || target === 'transfer' || target === 'memory') {
      if (this.#agentId !== undefined && this.#agentId !== call.agentId) {
        throw new CoreError('target_denied', 'program session belongs to a different Agent')
      }
      this.#agentId = call.agentId
      if (target === 'host') return this.#invokeHost(call, request, args)
      if (target === 'memory') return this.#invokeMemory(call, request)
      return this.#invokeTransfer(call, method, args)
    }
    const kind = target === 'result' ? 'result' : parseTarget(target).kind
    const receiver = kind === 'workspace' ? 'ws' : kind
    const memoryDescriptor = kind === 'result' ? undefined : this.#memoryMethods.get(method)
    const staticDescriptor =
      RECEIVER_METHODS[receiver].get(method) ??
      (kind !== 'result' && memoryDescriptor?.kinds.includes(kind) ? memoryDescriptor : undefined)
    if (staticDescriptor === undefined)
      invalid('method', `method ${method} is not available on ${target}`)
    if (Object.hasOwn(args, 'target')) invalid('target', 'the receiver already selects the target')
    if (kind !== 'result' && Object.hasOwn(args, 'selector')) {
      invalid('selector', 'display selectors are only allowed on result.read')
    }
    const memoryMethod = isMemoryAdapter(staticDescriptor.contract.adapter)
    if (memoryMethod && Object.hasOwn(args, 'targets')) {
      invalid('targets', 'the receiver already selects the target')
    }
    if (memoryMethod && Object.hasOwn(args, 'automatic')) {
      invalid('automatic', 'automatic recall is host-internal')
    }
    if (kind === 'global' && method === 'fs.rm' && Object.hasOwn(args, 'recursive')) {
      invalid('recursive', 'global.fs.rm does not take a recursive argument')
    }
    if (this.#agentId !== undefined && this.#agentId !== call.agentId) {
      throw new CoreError('target_denied', 'program session belongs to a different Agent')
    }
    this.#agentId = call.agentId
    const existing = this.#handles.get(id)
    if (existing !== undefined && existing.target !== target) {
      invalid('handle', 'a target receiver cannot change addresses')
    }
    const handle = existing ?? { target }
    if (existing === undefined) this.#handles.set(id, handle)
    if (kind !== 'result' && handle.memoryCheck === undefined) {
      try {
        handle.memoryCheck = this.#core.contextFor(call).memory?.capture?.(call.agentId) ?? null
      } catch (error) {
        handle.memoryCheck = () => {
          throw error
        }
      }
    }
    if (memoryMethod) handle.memoryCheck?.()
    const surface =
      method === 'tools' || method === 'describe' || memoryMethod
        ? this.#surface(call, target, receiver, handle.memoryCheck, generation)
        : undefined
    if (surface?.stale === true && memoryMethod) {
      throw staleTarget(target)
    }
    const descriptor = surface === undefined ? staticDescriptor : surface.methods.get(method)
    if (descriptor === undefined)
      invalid('method', `method ${method} is not available on ${target}`)

    const memoryRoute = memoryMethod ? surface?.route : undefined
    const prepared = this.#prepared
    const maxBytes = call.program?.maxBytes ?? MAX_PROGRAM_BYTES
    const fileRead = method === 'fs.readFile'
    const read = fileRead ? 'file' : method === 'fs.readdir' ? 'directory' : undefined
    const removing = method === 'fs.rm'
    const fs = read !== undefined || method === 'fs.writeFile' || removing
    const updates = fs ? new Map<string, string | null>() : undefined
    const requestedPath = typeof args.path === 'string' ? args.path : undefined
    let proof: Proof | undefined
    let cutoff = 0
    let authority: Authority | undefined
    const program: ProgramOptions = {
      ...call.program,
      maxBytes,
      get version() {
        return freshVersion(proof) ?? null
      },
      pin: (origin) => {
        call.program?.pin?.(origin)
        authority = this.#pin(handle, receiver, origin)
        // New evidence published during the queue wait cannot authorize this mutation.
        cutoff = this.#proofSequence
        if (requestedPath !== undefined) proof = authority?.versions.get(requestedPath)
      },
      ...(memoryRoute === undefined
        ? {}
        : {
            [PROGRAM_MEMORY](bindings: readonly MemoryBinding[], port: MemoryPort) {
              const identity = pinMemoryRoute(memoryRoute, bindings[0], port, call.agentId)
              return identity === undefined ? undefined : new Map([[target, identity]])
            },
          }),
      ...(updates === undefined
        ? {}
        : {
            [PROGRAM_FS]: {
              read,
              ...(removing
                ? {
                    removal: {
                      versionFor(path) {
                        const candidate = authority?.versions.get(path)
                        return candidate !== undefined && candidate.sequence <= cutoff
                          ? freshVersion(candidate)
                          : undefined
                      },
                      descendants() {
                        if (authority === undefined) return undefined
                        // Keep target-native spellings. Only the node can match them to the tree it walks.
                        const now = performance.now()
                        const entries: Array<readonly [string, string]> = []
                        for (const candidate of authority.versions.values()) {
                          if (candidate.sequence <= cutoff && now < candidate.expiresAt) {
                            entries.push([candidate.path, candidate.version])
                          }
                        }
                        if (entries.length === 0) return undefined
                        const descendants = Object.fromEntries(entries)
                        if (programBytes(descendants) > MAX_PROGRAM_BYTES) {
                          throw new CoreError(
                            'result_too_large',
                            'recursive removal evidence exceeds the byte limit',
                            {
                              reason: 'program_bytes',
                            },
                          )
                        }
                        return descendants
                      },
                    },
                  }
                : {}),
              observations: {
                get: (_scope, path) => authority?.versions.get(path)?.version,
                record: (_scope, path, observed) => {
                  if (observed !== null || authority?.versions.has(path))
                    updates.set(path, observed)
                },
                clear: () => updates.clear(),
              },
            },
          }),
    }
    const context = {
      ...call,
      program,
      ...(memoryRoute === undefined || prepared === undefined
        ? {}
        : { checkOrigin: memoryFence(call, prepared) }),
      ...(kind === 'result' ? { checkMemorySnapshot: this.#snapshotCheck(call, generation) } : {}),
    }
    const execute = (name: string, input: object) => {
      const spec = this.#specs.get(name)
      if (spec === undefined) throw new Error(`missing tool spec ${name}`)
      return spec.execute(input, this.#core.contextFor(context))
    }

    if (descriptor.contract.adapter === 'mcp.list') {
      if (method === 'tools') validateArguments(descriptor.parameters, args)
      const catalog = await collectCatalog(maxBytes, (selector) =>
        execute(descriptor.contract.name, {
          ...args,
          target,
          ...(selector === undefined ? {} : { selector }),
        }),
      )
      if (method === 'tools') {
        const delivered = this.#surface(call, target, receiver, handle.memoryCheck, generation)
        const value = {
          builtin: [...delivered.methods].map(([name, { description }]) => ({
            name,
            description,
          })),
          mcp: catalog.servers,
        }
        return { value, program: programOf(value, maxBytes) }
      }
      return { value: catalog, program: programOf(catalog, maxBytes) }
    }
    if (method === 'describe') {
      const { name } = validateArguments(descriptor.parameters, args)
      if (typeof name !== 'string') throw new Error('describe requires a name')
      const separator = name.indexOf('/')
      if (separator !== -1) {
        const server = name.slice(0, separator)
        const toolName = name.slice(separator + 1)
        const outcome = await execute(MCP_DESCRIBE.name, { target, server, tool: toolName })
        const rendered = boundedResult(outcome, MCP_DESCRIBE.adapter, false, maxBytes)
        const data = rendered.program
        if (
          data?.status !== 'complete' ||
          !isRecord(data.value) ||
          this.#renderMcpSdk === undefined
        ) {
          return rendered
        }
        const tool = data.value.tool
        const sdk = await this.#renderMcpSdk(server, tool)
        const example = `target(${JSON.stringify(target)}).mcp[${JSON.stringify(server)}][${JSON.stringify(toolName)}](args)`
        return { ...rendered, program: programOf({ tool, sdk, example }, maxBytes) }
      }
      return executeContract(
        DESCRIBE,
        async () => {
          const delivered = this.#surface(call, target, receiver, handle.memoryCheck, generation)
          const found = delivered.methods.get(name)
          if (found === undefined) invalid('name', `method ${name} is not available on ${target}`)
          const value = {
            name,
            description: found.description,
            // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The Pkl schema is JSON with readonly arrays, unlike Json.
            parameters: found.parameters as unknown as Json,
          }
          return { value, program: programOf(value, maxBytes) }
        },
        { target, name },
        this.#core.contextFor(context),
        this.#core.targetStages,
      )
    }

    const input = memoryMethod ? { ...args, targets: [target] } : { ...args, target }
    const outcome = await execute(descriptor.contract.name, input)
    const bound = authority
    if (
      updates !== undefined &&
      bound !== undefined &&
      this.#authorities.get(target) === bound &&
      !call.signal.aborted &&
      !call.program?.budget?.signal.aborted &&
      !outcome.isError &&
      (!fileRead || outcome.program?.status === 'complete')
    ) {
      for (const [path, observed] of updates) this.#observe(bound, path, observed)
    }
    return boundedResult(
      outcome,
      descriptor.contract.adapter,
      args.run_in_background === true,
      maxBytes,
    )
  }
}
