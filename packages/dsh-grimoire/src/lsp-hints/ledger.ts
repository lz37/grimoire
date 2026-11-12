import { MAX_EXAMPLE_GROUPS } from '#dsh-grimoire/lsp-hints/presets'

import type { ExampleGroup } from '#dsh-grimoire/lsp-hints/presets'

/** One group already delivered to one agent; kept until the agent or node is forgotten. */
interface DeliveredRecord {
  readonly agentId: string
  readonly nodeId: string
  readonly workspace: string
  readonly group: string
}

/**
 * One probe's standing: the tokens its agent and node identity were pinned to.
 *
 * A token is replaced only by forgetting its subject, so a probe captured before
 * one can neither deliver, mark, nor release a newer identity's claim.
 */
export interface ProbeScope {
  readonly agentId: string
  readonly nodeId: string
  readonly workspace: string
  readonly agentToken: symbol
  readonly nodeToken: symbol
}

/** One probe's claim over the groups it is about to advise; its identity is the record. */
export interface Claim {
  readonly scope: ProbeScope
  readonly groups: readonly ExampleGroup[]
}

/** The group key one advisory section is deduplicated by. */
function groupKey(agentId: string, nodeId: string, workspace: string, group: string): string {
  return JSON.stringify([agentId, nodeId, workspace, group])
}

/**
 * Which advisory groups were already delivered, and which probes are claiming
 * them right now.
 *
 * This is the only place those two records are written. A claim is the pending
 * record itself: `commit` and `release` recognise their own groups by the claim's
 * identity, so a claim that was overtaken by a cleanup cannot commit groups the
 * cleanup already reopened.
 *
 * Identity is what keeps a late probe honest. `scope` pins an agent and a node
 * identity to the tokens they carry right now, before the probe's first await;
 * `forgetAgent` and `forgetNode` drop those tokens, so the probe that outlives
 * one can neither deliver, mark, nor release state belonging to the identity
 * that replaced it.
 */
export class AdviceLedger {
  /** Agent token per live agent; removed by `forgetAgent`. */
  readonly #agents = new Map<string, symbol>()
  /** Node identity token per live identity; removed by `forgetNode`. */
  readonly #nodes = new Map<string, symbol>()
  /** Groups already delivered, keyed by agent/node/workspace/group. */
  readonly #delivered = new Map<string, DeliveredRecord>()
  /** Groups a probe is currently about to advise, same key space. */
  readonly #pending = new Map<string, Claim>()

  /**
   * Pin one agent and node identity to the tokens they carry right now.
   *
   * Must be called before the probe's first await: an identity replaced while the
   * probe is in flight invalidates its tokens, and `current` then says so.
   * @param input - the agent, the node identity, and the workspace they name.
   * @returns the scope every later ledger call for this probe carries.
   */
  scope(input: { agentId: string; nodeId: string; workspace: string }): ProbeScope {
    return {
      agentId: input.agentId,
      nodeId: input.nodeId,
      workspace: input.workspace,
      agentToken: this.#agentToken(input.agentId),
      nodeToken: this.#nodeToken(input.nodeId),
    }
  }

  /**
   * Whether a probe's agent and node tokens are both still current.
   * @param scope - the scope the probe pinned before its first await.
   * @returns false when the identity was forgotten while the probe was in flight.
   */
  current(scope: ProbeScope): boolean {
    return (
      this.#agents.get(scope.agentId) === scope.agentToken &&
      this.#nodes.get(scope.nodeId) === scope.nodeToken
    )
  }

