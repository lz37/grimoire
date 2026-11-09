/**
 * The `node_id -> link` index owned by one hub.
 *
 * The replacement decision is intentionally a map write: whoever attaches last
 * is the live link, and the displaced link is returned so the caller can tell
 * it why it lost. A stale close can only remove its own entry, never a newer
 * link that reused the same `node_id`.
 */
import type { SigilLink } from '#sigil/sigil/link'

/** Live links by admitted node identity. */
export class LinkDirectory {
  readonly #links = new Map<string, SigilLink>()

  /** Publish a link and return the one it displaced, if any. */
  attach(nodeId: string, link: SigilLink): SigilLink | undefined {
    const previous = this.#links.get(nodeId)
    this.#links.set(nodeId, link)
    return previous
  }

  /** Remove a link only while it still owns its node id. */
  detach(nodeId: string, link: SigilLink): void {
    if (this.#links.get(nodeId) === link) this.#links.delete(nodeId)
  }

  /** Resolve the live link for one admitted identity. */
  get(nodeId: string): SigilLink | undefined {
    return this.#links.get(nodeId)
  }

  /** Drop the index without closing links; the hub owns their lifetime. */
  clear(): void {
    this.#links.clear()
  }
}
