import { FS_WATCH_TTL_MS, MAX_PROGRAM_BYTES, REASON_WATCH_EXPIRED } from 'sigil'

import { CoreError } from '#arcanist/domain/errors'
import { isRecord } from '#arcanist/domain/json'
import { parseTarget } from '#arcanist/domain/target'
import { collectCatalog, sameOrigin, staleTarget } from '#arcanist/program/catalog'
import { PROGRAM_FS } from '#arcanist/program/context'
import { DESCRIBE, MCP_DESCRIBE, RECEIVER_METHODS } from '#arcanist/program/methods'
import { executeContract, validateArguments } from '#arcanist/tools/pipeline'
import { programBytes, programOf } from '#arcanist/tools/produced'

import type { Json } from '#arcanist/domain/errors'
import type { ProgramOrigin } from '#arcanist/program/catalog'
import type { ProgramOptions } from '#arcanist/program/context'
import type { Receiver } from '#arcanist/program/methods'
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
  readonly #renderMcpSdk?: ProgramSessionOptions['renderMcpSdk']
  readonly #handles = new Map<number, Handle>()
  readonly #authorities = new Map<string, Authority>()
  readonly #proofs = new Set<Proof>()
  #proofBytes = 0
  #proofSequence = 0
  #agentId?: string

  constructor(core: Arcanist, options: ProgramSessionOptions = {}) {
    this.#core = core
    this.#specs = new Map(core.toolSpecs.map((spec) => [spec.name, spec]))
    this.#renderMcpSdk = options.renderMcpSdk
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

  async invoke(call: CallContext, request: ProgramRequest): Promise<Produced> {
    const { handle: id, target, method, args } = request
    if (!Number.isSafeInteger(id) || id < 0) invalid('handle', 'invalid target receiver handle')
    if (!isRecord(args)) invalid('args', 'program method arguments must be an object')
    const prototype = Reflect.getPrototypeOf(args)
    if (prototype !== null && prototype !== Object.prototype) {
      invalid('args', 'program method arguments must be a plain object')
    }
    const kind = target === 'result' ? 'result' : parseTarget(target).kind
    const receiver = kind === 'workspace' ? 'ws' : kind
    const methods = RECEIVER_METHODS[receiver]
    const descriptor = methods.get(method)
    if (descriptor === undefined)
      invalid('method', `method ${method} is not available on ${target}`)
    if (Object.hasOwn(args, 'target')) invalid('target', 'the receiver already selects the target')
    if (kind !== 'result' && Object.hasOwn(args, 'selector')) {
      invalid('selector', 'display selectors are only allowed on result.read')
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
    const context = { ...call, program }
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
      const value = (method === 'tools'
        ? {
            builtin: [...methods].map(([name, { description }]) => ({ name, description })),
            mcp: catalog.servers,
          }
        : catalog) as unknown as Json
      return { value, program: programOf(value, maxBytes) }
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
          const found = methods.get(name)
          if (found === undefined) invalid('name', `method ${name} is not available on ${target}`)
          const value = {
            name,
            description: found.description,
            parameters: found.parameters,
          } as unknown as Json
          return { value, program: programOf(value, maxBytes) }
        },
        { target, name },
        this.#core.contextFor(context),
        this.#core.targetStages,
      )
    }

    const outcome = await execute(descriptor.contract.name, { ...args, target })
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
