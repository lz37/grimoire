/**
 * Diagnostics a write or edit asks the language servers for.
 *
 * A mutation's own answer is final the moment the bytes are on disk: a slow or
 * broken server must never turn a successful write into a failed one. So the
 * tool reports the file result, and — only when the node's result carried BOTH
 * the workspace it associated and an `lsp` receipt — hands one pinned
 * `lsp.diagnostics` per receipt to the scheduler owned by the agent that made
 * the change.
 *
 * Delivery has two channels over the same task, the way a local editor reports
 * them. A notice that arrives inside {@link LSP_INLINE_BUDGET_MS} rides along
 * with the mutation result the model is about to read; one that needs longer
 * keeps running and is appended to that agent's conversation when it settles.
 * Each task is delivered on exactly one of the two, so an answer is never
 * repeated and never dropped, and neither channel can change or fail the
 * mutation result it accompanies.
 *
 * The job is pinned: the workspace, `server`, and document `version` the node
 * already queued for that file, so the answer describes the bytes the model just
 * wrote rather than whatever the server happens to be looking at later. A `ws/`
 * mutation therefore keeps its workspace-relative identity — naming the
 * workspace keeps the query inside the workspace whose servers were synced,
 * where sending the absolute result path would let the node re-associate it with
 * a deeper nested root. An `abs/` mutation has no workspace to name and sends
 * the path the node produced, so the node associates it with the deepest open
 * root, exactly as it associated the mutation's own result. `wait_ms` is the
 * same 1 s budget an explicit query uses; the request's own 60 s deadline still
 * bounds the whole call.
 *
 * A `gone` failure whose `data.reason` is `stale_lsp_version` means the version
 * this job asked about was superseded before it published. That is not a
 * failure the model can act on and the newer version's diagnostics belong to
 * somebody else's job, so the task ends silently. Every other failure is
 * reported as a short, actionable notice that says the file change succeeded —
 * including `lsp_unavailable`, whose remedy is to start a server on the node.
 *
 * Ownership is per agent, never global: each {@link LspScheduler} holds its own
 * controller and task sets, appends only to the agent that made the mutation,
 * and cancels and settles all of it when that agent is disposed or the plugin
 * unloads. No job is retried, and no failure rewrites the file result.
 */
import type { Logger } from '@deepseek-ai/cordis'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import {
  describeError,
  isSigilError,
  METHOD_LSP_DIAGNOSTICS,
  type LspDiagnosticsParams,
  type ProcessCapability,
  formatWorkspacePath,
} from 'sigil'
import { wireReason } from '#src/tools/fs/errors'
import type { RemoteFsDeps, RemoteLink } from '#src/tools/remote'
import {
  describeTarget,
  diagnosticsResult,
  formatDiagnosticsBody,
  LSP_DIAGNOSTICS_DEADLINE_MS,
  LSP_DIAGNOSTICS_WAIT_MS,
  REASON_STALE_LSP_VERSION,
  type DiagnosticsTarget,
  type LspServerFindings,
  type LspSyncReceipt,
} from '#src/tools/lsp/tool'
import type { RemoteToolHooks } from '#src/tools/hooks'

/**
 * How long a mutation waits for its diagnostics before reporting the file
 * result.
 *
 * The budget is short on purpose: it is the window in which an answer can still
 * belong to the call the model is reading. A server that needs longer is not
 * abandoned — its notice is appended to the same agent's conversation instead.
 */
export const LSP_INLINE_BUDGET_MS = 500

/** Everything a mutation tool needs to hand its receipt to the diagnostics scheduler. */
export interface RemoteMutationDeps extends RemoteFsDeps {
  /**
   * Whether a mutation should ask the node to format the file it wrote.
   *
   * This is the deployment's choice, not the model's: when it is absent or false the
   * request carries no `format` field at all, so the wire and the result are exactly
   * what they were before format-on-write existed. When it is true the node performs
   * one formatting pass inside the mutation, and the result reports what that pass did.
   */
  readonly formatOnWrite?: boolean
  /**
   * The scheduler owned by one agent, when that agent is installed.
   *
   * A lookup rather than one scheduler: the work belongs to the agent that will
   * receive the notice, and its lifetime is that agent's.
   */
  readonly lspSchedulerFor?: (agentId: string) => LspScheduler | undefined
  /**
   * Arcanist's hook surface, when this deployment wants configuration hints.
   *
   * A successful mutation only reports itself here; the check and the message are
   * the listener's, and a deployment without hints passes nothing.
   */
  readonly hooks?: RemoteToolHooks
}