  /**
   * Atomically claim the candidate groups that are neither delivered nor pending.
   *
   * Rechecks `current` itself: a check-then-claim window must not let a forgotten
   * identity claim groups under the identity that replaced it.
   * @param scope - the probe's pinned identity.
   * @param groups - the candidates, in render order.
   * @returns the claim to deliver, or undefined when nothing is free.
   */
  claim(scope: ProbeScope, groups: readonly ExampleGroup[]): Claim | undefined {
    if (!this.current(scope)) return undefined
    const free = groups
      .filter((group) => {
        const key = groupKey(scope.agentId, scope.nodeId, scope.workspace, group.key)
        return !this.#delivered.has(key) && !this.#pending.has(key)
      })
      .slice(0, MAX_EXAMPLE_GROUPS)
    if (free.length === 0) return undefined
    const claimed: Claim = { scope, groups: free }
    for (const group of free) {
      this.#pending.set(groupKey(scope.agentId, scope.nodeId, scope.workspace, group.key), claimed)
    }
    return claimed
  }

  /**
   * Turn a returned advisory into delivery history for every group it contained.
   * @param claim - the claim whose advisory rode the tool's result.
   */
  commit(claim: Claim): void {
    const { scope } = claim
    for (const group of claim.groups) {
      const key = groupKey(scope.agentId, scope.nodeId, scope.workspace, group.key)
      if (this.#pending.get(key) !== claim) continue
      this.#pending.delete(key)
      this.#delivered.set(key, {
        agentId: scope.agentId,
        nodeId: scope.nodeId,
        workspace: scope.workspace,
        group: group.key,
      })
    }
  }

  /**
   * Release a claim that did not produce advice.
   * @param claim - the claim whose groups stay undelivered.
   */
  release(claim: Claim): void {
    const { scope } = claim
    for (const group of claim.groups) {
      const key = groupKey(scope.agentId, scope.nodeId, scope.workspace, group.key)
      if (this.#pending.get(key) === claim) this.#pending.delete(key)
    }
  }

  /**
   * Forget what this agent was told before compaction removed those messages.
   * Agent and node tokens and pending claims stay intact; advice that lands after
   * a compaction may therefore be given once more, which is cheaper than losing
   * the reminder forever.
   * @param agentId - the agent whose delivered history is reopened.
   */
  compacted(agentId: string): void {
    this.#forgetDelivered((record) => record.agentId === agentId)
  }

  /**
   * Drop every delivered group and pending claim one agent owns, and remove its
   * token so an in-flight probe for the previous agent cannot mark a later agent
   * that reuses the same id.
   * @param agentId - the agent that is going away.
   */
  forgetAgent(agentId: string): void {
    this.#agents.delete(agentId)
    this.#cancel((claim) => claim.scope.agentId === agentId)
    this.#forgetDelivered((record) => record.agentId === agentId)
  }

  /**
   * Drop every delivered group and pending claim one node identity owns, and
   * remove its token. Called on identity replacement: the previous `node_id` no
   * longer names the machine behind the alias, so nothing filed under it may
   * answer again, and the identity is re-armed for the machine that replaced it.
   * @param nodeId - the node identity that was replaced.
   */
  forgetNode(nodeId: string): void {
    this.#nodes.delete(nodeId)
    this.#cancel((claim) => claim.scope.nodeId === nodeId)
    this.#forgetDelivered((record) => record.nodeId === nodeId)
  }

  /** The agent's current token, created on first use. */
  #agentToken(agentId: string): symbol {
    let token = this.#agents.get(agentId)
    if (token === undefined) {
      token = Symbol('agent')
      this.#agents.set(agentId, token)
    }
    return token
  }

  /** The node identity's current token, created on first use. */
  #nodeToken(nodeId: string): symbol {
    let token = this.#nodes.get(nodeId)
    if (token === undefined) {
      token = Symbol('node')
      this.#nodes.set(nodeId, token)
    }
    return token
  }

  /** Drop every pending claim a predicate selects. */
  #cancel(predicate: (claim: Claim) => boolean): void {
    for (const [key, claim] of this.#pending) {
      if (predicate(claim)) this.#pending.delete(key)
    }
  }

  /** Drop every delivered record a predicate selects. */
  #forgetDelivered(predicate: (record: DeliveredRecord) => boolean): void {
    for (const [key, record] of this.#delivered) {
      if (predicate(record)) this.#delivered.delete(key)
    }
  }
}
