import { LspConfig } from 'arcanist'
import { describeError } from 'sigil'

import { CONFIG_FILE } from '#dsh-grimoire/lsp-hints/config'
import { AdviceLedger } from '#dsh-grimoire/lsp-hints/ledger'
import { exampleGroups, TABLE } from '#dsh-grimoire/lsp-hints/presets'
import { LSP_HINT_DEADLINE_MS, observe } from '#dsh-grimoire/lsp-hints/probe'
import { fileNameOf, offerBlocks, renderHint } from '#dsh-grimoire/lsp-hints/render'

import type { Logger } from '@deepseek-ai/cordis'
import type { Advisory, AdviceInput, AdviceProvider } from 'arcanist'

import type { Claim, ProbeScope } from '#dsh-grimoire/lsp-hints/ledger'
import type { ExampleGroup } from '#dsh-grimoire/lsp-hints/presets'
import type { Observation, RequestScope } from '#dsh-grimoire/lsp-hints/probe'
import type { RemoteLink } from '#dsh-grimoire/tools/link'

function requestScopeOf(input: AdviceInput): RequestScope {
  return {
    agentId: input.agentId,
    deadlineMs: input.deadlineMs ?? LSP_HINT_DEADLINE_MS,
    signal: input.signal,
  }
}

function groupsOf(observed: Observation, fileName: string | undefined): ExampleGroup[] {
  return exampleGroups({
    table: TABLE,
    declared: observed.config.declarations,
    present: observed.present.entries,
    // The render cap applies after delivered/pending groups are removed; a
    // capped list here would leave groups beyond it permanently unreachable.
    limit: Number.MAX_SAFE_INTEGER,
    ...(fileName === undefined ? {} : { fileName }),
  })
}

/**
 * LSP configuration advice.
 *
 * The process-wide LSP advice state — which agent was already told which group
 * for which node identity and workspace, and which probes are claiming groups
 * right now — belongs to {@link AdviceLedger}; this class only orchestrates
 * detection, rendering and delivery around it.
 *
 * A workspace starts with no language servers: weaved reads only the workspace's
 * own `.lsp.json`, and nothing is merged in from anywhere else. A visible
 * `lsp.json` is not read at all, so a workspace that has only one is treated
 * exactly like a workspace with no configuration file. That is correct but easy
 * to miss, so the `open` of a workspace and every successful `write`/`edit` carry
 * one `lsp-config` advisory: Arcanist checks — through the node's existing
 * `workspace.status`, `search.glob`, `fs.stat` and `fs.read` methods — which
 * bundled example presets match the root and which the workspace already
 * declares. The advisory rides beside the tool's value; nothing is appended to
 * the conversation and nothing is written to a node.
 *
 * Every path it reads is read through the node that triggered it: the `open`,
 * `write` or `edit` already resolved the node and workspace, and the advice
 * request names both plus the node identity they belong to. The connection is
 * resolved from that identity, never from the alias, so a replaced node is never
 * asked over the previous machine's socket. `workspace.status` is addressed by
 * name and needs only the node.
 *
 * The message is advice only. It is labelled `LSP CONFIG EXAMPLE — NOT APPLIED`,
 * it says the programs are examples that may differ per node, and nothing here
 * ever writes a file or starts a server. Advice never adds a wire method.
 *
 * Three shapes follow from what the workspace file says:
 *
 * * no file → a complete `{"servers": {…}}` document to create;
 * * a file without `servers` → the `servers` object to add, keeping its other
 * top-level fields;
 * * a file with `servers` → only the missing `"name": {…}` members to insert.
 *
 * Delivery is scoped to `agent × node identity × workspace × (alternativeGroup ??
 * serverName)`: an unchanged configuration, a later edit, or a `close`/`re-open`
 * does not reopen a delivered group. Forgetting the agent or node identity clears
 * that history; `compaction/end` clears only the compacted agent's delivered
 * groups so a later trigger can advise again. A probe reads the candidates before
 * it claims anything, and marks a group only when its advisory is returned, so a
 * trigger that finds nothing consumes nothing.
 */
export class LspConfigAdvice implements AdviceProvider {
  readonly #enabled: boolean
  readonly #link: (nodeId: string) => RemoteLink | undefined
  readonly #log: Logger
  /** The only owner of delivered history, pending claims and identity tokens. */
  readonly #ledger: AdviceLedger = new AdviceLedger()