/** One pinned query, already resolved to a live link, a workspace, and a version. */
export interface LspDiagnosticsJob extends DiagnosticsTarget {
  /** The mutation's live link; a later reconnect does not redirect this job. */
  readonly link: RemoteLink
  /** Node name, used only in failure messages. */
  readonly node: string
  /**
   * Path to send: relative to {@link workspace} when it is named, otherwise the
   * node's own canonical absolute path.
   */
  readonly requestPath: string
  /**
   * Workspace the mutation addressed, when it used the `ws/` form.
   *
   * Naming it is what keeps the query inside the workspace whose servers the
   * node already synced; an absolute path alone would be associated with the
   * deepest open root, which may be a nested workspace this file merely lives in.
   */
  readonly workspace?: string
  /** Roots the mutation was authorized against; the node re-checks the path. */
  readonly grantRoots: readonly string[]
  /** Process capabilities the mutation carried, so the query may start LSP. */
  readonly grantCapabilities: readonly ProcessCapability[]
  /** Server the mutation queued the document version for. */
  readonly server: string
  /** Document version that server will see. */
  readonly version: number
}

/** One started query and the channel its notice will be delivered on. */
interface DiagnosticsSlot {
  /** Settles after the notice was computed; it never rejects. */
  done: Promise<void>
  /** Whether the notice was computed; `text` is authoritative once true. */
  settled: boolean
  /** The notice, or undefined when this version deserves no message. */
  text: string | undefined
  /** Whether the inline budget ended before this query settled. */
  late: boolean
  /** Whether the notice reached the agent, so no channel can repeat it. */
  delivered: boolean
}

/** What one scheduler needs from its owner. */
export interface LspSchedulerOptions {
  /** Agent identity, used only as the audit label on the node request. */
  readonly agentId: string
  /** Receives one line when a job could not be started or delivered. */
  readonly log: Logger
  /** Append one message to this agent's conversation. */
  readonly append: (text: string) => void
}

/**
 * One agent's diagnostics work.
 *
 * `inline` starts one task per receipt, waits at most
 * {@link LSP_INLINE_BUDGET_MS}, and returns whatever notices arrived; the rest
 * keep running and are appended when they settle. The scheduler owns every
 * `AbortController` and task it creates; `dispose` aborts them, waits for them
 * to settle, and refuses new work. A task never rejects: every failure either
 * becomes one notice or ends silently, which is what keeps a detached task from
 * producing an unhandled rejection.
 */
export class LspScheduler {
  readonly #agentId: string
  readonly #log: Logger
  readonly #append: (text: string) => void
  readonly #controllers = new Set<AbortController>()
  readonly #tasks = new Set<Promise<void>>()
  #disposed = false

  /**
   * @param options - the owning agent, a logger, and its message sink.
   */
  constructor(options: LspSchedulerOptions) {
    this.#agentId = options.agentId
    this.#log = options.log
    this.#append = options.append
  }

