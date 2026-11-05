/**
 * Delivery state of the context push.
 *
 * The push appends rules and a skill index to one `workspace open` result. Repeating
 * that on every later `open` of the same workspace would spend the conversation's
 * attention on text it already has, so delivery is remembered — but only as long
 * as the message it remembers delivering.
 *
 * The rule the lifetime follows is the one the LSP configuration hints already
 * learned: **a "already sent" record must never outlive the message it marks.**
 * A record that survives a compaction claims the model was told something it no
 * longer has, which is worse than a duplicate — it is silence from then on. So the
 * key is `agent × node identity × workspace` and the value is the content hash of
 * the rendered block:
 *
 * - first `open` of a workspace delivers it;
 * - a later `open` whose content hashes the same delivers nothing;
 * - content that changed (an edited `AGENTS.md`, an added skill) delivers again;
 * - `compaction/end` for that agent forgets what it delivered, so the next `open`
 *   delivers again into the context that no longer has it.
 *
 * The compaction reset is deliberately narrow, like the hints': it clears delivery
 * history only. There is nothing else here to lose, and nothing in flight is
 * cancelled — an `open` that lands just after a compaction may deliver once more,
 * which the hints accept for the same reason: a duplicate costs a little, silence
 * costs the reminder forever.
 *
 * Node identity, not node name, is the third key segment: a renamed or reinstalled
 * node must not inherit the previous machine's delivery history. `forgetNode` is
 * how an identity replacement drops it.
 */
import { createHash } from 'node:crypto'
import { gatherPush, type GatherInput } from '#src/push/gather'
import { renderPush } from '#src/push/render'

/** What one agent was last told about one workspace on one node identity. */
interface Delivered {
  readonly agentId: string
  readonly nodeId: string
  readonly workspace: string
  /** SHA-256 of the rendered block that was delivered. */
  readonly hash: string
}

/**
 * The push as the `workspace` tool uses it.
 *
 * `deliver` answers the block to append to the `open` result, or undefined when
 * this agent already has exactly this content. It never throws for a node or
 * store failure: every one of those is a note inside the rendered block.
 */
export interface PushDelivery {
  /**
   * Gather, render, and decide whether this agent needs to be told.
   * @param input - the node, workspace and store the push reads from.
   * @returns the block to append, or undefined when nothing changed.
   */
  deliver(input: GatherInput): Promise<string | undefined>
  /**
   * Forget one agent's deliveries after its earlier messages were compacted.
   * @param agentId - the agent whose history no longer contains them.
   */
  compacted(agentId: string): void
  /**
   * Forget one agent's deliveries because the agent is gone.
   * @param agentId - the disposed agent's id.
   */
  forgetAgent(agentId: string): void
  /**
   * Forget every delivery filed under one node identity.
   * @param nodeId - the identity being replaced.
   */
  forgetNode(nodeId: string): void
}

/** The dedupe key: one agent, one node identity, one workspace. */
function deliveryKey(agentId: string, nodeId: string, workspace: string): string {
  return JSON.stringify([agentId, nodeId, workspace])
}

/** Per-process delivery state for `workspace open` context pushes. */
export class ContextPush implements PushDelivery {
  readonly #delivered = new Map<string, Delivered>()

  async deliver(input: GatherInput): Promise<string | undefined> {
    const text = renderPush(await gatherPush(input))
    if (text === undefined) return undefined
    const key = deliveryKey(input.agentId, input.nodeId, input.workspace)
    const hash = createHash('sha256').update(text, 'utf8').digest('hex')
    if (this.#delivered.get(key)?.hash === hash) return undefined
    this.#delivered.set(key, {
      agentId: input.agentId,
      nodeId: input.nodeId,
      workspace: input.workspace,
      hash,
    })
    return text
  }

  compacted(agentId: string): void {
    this.#forget((record) => record.agentId === agentId)
  }

  forgetAgent(agentId: string): void {
    this.#forget((record) => record.agentId === agentId)
  }

  forgetNode(nodeId: string): void {
    this.#forget((record) => record.nodeId === nodeId)
  }

  /** Drop every delivery record a predicate selects. */
  #forget(predicate: (record: Delivered) => boolean): void {
    for (const [key, record] of this.#delivered) {
      if (predicate(record)) this.#delivered.delete(key)
    }
  }
}