  constructor(options: {
    /** `lsp.configHints`; when false, no detection request is made at all. */
    readonly enabled: boolean
    /** The connection one node identity is currently served by. */
    readonly link: (nodeId: string) => RemoteLink | undefined
    readonly log: Logger
  }) {
    this.#enabled = options.enabled
    this.#link = options.link
    this.#log = options.log
  }

  /**
   * One successful `open`, `write` or `edit`, turned into advice.
   *
   * The work happens inside the call that triggered it, because the tool's result
   * is where the advice has to be. Nothing here can fail that call: a missing
   * connection, an unreadable root or configuration, a cancelled probe and an
   * unexpected error all answer an empty list.
   * @param input - the facts the successful call offered.
   * @returns the advice for this trigger, or an empty list.
   */
  async collect(input: AdviceInput): Promise<readonly Advisory[]> {
    if (!this.#enabled) return []
    const link = this.#link(input.nodeId)
    if (link === undefined) return []
    const request = requestScopeOf(input)
    // Identity is pinned before the first await: an identity replaced while the
    // probe is in flight invalidates these tokens, and the result is dropped.
    const scope = this.#ledger.scope({
      agentId: input.agentId,
      nodeId: input.nodeId,
      workspace: input.workspace,
    })
    // The file name is what the example table's file types are matched against; an
    // `open` names no file, so its selection is driven by the root markers alone.
    const fileName = input.tool === 'workspace' ? undefined : fileNameOf(input.path ?? '')
    try {
      const observed = await observe(link, request, input.workspace)
      if (observed === undefined || !this.#ledger.current(scope)) return []
      const groups = groupsOf(observed, fileName)
      if (groups.length === 0) return []
      const advisory = this.#deliver(scope, groups, observed, input, fileName)
      return advisory === undefined ? [] : [advisory]
    } catch (error) {
      this.#log.warn(`arcanist: LSP configuration advice failed: ${describeError(error)}`)
      return []
    }
  }

  #deliver(
    scope: ProbeScope,
    groups: readonly ExampleGroup[],
    observed: Observation,
    input: AdviceInput,
    fileName: string | undefined,
  ): Advisory | undefined {
    let claim: Claim | undefined = this.#ledger.claim(scope, groups)
    if (claim === undefined) return undefined
    try {
      const text = renderHint({
        node: input.node,
        workspace: input.workspace,
        config: observed.config,
        groups: claim.groups,
        ...(fileName === undefined ? {} : { fileName }),
        mode: input.trigger === 'open' ? 'open' : 'mutation',
      })
      if (text === undefined) return undefined
      const advisory = new LspConfig({
        text,
        data: {
          node: input.node,
          workspace: input.workspace,
          path: CONFIG_FILE,
          mode: observed.config.mode,
          missing: claim.groups.flatMap((group) => group.members.map((member) => member.name)),
          example: offerBlocks(claim.groups, observed.config.mode === 'append-entries'),
        },
      })
      // This advisory is about to ride the tool's result, so this trigger consumes
      // exactly the groups it contains and no later trigger repeats them.
      this.#ledger.commit(claim)
      claim = undefined
      return advisory
    } finally {
      if (claim !== undefined) this.#ledger.release(claim)
    }
  }

  /**
   * Forget what this agent was told before compaction removed those messages.
   * Agent and node tokens and pending claims stay intact; advice that lands after
   * a compaction may therefore be given once more, which is cheaper than losing
   * the reminder forever.
   */
  compacted(agentId: string): void {
    this.#ledger.compacted(agentId)
  }

  /**
   * Drop every delivered group and pending claim one agent owns, and remove its
   * token so an in-flight probe for the previous agent cannot mark a later agent
   * that reuses the same id.
   */
  forgetAgent(agentId: string): void {
    this.#ledger.forgetAgent(agentId)
  }

  /**
   * Drop every delivered group and pending claim one node identity owns, and
   * remove its token. Called on identity replacement: the previous `node_id` no
   * longer names the machine behind the alias, so nothing filed under it may
   * answer again, and the identity is re-armed for the machine that replaced it.
   */
  forgetNode(nodeId: string): void {
    this.#ledger.forgetNode(nodeId)
  }
}