  /**
   * Start one query per receipt and wait at most the inline budget for them.
   *
   * A query that settles inside the budget returns its notice for the caller to
   * attach to the mutation result; a query that is still running is handed over
   * to this scheduler and appends its own notice once it settles. The same
   * hand-over happens when the call is cancelled before the budget ends, because
   * a cancelled result never reaches the model and the notice would be lost.
   *
   * @param jobs - one pinned query per server the mutation queued.
   * @param signal - the mutation call's cancellation signal, when it has one.
   * @returns the notices that arrived in time, or undefined when none did.
   */
  async inline(
    jobs: readonly LspDiagnosticsJob[],
    signal?: AbortSignal,
  ): Promise<string | undefined> {
    if (this.#disposed || jobs.length === 0) return undefined
    const slots = jobs.map((job) => this.#start(job))
    await this.#awaitBudget(slots, signal)
    const cancelled = signal?.aborted === true
    const arrived: string[] = []
    for (const slot of slots) {
      if (slot.settled && !cancelled) {
        if (slot.text !== undefined) arrived.push(slot.text)
        continue
      }
      // Unsettled, or settled for a result nobody will read: this slot owns its
      // delivery from here. `#deliver` refuses a second delivery, so a notice
      // that raced the budget cannot be repeated.
      slot.late = true
      if (slot.settled) this.#deliver(slot)
    }
    return arrived.length === 0 ? undefined : arrived.join('\n\n')
  }

  /**
   * Cancel every running query and wait until all of them settled.
   *
   * @returns a promise that resolves after the owned work is quiescent.
   */
  async dispose(): Promise<void> {
    this.#disposed = true
    for (const controller of this.#controllers) controller.abort()
    await Promise.allSettled(this.#tasks)
  }

  /**
   * Wait until every query settled, the inline budget ended, or the call was
   * cancelled — whichever comes first.
   *
   * @param slots - the queries already started.
   * @param signal - the mutation call's cancellation signal, when it has one.
   */
  async #awaitBudget(slots: readonly DiagnosticsSlot[], signal?: AbortSignal): Promise<void> {
    const expired = Promise.withResolvers<void>()
    const timer = setTimeout(expired.resolve, LSP_INLINE_BUDGET_MS)
    // A pending budget must never be a reason for the process to stay alive.
    timer.unref()
    const cancelled = Promise.withResolvers<void>()
    let onAbort: (() => void) | undefined
    if (signal !== undefined) {
      onAbort = (): void => cancelled.resolve()
      if (signal.aborted) onAbort()
      else signal.addEventListener('abort', onAbort, { once: true })
    }
    // `allSettled`: no query outcome — not even a hypothetical rejection from
    // this side's own bookkeeping — may surface as a failure of the mutation.
    const settled = Promise.allSettled(slots.map((slot) => slot.done))
    try {
      await Promise.race([settled, expired.promise, cancelled.promise])
    } finally {
      clearTimeout(timer)
      if (signal !== undefined && onAbort !== undefined) {
        signal.removeEventListener('abort', onAbort)
      }
    }
  }

  /**
   * Start one pinned query under this scheduler's lifetime.
   *
   * @param job - the pinned link, workspace, path, server, and version.
   * @returns the slot whose `done` settles after the notice was computed.
   */
  #start(job: LspDiagnosticsJob): DiagnosticsSlot {
    const controller = new AbortController()
    this.#controllers.add(controller)
    const slot: DiagnosticsSlot = {
      done: Promise.resolve(),
      settled: false,
      text: undefined,
      late: false,
      delivered: false,
    }
    const done = this.#query(job, controller).then((text) => {
      this.#controllers.delete(controller)
      slot.settled = true
      slot.text = text
      if (slot.late) this.#deliver(slot)
    })
    slot.done = done
    this.#tasks.add(done)
    // Settled tasks leave the set so a long-lived agent does not accumulate
    // them; the derived promise is explicitly discarded and cannot reject.
    void done.then(
      () => this.#tasks.delete(done),
      () => this.#tasks.delete(done),
    )
    return slot
  }

  /**
   * Ask one server about one pinned version.
   *
   * @param job - the pinned query.
   * @param controller - this query's own cancellation.
   * @returns the notice, or undefined when this version deserves no message.
   */
  async #query(job: LspDiagnosticsJob, controller: AbortController): Promise<string | undefined> {
    try {
      const params: LspDiagnosticsParams = {
        path: job.requestPath,
        server: job.server,
        version: job.version,
        wait_ms: LSP_DIAGNOSTICS_WAIT_MS,
        ...(job.workspace === undefined ? {} : { workspace: job.workspace }),
      }
      const answer = diagnosticsResult(
        await job.link.request(METHOD_LSP_DIAGNOSTICS, params, {
          deadlineMs: LSP_DIAGNOSTICS_DEADLINE_MS,
          signal: controller.signal,
          grantRoots: job.grantRoots,
          grantCapabilities: job.grantCapabilities,
          agent: this.#agentId,
        }),
        job.node,
      )
      if (this.#disposed) return undefined
      const group = answer.servers.find((candidate) => candidate.server === job.server)
      return group === undefined
        ? formatMissingGroup(job, answer.version)
        : formatDiagnosticsNotice(job, answer.version, group)
    } catch (error) {
      if (this.#disposed || controller.signal.aborted) return undefined
      if (
        isSigilError(error) &&
        error.code === 'gone' &&
        wireReason(error) === REASON_STALE_LSP_VERSION
      ) {
        // This exact version will never publish: a newer document version
        // replaced it. Its diagnostics would describe bytes the model already
        // changed, so the job ends without a notice.
        this.#log.debug(
          `sigil: agent ${this.#agentId} skipped stale diagnostics for ${job.filePath} (${job.server}@${job.version})`,
        )
        return undefined
      }
      return formatDiagnosticsFailure(job, error)
    }
  }

