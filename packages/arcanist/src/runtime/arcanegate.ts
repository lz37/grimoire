import {
  CAPABILITY_TRANSFER,
  REASON_ALREADY_EXISTS,
  REASON_STALE_VERSION,
  REASON_TRANSFER_PUBLICATION_UNKNOWN,
  TRANSFER_MAX_POSITION,
  TRANSFER_MAX_TIMEOUT_MS,
  TRANSFER_PATH_BYTES,
  abortTransfer,
  createUlid,
  isSigilError,
  transferChunkLength,
  transferDestination,
  transferSource,
} from 'sigil'

import { requireAgentAccess } from '#arcanist/domain/access'
import { CoreError } from '#arcanist/domain/errors'
import { isRecord } from '#arcanist/domain/json'
import { assertPathShape } from '#arcanist/domain/path'
import { authorizeTarget } from '#arcanist/domain/permissions'
import { parseTarget } from '#arcanist/domain/target'

import type {
  LinkRequestOptions,
  RequestBinding,
  TransferGitignore,
  TransferLink,
  TransferSide,
  TransferSkip,
} from 'sigil'

import type { AgentAccess } from '#arcanist/domain/access'
import type { FailureCode } from '#arcanist/domain/errors'
import type { ResolvedTarget, WorkspaceLocator } from '#arcanist/domain/target'
import type { TransferEndpoint, TransferInput } from '#arcanist/operations/arcanegate'
import type { Dispatch } from '#arcanist/runtime/dispatch'
import type { Origin } from '#arcanist/runtime/result-index'

export type { TransferLink } from 'sigil'

export const DEFAULT_TRANSFER_TIMEOUT_MS = 600_000
const ABORT_DEADLINE_MS = 1_000
const DETAIL_BYTES = 8 * 1024 * 1024
const DETACHED = new AbortController().signal

export interface TransferOptions {
  readonly dispatch: Dispatch
  readonly locator: WorkspaceLocator
  readonly link: ((nodeId: string) => TransferLink | undefined) | undefined
  readonly agent: string
  readonly session?: string
  readonly signal: AbortSignal
  readonly access: AgentAccess | undefined
}

export interface PreparedTransfer {
  readonly deadline: number
  check(): number
  readonly origins: readonly Origin[]
  run(signal: AbortSignal): Promise<TransferReport>
}

type Issue = {
  readonly code: FailureCode
  readonly message: string
  readonly reason?: string
  readonly side: TransferSide
  readonly path: string
}

export type TransferReceipt = {
  readonly from: TransferEndpoint
  readonly to: TransferEndpoint
  readonly status: 'completed' | 'failed' | 'partial' | 'unknown'
  readonly files: number
  readonly bytes: number
  readonly directories_created: number
  readonly directories_reused: number
  readonly skipped: number
  readonly skip_reasons: Partial<Record<TransferSkip, number>>
  readonly conflicts: number
  readonly gitignore?: TransferGitignore
  readonly unprocessed_entries?: number
  readonly failed?: Issue
  readonly unknown?: Issue
  readonly reconcile?: string
  readonly details_omitted?: number
  readonly cleanup_pending?: true
}

export interface TransferReport {
  readonly receipt: TransferReceipt
  readonly details?: string
}

type Remote = Exclude<ResolvedTarget, { kind: 'global' }>

interface Endpoint {
  readonly route: Dispatch
  readonly target: Remote
  readonly input: TransferEndpoint
  readonly link: TransferLink
  readonly generation: number
  readonly binding: RequestBinding
  readonly origin: Origin
}

