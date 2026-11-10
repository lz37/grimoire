/**
 * LSP configuration advice, assembled.
 *
 * This module is the part of the plugin that talks to the tool-result seam
 * rather than to nodes: it owns the bundled example table, the choice among those
 * examples, the state that decides whether an advisory was already given, and the
 * three doors that touch a lifetime at all — resolving the connection one node
 * identity is served by, and forgetting state when an Agent, its conversation, or
 * a node identity goes away. The tools themselves know none of this; they report
 * the neutral facts in the core's advice offers and this module decides what, if
 * anything, to say.
 *
 * One instance serves the whole plugin process, because the facts it tracks —
 * which agent was already told which group for which node identity and
 * workspace — are process-wide, exactly like the connections they describe.
 *
 * The inputs are deliberately narrow: one link lookup by identity, two cleanup
 * registrations, and the log. No Context, no Agent and no scheduler is involved,
 * so a deployment with `lsp.configHints: false` mounts one inert provider and
 * makes no request at all.
 */
import type { Logger } from '@deepseek-ai/cordis'
import type { AdviceProvider } from 'arcanist'
import { LspConfigAdvice } from '#dsh-grimoire/lsp-hints/lsp-hints'
import type { RemoteLink } from '#dsh-grimoire/tools/link'

/** Everything the advice reads from its owner. */
export interface LspAdviceOptions {
  /** `lsp.configHints`; when false, nothing is detected and nothing is said. */
  readonly enabled: boolean
  readonly log: Logger
  /**
   * The connection one node identity is currently served by.
   *
   * Identity, not the alias: a replaced node arrives with a new `node_id`, so a
   * probe filed under the previous one never reaches the new machine.
   */
  readonly link: (nodeId: string) => RemoteLink | undefined
  /**
   * Register a listener that runs when one Agent is disposed.
   *
   * The owner keeps the disposal event; the advice only needs the id, so a probe
   * that outlived an Agent cannot mark a later Agent that reuses it.
   */
  onAgentDisposed(listener: (agentId: string) => void): void
  /**
   * Register a listener for compaction removing this Agent's earlier messages.
   * Only delivered history is reopened; live probes and Agent identity stay put.
   */
  onAgentCompacted(listener: (agentId: string) => void): void
}

/** The face the host needs: the provider to mount, and one forget door. */
export interface LspAdvice {
  /** What the runtime port set carries, so every advised tool finds it. */
  readonly provider: AdviceProvider
  /** A node identity was replaced: nothing filed under the old one may answer. */
  forgetNode(nodeId: string): void
}

/**
 * Build the process-wide advice.
 *
 * The provider is safe to call for every successful call that offers a fact: an
 * instance built with `enabled: false` makes no request, and a probe that fails,
 * times out, or finds nothing answers an empty list without consuming anything it
 * could have advised later.
 * @param options - the switch, the log, the identity lookup, and the two cleanups.
 * @returns the provider to mount and the node-forget door.
 */
export function createLspAdvice(options: LspAdviceOptions): LspAdvice {
  const advice = new LspConfigAdvice({
    enabled: options.enabled,
    link: options.link,
    log: options.log,
  })
  options.onAgentDisposed((agentId) => advice.forgetAgent(agentId))
  options.onAgentCompacted((agentId) => advice.compacted(agentId))
  return {
    provider: advice,
    forgetNode: (nodeId) => advice.forgetNode(nodeId),
  }
}