  /**
   * Append one settled notice to the owning agent, at most once.
   *
   * @param slot - a slot whose notice was already computed.
   */
  #deliver(slot: DiagnosticsSlot): void {
    if (slot.delivered) return
    slot.delivered = true
    const text = slot.text
    if (text === undefined || this.#disposed) return
    try {
      this.#append(text)
    } catch (delivery) {
      this.#log.warn(
        `sigil: cannot deliver diagnostics notice to agent ${this.#agentId}: ${describeError(delivery)}`,
      )
    }
  }
}

/**
 * The per-agent schedulers one plugin instance routes diagnostics through.
 *
 * The map is a lookup table, not shared state: each entry is one agent's
 * scheduler, created with that agent's installation and retired with it. The
 * installer owns the lifecycle; this class only answers "which scheduler does
 * this agent use".
 */
export class LspSchedulers {
  readonly #byAgent = new Map<string, LspScheduler>()

  /**
   * Create and register one agent's scheduler.
   *
   * @param agentId - the owning agent.
   * @param options - the logger and message sink.
   * @returns the new scheduler, which the caller must hand to the installer.
   */
  create(agentId: string, options: { log: Logger; append: (text: string) => void }): LspScheduler {
    const scheduler = new LspScheduler({ agentId, ...options })
    this.#byAgent.set(agentId, scheduler)
    return scheduler
  }

  /**
   * The scheduler serving one agent.
   *
   * @param agentId - the agent that made the mutation.
   * @returns its scheduler, or undefined when that agent is not installed.
   */
  for(agentId: string): LspScheduler | undefined {
    return this.#byAgent.get(agentId)
  }