/** Admit both independently, before a job or any RPC can start. */
export function prepareTransfer(input: TransferInput, options: TransferOptions): PreparedTransfer {
  const { agent, dispatch, locator, link, session, signal } = options
  const timeout = input.timeout_ms ?? DEFAULT_TRANSFER_TIMEOUT_MS
  if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > TRANSFER_MAX_TIMEOUT_MS) {
    throw new CoreError('bad_frame', `timeout_ms must be between 1 and ${TRANSFER_MAX_TIMEOUT_MS}`)
  }
  const deadline = performance.now() + timeout
  if (signal.aborted) throw cancelled(signal)
  const { permissions } = requireAgentAccess(options.access, agent)
  const resolve = (endpoint: TransferEndpoint): Remote => {
    const resolved = authorizeTarget(
      permissions,
      parseTarget(endpoint.target, ['node', 'workspace']),
      locator,
    )
    if (resolved.kind === 'global') throw new Error('transfer resolved a non-filesystem target')
    return resolved
  }
  const sourceTarget = resolve(input.from)
  const destinationTarget = resolve(input.to)
  const pin = (target: Remote, endpoint: TransferEndpoint): Endpoint => {
    assertPathShape(target, endpoint.path)
    if (Buffer.byteLength(endpoint.path) > TRANSFER_PATH_BYTES) {
      throw new CoreError(
        'path_invalid',
        'transfer path is empty, malformed or exceeds the path limit',
      )
    }
    // A foreground handoff ends the admitting call, not the transfer. The
    // fork still checks the same live agent and exact registration.
    const route = dispatch.fork(target, DETACHED)
    const origin = route.origin!
    const binding = route.binding(target.node)!
    if (
      target.kind === 'workspace' &&
      (binding.registration === undefined || origin.root === undefined)
    ) {
      throw new CoreError(
        'precondition_failed',
        'transfer requires an exact workspace registration',
        {
          reason: 'stale_registration',
        },
      )
    }
    const peer = link?.(binding.node_id)
    const generation = peer?.generation
    if (peer === undefined || generation === undefined || peer.lifetime.aborted) {
      throw offline(endpoint.target)
    }
    if (!peer.supports(CAPABILITY_TRANSFER)) {
      throw new CoreError('upstream_error', `${endpoint.target} did not advertise transfer`, {
        reason: 'transfer_unsupported',
      })
    }
    return { route, target, input: { ...endpoint }, link: peer, generation, binding, origin }
  }
  const from = pin(sourceTarget, input.from)
  const to = pin(destinationTarget, input.to)
  const include = [...(input.include ?? [])]
  const exclude = [...(input.exclude ?? [])]
  const overwrite = input.overwrite ?? false
  const gitignore = input.gitignore ?? false
  let started = false
  return {
    deadline,
    check: () => checkEndpoints([from, to], locator, link, deadline),
    origins: [from.origin, to.origin],
    run(active) {
      if (started) throw new Error('a prepared transfer cannot be run twice')
      started = true
      const gated = from.route.hasAgentUseGate || to.route.hasAgentUseGate
      return runTransfer({
        from,
        to,
        deadline,
        active,
        locator,
        link,
        agent,
        session,
        overwrite,
        gitignore,
        include,
        exclude,
        ...(gated
          ? {
              gate: (gateSignal: AbortSignal) => {
                const endpoints = [from, to]
                const nodes = [...new Set(endpoints.map((peer) => peer.target.node))]
                const holds = nodes.flatMap((node) => {
                  const peer = endpoints.find((endpoint) => endpoint.target.node === node)
                  if (peer === undefined || peer.link.lifetime.aborted) return []
                  const hold = peer.route.holdAgentUse(node, gateSignal)
                  return hold === undefined ? [] : [hold]
                })
                return holds.length === 0 ? undefined : Promise.all(holds).then(() => undefined)
              },
            }
          : {}),
      })
    },
  }
}

interface Execution {
  readonly from: Endpoint
  readonly to: Endpoint
  readonly deadline: number
  readonly active: AbortSignal
  readonly locator: WorkspaceLocator
  readonly link: TransferOptions['link']
  readonly agent: string
  readonly session?: string
  readonly overwrite: boolean
  readonly gitignore: boolean
  readonly include: string[]
  readonly exclude: string[]
  readonly gate?: (signal: AbortSignal) => Promise<void> | undefined
}

function checkEndpoints(
  endpoints: readonly Endpoint[],
  locator: WorkspaceLocator,
  link: TransferOptions['link'],
  deadline: number,
): number {
  for (const peer of endpoints) {
    peer.route.check()
    if (peer.target.kind === 'workspace') {
      const location = locator.locate(peer.target.workspace)
      if (location.kind !== 'unique' || location.node !== peer.target.node) {
        throw new CoreError('precondition_failed', 'transfer workspace binding changed', {
          reason: 'stale_registration',
        })
      }
    }
    if (
      peer.link.lifetime.aborted ||
      link?.(peer.binding.node_id) !== peer.link ||
      peer.link.generation !== peer.generation
    ) {
      throw offline(peer.input.target)
    }
  }
  const remaining = Math.ceil(deadline - performance.now())
  if (remaining <= 0) throw new CoreError('timeout', 'transfer deadline elapsed')
  return remaining
}

