/**
 * The per-agent anchor: the default node/workspace.
 *
 * `replace` is a whole-set replacement, not a merge. Passing only `node` clears
 * `workspace`, and an empty call clears both. This is the one rule that keeps
 * the anchor predictable; a merge would let a stale workspace survive a node
 * change.
 */
import type { Anchor } from '#arcanist/domain/scope'

/** Read and replace one agent's anchor. */
export interface AnchorStore {
  get(agentId: string): Anchor
  replace(agentId: string, anchor: Anchor): Anchor
  delete(agentId: string): void
}

/** In-memory anchor store; the adapter owns inheritance and lifetime. */
export class MemoryAnchorStore implements AnchorStore {
  readonly #anchors = new Map<string, Anchor>()

  get(agentId: string): Anchor {
    return this.#anchors.get(agentId) ?? {}
  }

  replace(agentId: string, anchor: Anchor): Anchor {
    const next: Anchor = {
      ...(anchor.node === undefined ? {} : { node: anchor.node }),
      ...(anchor.workspace === undefined ? {} : { workspace: anchor.workspace }),
    }
    this.#anchors.set(agentId, next)
    return next
  }

  delete(agentId: string): void {
    this.#anchors.delete(agentId)
  }
}
