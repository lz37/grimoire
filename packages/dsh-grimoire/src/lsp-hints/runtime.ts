/**
 * LSP configuration hints, assembled.
 *
 * This module is the part of the plugin that talks to Agents rather than to nodes:
 * it owns the bundled example table, the choice among those examples, the state
 * that decides whether a hint was already delivered, and the two doors that touch
 * an Agent at all — appending one user message and forgetting state when the
 * Agent goes away. The tools themselves know none of this; they report the
 * neutral facts in `tools/hooks` and this module decides what, if anything,
 * to say.
 *
 * One instance serves the whole plugin process, because the facts it tracks —
 * which agent was already told which group for which node identity and
 * workspace — are process-wide, exactly like the connections they describe.
 * Appending is the same door the sigil's own notices use: one user message into
 * one Agent's conversation, never a tool-schema change and never a second
 * message channel.
 *
 * The inputs are deliberately narrow. `agents` is only "who exists right now",
 * `onAgentDisposed` is only "tell me when one stops existing", and `log` is where
 * a failed append is reported. No Context, no tool registry and no scheduler is
 * involved, so a deployment without hints costs one inert instance and no
 * request at all.
 */
import type { Logger } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { LspConfigHints } from '#src/lsp-hints/lsp-hints'
import { describeError } from 'sigil'
import type { RemoteToolHooks } from '#src/tools/hooks'

/** What the hints may ask about the live Agents: who exists right now. */
export interface LspHintAgents {
  list(): readonly Agent[]
}

/** Everything the hints read from their owner. */
export interface LspHintOptions {
  /** `lsp.configHints`; when false, nothing is detected and nothing is said. */
  readonly enabled: boolean
  readonly log: Logger
  readonly agents: LspHintAgents
  /**
   * Register a listener that runs when one Agent is disposed.
   *
   * The owner keeps the disposal event; the hints only need the id, so a probe
   * that outlived an Agent cannot deliver into a later Agent that reuses it.
   */
  onAgentDisposed(listener: (agentId: string) => void): void
  /**
   * Register a listener for compaction removing this Agent's earlier messages.
   * Only delivered history is reopened; live probes and Agent identity stay put.
   */
  onAgentCompacted(listener: (agentId: string) => void): void
}

/** The face the transport layer needs: the hooks to install, and one forget door. */
export interface LspHints {
  /** What `res`, `write` and `edit` report to. */
  readonly hooks: RemoteToolHooks
  /** A node identity was replaced: nothing filed under the old one may answer. */
  forgetNode(nodeId: string): void
}

/**
 * Build the process-wide hints.
 *
 * The returned hooks are safe to call for every successful call: an instance
 * built with `enabled: false` makes no request, and a failed append is reported
 * as `false` to the hint state, which then consumes nothing and can retry on a
 * later trigger.
 * @param options - the hints switch, the log, and the narrow Agent capabilities.
 * @returns the hooks to install and the node-forget door.
 */
export function createLspHints(options: LspHintOptions): LspHints {
  /**
   * Append one message to one Agent; `false` means it did not reach a conversation.
   *
   * The Agent is looked up by id at the moment of delivery, so a message can only
   * ever reach the Agent that made the call — never a replaced one and never the
   * process as a whole.
   */
  const append = (agentId: string, text: string): boolean => {
    const agent = options.agents.list().find((candidate) => String(candidate.id) === agentId)
    if (agent?.inject === undefined) return false
    try {
      agent.inject(
        createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }),
      )
      return true
    } catch (error) {
      options.log.warn(
        `lsp-hints: cannot append an LSP configuration hint to agent ${agentId}: ${describeError(error)}`,
      )
      return false
    }
  }

  const hints = new LspConfigHints({ enabled: options.enabled, append, log: options.log })
  options.onAgentDisposed((agentId) => hints.forgetAgent(agentId))
  options.onAgentCompacted((agentId) => hints.compacted(agentId))
  return {
    hooks: hints,
    forgetNode: (nodeId) => hints.forgetNode(nodeId),
  }
}