async function runTransfer(run: Execution): Promise<TransferReport> {
  const { from, to, deadline, active, agent, session, link, locator } = run
  const endpoints = [from, to] as const
  const signal = AbortSignal.any(
    from.link === to.link
      ? [active, from.link.lifetime]
      : [active, from.link.lifetime, to.link.lifetime],
  )
  const id = createUlid()
  const audit = { agent, ...(session === undefined ? {} : { session }) }
  const detail = new Details()
  const skipReasons: Partial<Record<TransferSkip, number>> = {}
  let expected: number | undefined
  let gitignore: TransferGitignore | undefined
  let processed = 0
  let files = 0
  let bytes = 0
  let directoriesCreated = 0
  let directoriesReused = 0
  let skipped = 0
  let sourceOpen = false
  let destinationOpen = false
  let publishing = false
  let side: TransferSide = 'source'
  let current: string | undefined
  let entryOutstanding = false
  let failure: Issue | undefined
  let unknown = false
  let conflict = false
  let cleanupPending = false

  const check = (): number => {
    if (active.aborted) throw cancelled(active)
    return checkEndpoints(endpoints, locator, link, deadline)
  }
  const options = (peer: Endpoint, deadlineMs = check()): LinkRequestOptions => ({
    ...audit,
    signal,
    binding: peer.binding,
    deadlineMs,
  })

  try {
    const gate = run.gate
    if (gate !== undefined) {
      check()
      const held = gate(signal)
      if (held !== undefined) await held
    }
    const sourceBudget = check()
    sourceOpen = true
    const opened = await transferSource(
      from.link,
      id,
      {
        op: 'open',
        path: from.input.path,
        timeout_ms: sourceBudget,
        gitignore: run.gitignore,
        include: run.include,
        exclude: run.exclude,
      },
      options(from, sourceBudget),
    )
    expected = opened.entries
    gitignore = opened.gitignore
    while (true) {
      side = 'source'
      current = undefined
      // oxlint-disable-next-line no-await-in-loop -- The source lane advances one accounted entry at a time.
      const next = await transferSource(from.link, id, { op: 'next' }, options(from))
      check()
      if (next.kind === 'done') {
        if (processed !== expected)
          throw malformed('source completed before its manifest was accounted for')
        break
      }
      if (processed >= expected) throw malformed('source returned more entries than its manifest')
      if (next.kind === 'skipped') {
        skipped += 1
        processed += 1
        skipReasons[next.reason] = (skipReasons[next.reason] ?? 0) + 1
        detail.add({ status: 'skipped', path: display(next.path), reason: next.reason })
        continue
      }
      const { entry } = next
      current = display(entry.path)
      entryOutstanding = true
      side = 'destination'
      if (!destinationOpen) {
        const destinationBudget = check()
        destinationOpen = true
        // oxlint-disable-next-line no-await-in-loop -- The destination lane must open before accepting its first entry.
        await transferDestination(
          to.link,
          id,
          {
            op: 'open',
            path: to.input.path,
            root_kind: opened.root_kind,
            timeout_ms: destinationBudget,
            local_source: from.link === to.link,
            overwrite: run.overwrite,
          },
          options(to, destinationBudget),
        )
      }
      if (entry.kind === 'file' && entry.bytes > TRANSFER_MAX_POSITION - bytes) {
        throw new CoreError(
          'overloaded',
          'selected files exceed the exact transfer byte-count limit',
        )
      }
      const prepare = options(to)
      publishing = entry.kind === 'directory'
      // oxlint-disable-next-line no-await-in-loop -- The destination must acknowledge this entry before it can receive chunks or advance.
      const ready = await transferDestination(to.link, id, { op: 'entry', entry }, prepare)
      publishing = false
      if (entry.kind === 'directory') {
        if (ready.kind !== 'directory') throw malformed('destination did not confirm a directory')
        if (ready.created) directoriesCreated += 1
        else directoriesReused += 1
      } else {
        let offset = 0
        while (offset < entry.bytes) {
          side = 'source'
          // oxlint-disable-next-line no-await-in-loop -- The next read depends on the previous acknowledged offset.
          const pulled = await transferSource(from.link, id, { op: 'chunk', offset }, options(from))
          const chunk = pulled.chunk
          const nextOffset = offset + transferChunkLength(chunk.base64)
          if (chunk.offset !== offset || nextOffset > entry.bytes) {
            throw malformed('source chunk does not match its requested file position')
          }
          side = 'destination'
          // oxlint-disable-next-line no-await-in-loop -- Do not advance the source offset before this write is acknowledged.
          const written = await transferDestination(
            to.link,
            id,
            { op: 'chunk', chunk },
            options(to),
          )
          if (written.offset !== nextOffset)
            throw malformed('destination acknowledged a different position')
          offset = nextOffset
        }
        // oxlint-disable-next-line no-await-in-loop -- Seal the staged destination bytes before releasing the source entry.
        await transferDestination(to.link, id, { op: 'seal' }, options(to))
        side = 'source'
        // oxlint-disable-next-line no-await-in-loop -- The source must seal this entry before the destination can publish it.
        await transferSource(from.link, id, { op: 'seal' }, options(from))
        side = 'destination'
        const commit = options(to) // Both authorizations are current after all staging and sealing.
        publishing = true
        // oxlint-disable-next-line no-await-in-loop -- Account for this publication before advancing the manifest.
        await transferDestination(to.link, id, { op: 'publish' }, commit)
        publishing = false
        files += 1
        bytes += entry.bytes
      }
      entryOutstanding = false
      processed += 1
    }
  } catch (error) {
    unknown =
      publishing &&
      isSigilError(error) &&
      (error.delivery === 'sent' || reasonOf(error) === REASON_TRANSFER_PUBLICATION_UNKNOWN)
    const interrupted = isSigilError(error) && error.code === 'cancelled'
    const disconnected = endpoints.find((peer) => peer.link.lifetime.aborted)
    const described =
      interrupted && active.aborted
        ? cancelled(active)
        : interrupted && disconnected !== undefined
          ? offline(disconnected.input.target)
          : error
    if (!unknown && disconnected && !active.aborted)
      side = disconnected === from ? 'source' : 'destination'
    failure = issue(described, side, current ?? '.')
    conflict =
      side === 'destination' &&
      (failure.code === 'path_invalid' ||
        failure.reason === REASON_ALREADY_EXISTS ||
        failure.reason === REASON_STALE_VERSION ||
        failure.reason === 'transfer_name_collision' ||
        failure.reason === 'transfer_type_conflict' ||
        failure.reason === 'transfer_overlap')
    detail.add({ status: unknown ? 'unknown' : conflict ? 'conflict' : 'failed', ...failure })
  } finally {
    const cleanup = (peer: Endpoint, peerSide: TransferSide) => {
      if (peer.link.lifetime.aborted) return undefined // The node ends its lanes at link loss.
      return abortTransfer(
        peer.link,
        { transfer_id: id, side: peerSide },
        {
          ...audit,
          binding: peer.binding,
          deadlineMs: ABORT_DEADLINE_MS,
        },
      )
    }
    const answers = await Promise.allSettled([
      sourceOpen ? cleanup(from, 'source') : undefined,
      destinationOpen ? cleanup(to, 'destination') : undefined,
    ])
    // No retry or redirect. A missed abort is also bounded by the original lease.
    cleanupPending = answers.some((result) => result.status === 'rejected')
  }

  return {
    receipt: {
      from: from.input,
      to: to.input,
      status: unknown
        ? 'unknown'
        : failure
          ? files > 0 || directoriesCreated > 0
            ? 'partial'
            : 'failed'
          : 'completed',
      files,
      bytes,
      directories_created: directoriesCreated,
      directories_reused: directoriesReused,
      skipped,
      skip_reasons: skipReasons,
      conflicts: conflict ? 1 : 0,
      ...(gitignore === undefined ? {} : { gitignore }),
      ...(expected === undefined
        ? {}
        : { unprocessed_entries: expected - processed - Number(entryOutstanding) }),
      ...(failure === undefined
        ? {}
        : unknown
          ? {
              unknown: failure,
              reconcile:
                'Inspect the destination path independently before any retry; the last publication may have completed.',
            }
          : { failed: failure }),
      ...(detail.omitted === 0 ? {} : { details_omitted: detail.omitted }),
      ...(cleanupPending ? ({ cleanup_pending: true } as const) : {}),
    },
    details: detail.finish(),
  }
}

