import type { Advisory } from '#arcanist/tools/advisory'

/** The tool one offer came from. */
export type AdviceTool = 'workspace' | 'write' | 'edit'

/** Why one call is offering advice. */
export type AdviceTrigger = 'open' | 'mutation' | 'missing-server'

/**
 * One document version a mutation queued for a language server.
 *
 * The node's own answer names the servers it handed the new document to and the
 * exact version each will see, so an advice provider asks about the version this
 * mutation created instead of reading the file again or letting a later write
 * move the document under it.
 */
export interface AdviceDocumentSync {
  /** Language server the version was queued for, as the workspace names it. */
  readonly server: string
  /** Document version that server will see; monotonic per path. */
  readonly version: number
}

/** One fact a successful call offers to the deployment's advice provider. */
export interface AdviceOffer {
  /** The tool that succeeded. */
  readonly tool: AdviceTool
  /** Registry name the call addressed. */
  readonly node: string
  /** Stable identity of that node; the dedupe key names it, not the alias. */
  readonly nodeId: string
  /** Workspace alias, as the node answered with it. */
  readonly workspace: string
  /** The changed file in the calling target's spelling. */
  readonly path?: string
  /**
   * The same file relative to `workspace`, for RPCs that require a bound path.
   * This keeps the diagnostic request bound to the workspace that queued it.
   */
  readonly workspacePath?: string
  readonly trigger: AdviceTrigger
  /**
   * Versions this mutation queued for language servers, when it queued any.
   *
   * Absent when the node matched no workspace server for the document, which is
   * the same answer as "nothing to diagnose": a mutation outside a workspace
   * never carries one.
   */
  readonly lsp?: readonly AdviceDocumentSync[]
}

/** One collection request: the offer plus the call's own facts. */
export interface AdviceInput extends AdviceOffer {
  /** The agent whose call produced the offer. */
  readonly agentId: string
  /** The call's cancellation; a provider must stop its work when this aborts. */
  readonly signal: AbortSignal
  /**
   * Budget for this collection; omitted uses the provider's own. A provider
   * stops at its deadline and returns any advice already accepted.
   */
  readonly deadlineMs?: number
}

/**
 * Turns the facts of successful calls into advisories.
 *
 * `collect` is called at the result exit and never decides the tool's outcome:
 * a provider that fails, times out, or finds nothing contributes only what it
 * already accepted — possibly an empty list — and never an error.
 */
export interface AdviceProvider {
  collect(input: AdviceInput): Promise<readonly Advisory[]>
}

/**
 * Where a call's offers land, plus who may read them.
 *
 * A tool that succeeded still owes one more sentence — that a workspace was
 * opened, or that a mutation landed — to whatever wants to react to it. The
 * reaction is never part of the tool's own result body: the call records the
 * *facts* here, and the adapter turns them into advisories at the result exit,
 * where they ride beside the value instead of being appended to the conversation.
 *
 * Recording is the only thing a source does, and it is synchronous: it cannot
 * fail the call, and the provider is consulted only after the tool has produced
 * its result. Which facts are worth an advisory, whether one was already said,
 * and how it reads are all the provider's business — a deployment that mounts no
 * provider records nothing at all.
 */
export interface AdviceSeam {
  /** The deployment's provider; omitted means no advice is ever collected. */
  readonly provider?: AdviceProvider
  /** Facts this call offered, in the order they happened. */
  readonly offers: AdviceOffer[]
}

/** Budget one collection gets when the call itself carries none. */
export const ADVICE_DEADLINE_MS = 10_000