  /**
   * Forget one agent's scheduler; its owner disposes it.
   *
   * @param agentId - the agent being torn down.
   * @param scheduler - the instance that agent was using.
   */
  retire(agentId: string, scheduler: LspScheduler): void {
    if (this.#byAgent.get(agentId) === scheduler) this.#byAgent.delete(agentId)
  }
}

/**
 * What one successful mutation published, in the addresses the node answered
 * with.
 */
export interface MutationDiagnosticsChange {
  /** Live link the mutation used; a later reconnect does not redirect the job. */
  readonly link: RemoteLink
  /** Node name, for the model-facing addresses and the failure hints. */
  readonly node: string
  /** The `res://fs` address the model wrote, as it spelled it. */
  readonly filePath: string
  /**
   * Workspace the request named explicitly, when the path used the `ws/` form.
   *
   * Sending it with {@link requestPath} is what keeps the query inside the
   * workspace whose servers were synced, instead of letting the node
   * re-associate an absolute path with a deeper nested root.
   */
  readonly workspace?: string
  /** Roots the mutation was authorized against; the node re-checks the path. */
  readonly grantRoots: readonly string[]
  /** Process capabilities the mutation carried, so diagnostics may start LSP. */
  readonly grantCapabilities: readonly ProcessCapability[]
  /** Path the request sent: relative to {@link workspace}, or absolute. */
  readonly requestPath: string
  /** The node's own canonical path, used when no workspace was named. */
  readonly resultPath: string
  /** Workspace the node associated with the result; absent means no receipt. */
  readonly associated?: string
  /** One receipt per server the node queued this version for. */
  readonly receipts?: readonly LspSyncReceipt[]
}

/**
 * Ask every server a successful mutation queued about the bytes it published.
 *
 * Nothing here can fail or extend the mutation: a call without an agent, a
 * missing scheduler, an absent receipt, or a server that answers late only
 * decides whether a notice exists and which channel carries it.
 *
 * @param deps - the registry face that resolves the calling agent's scheduler.
 * @param exec - the mutation call's agent and cancellation signal.
 * @param change - the addresses and receipts the node's result carried.
 * @returns the notices that arrived inside the inline budget, or undefined.
 */
export async function mutationDiagnostics(
  deps: RemoteMutationDeps,
  exec: Pick<ToolRunContext, 'agent' | 'signal'>,
  change: MutationDiagnosticsChange,
): Promise<string | undefined> {
  const { receipts, associated, workspace } = change
  if (associated === undefined || receipts === undefined || receipts.length === 0) return undefined
  const scheduler =
    exec.agent === undefined ? undefined : deps.lspSchedulerFor?.(String(exec.agent.id))
  if (scheduler === undefined) return undefined
  const workspacePath = formatWorkspacePath({ node: change.node, name: associated })
  // A `ws/` mutation keeps its workspace-relative identity: the node resolves
  // the relative path inside the named workspace, so the answer comes from the
  // servers that were synced for it. An `abs/` mutation sends the path the node
  // produced and lets the node associate it, exactly as it associated the write.
  const requestPath = workspace === undefined ? change.resultPath : change.requestPath
  const jobs = receipts.map((receipt): LspDiagnosticsJob => ({
    link: change.link,
    node: change.node,
    filePath: change.filePath,
    workspacePath,
    requestPath,
    grantRoots: change.grantRoots,
    grantCapabilities: change.grantCapabilities,
    ...(workspace === undefined ? {} : { workspace }),
    server: receipt.server,
    version: receipt.version,
  }))
  return scheduler.inline(jobs, exec.signal)
}

/**
 * Format one delivered answer for the owning agent.
 * @param job - the query that produced it.
 * @param diagnostics - the projected diagnostics.
 * @returns a short notice naming the addresses, the server/version, and the findings.
 */
function formatDiagnosticsNotice(
  job: LspDiagnosticsJob,
  version: number,
  group: LspServerFindings,
): string {
  const target = describeTarget(job)
  if (group.error !== undefined) {
    return `LSP diagnostics for ${target} were not collected (${group.server}@${version}): ${group.error.code}: ${group.error.message}\n${failureHint(group.error.code)}`
  }
  return `LSP diagnostics for ${target} from ${group.server}@${version}: ${formatDiagnosticsBody(group.diagnostics)}`
}

/**
 * Format the answer a pinned server did not appear in.
 *
 * The node may answer with the other servers' groups when the pinned one
 * produced nothing; silence would read as "no diagnostics", which is a claim
 * this side cannot make.
 *
 * @param job - the query whose server is missing.
 * @param version - the shared document version the answer described.
 * @returns the notice text.
 */
function formatMissingGroup(job: LspDiagnosticsJob, version: number): string {
  return `LSP diagnostics for ${describeTarget(job)} were not collected (${job.server}@${version}): the node reported no group for that server.\nThe file change succeeded. Ask lsp diagnostics again if the server should have answered.`
}

/**
 * Format one failed query as an actionable notice.
 *
 * The first sentence always states that the file change itself succeeded: this
 * notice is appended after a mutation the model already got a result for, and it
 * must not read like a second, contradictory outcome.
 *
 * @param job - the query that failed.
 * @param error - whatever the request threw.
 * @returns the notice text.
 */
function formatDiagnosticsFailure(job: LspDiagnosticsJob, error: unknown): string {
  // A wire failure's message already begins with its code (`code: detail`), so
  // prefixing it again would read as two different errors.
  const code = isSigilError(error) ? error.code : undefined
  return `LSP diagnostics for ${describeTarget(job)} were not collected (${job.server}@${job.version}): ${describeError(error)}\n${failureHint(code)}`
}

/**
 * The remedy sentence for one failure, in the model's terms.
 * @param code - the wire failure identifier, when the value was one.
 * @returns one sentence telling the model what it can do next.
 */
function failureHint(code: string | undefined): string {
  switch (code) {
    case 'lsp_unavailable':
      return 'The file change succeeded. No language server tracks this file yet: opening or reloading a workspace reads .lsp.json but starts nothing, so start one on the node (or fix its configuration), then ask lsp diagnostics again.'
    case 'ws_unknown':
      return 'The file change succeeded. The node no longer associates that path with a workspace; check res://ws/<node> for the workspace list, then ask lsp diagnostics again.'
    case 'node_offline':
    case 'node_unknown':
      return 'The file change succeeded. The node is no longer reachable, so diagnostics were not collected; ask lsp diagnostics again after it reconnects.'
    case 'timeout':
      return 'The file change succeeded. The server did not answer within the budget; ask lsp diagnostics again once it has caught up.'
    default:
      return 'The file change succeeded; diagnostics were not collected. Ask lsp diagnostics again if the server should have answered.'
  }
}