class Details {
  readonly #lines: string[] = []
  #bytes = 0
  omitted = 0

  add(event: object): void {
    const line = JSON.stringify(event)
    const bytes = Buffer.byteLength(line) + 1
    if (this.#bytes + bytes > DETAIL_BYTES) {
      this.omitted += 1
      return
    }
    this.#bytes += bytes
    this.#lines.push(line)
  }

  finish(): string | undefined {
    return this.#lines.length === 0 ? undefined : this.#lines.join('\n')
  }
}

function display(path: readonly string[]): string {
  return path.length === 0 ? '.' : path.join('/')
}

function cancelled(signal: AbortSignal): CoreError {
  return signal.reason === 'timeout' ||
    (signal.reason instanceof Error && signal.reason.name === 'TimeoutError')
    ? new CoreError('timeout', 'transfer deadline elapsed')
    : new CoreError('cancelled', 'transfer cancelled')
}

function offline(target: string): CoreError {
  return new CoreError('node_offline', `${target} lost its pinned transfer connection`)
}

function malformed(message: string): CoreError {
  return new CoreError('bad_frame', message)
}

function reasonOf(error: { readonly data?: unknown }): string | undefined {
  return isRecord(error.data) && typeof error.data.reason === 'string'
    ? error.data.reason
    : undefined
}

function issue(error: unknown, side: TransferSide, path: string): Issue {
  if (error instanceof CoreError || isSigilError(error)) {
    const reason = reasonOf(error)
    return {
      code: error.code,
      message: error.message,
      side,
      path,
      ...(reason === undefined ? {} : { reason }),
    }
  }
  throw error
}
