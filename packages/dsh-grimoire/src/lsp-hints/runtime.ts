import { ADVICE_DEADLINE_MS, LspDiagnosticsAdvice } from 'arcanist'

import { LspConfigAdvice } from '#dsh-grimoire/lsp-hints/lsp-hints'

import type { Logger } from '@deepseek-ai/cordis'
import type { AdviceInput, AdviceProvider, Advisory } from 'arcanist'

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
 * Bound one configuration probe by the collection's own deadline so it cannot
 * hold diagnostics that already succeeded past the caller's advice backstop.
 * @param work - the configuration probe.
 * @param input - the collection's deadline and cancellation.
 * @returns the probe's advice, or an empty list when its budget is spent.
 */
function configWithinBudget(
  work: Promise<readonly Advisory[]>,
  input: AdviceInput,
): Promise<readonly Advisory[]> {
  const budget = input.deadlineMs ?? ADVICE_DEADLINE_MS
  const cutoff = Promise.withResolvers<readonly Advisory[]>()
  const stop = (): void => cutoff.resolve([])
  const timer = setTimeout(stop, Math.max(0, budget))
  if (input.signal.aborted) stop()
  else input.signal.addEventListener('abort', stop, { once: true })
  return Promise.race([work, cutoff.promise]).finally(() => {
    clearTimeout(timer)
    input.signal.removeEventListener('abort', stop)
  })
}

/**
 * Build the process-wide advice — LSP configuration and diagnostics, assembled.
 *
 * One instance serves the whole plugin process, because the facts it tracks —
 * which agent was already told which group for which node identity and
 * workspace, and which diagnostic snapshot already rode a result — are
 * process-wide, exactly like the connections they describe.
 *
 * The two families answer the same offer independently: the diagnostics advice
 * reads the mutation's own version receipts and the configuration advice reads
 * the workspace's declared servers and root markers. They run together because
 * neither is a prerequisite of the other, each is total (its own failures are
 * silence), and the advisory `order` — not arrival — decides where each sits in
 * the result. Diagnostics therefore precede a configuration suggestion that
 * happens to accompany them.
 *
 * The inputs are deliberately narrow: one link lookup by identity, two cleanup
 * registrations, and the log. No Context, no Agent and no scheduler is involved.
 * `enabled: false` keeps its documented meaning — it turns off detection of
 * configuration examples — and is not a switch over diagnostics, because the
 * contract declares those on their own condition: a workspace mutation whose
 * own result already named the servers and the version.
 * @param options - the switch, the log, the identity lookup, and the two cleanups.
 * @returns the provider to mount and the node-forget door.
 */
export function createLspAdvice(options: LspAdviceOptions): LspAdvice {
  const config = new LspConfigAdvice({
    enabled: options.enabled,
    link: options.link,
    log: options.log,
  })
  const diagnostics = new LspDiagnosticsAdvice({ link: options.link, log: options.log })
  options.onAgentDisposed((agentId) => {
    config.forgetAgent(agentId)
    diagnostics.forgetAgent(agentId)
  })
  options.onAgentCompacted((agentId) => config.compacted(agentId))
  return {
    /**
     * Both families answer every offer, in parallel; one may return nothing.
     *
     * Each provider already answers an empty list for a failure of its own, so
     * this join adds no policy beyond keeping a slow configuration probe from
     * holding diagnostics past the collection's deadline; it fixes the order the
     * two lists reach the result, which is the order the advisory `order` values
     * then sort.
     */
    provider: {
      async collect(input: AdviceInput): Promise<readonly Advisory[]> {
        const diagnosed = diagnostics.collect(input)
        const configured = configWithinBudget(config.collect(input), input)
        const [diagnosedAdvice, hintedAdvice] = await Promise.all([diagnosed, configured])
        return [...diagnosedAdvice, ...hintedAdvice]
      },
    },
    forgetNode: (nodeId) => {
      config.forgetNode(nodeId)
      diagnostics.forgetNode(nodeId)
    },
  }
}
