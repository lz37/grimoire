/**
 * Registry metadata as the model reads it.
 *
 * One projection backs every place a node row is reported — the `res` listing,
 * `res://node/<name>/meta`, and the `res://node` collection — so the same
 * registry snapshot is spelled the same way in all three, and a reader that
 * learned a field from one of them finds it in the others.
 */
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import type { NodeMeta } from 'sigil'

/**
 * Project wire metadata into a lossless JSON value.
 *
 * @param meta - registry metadata, generated from the protocol crate.
 * @returns a lossless JSON value.
 */
export function jsonNode(meta: NodeMeta): JsonValue {
  return {
    node_id: meta.node_id,
    name: meta.name,
    os: meta.os,
    arch: meta.arch,
    status: meta.status,
    capabilities: [...meta.capabilities],
    // Shell entries are opaque to this slice. The cast steps around TypeScript's
    // interface-vs-index-signature rule — a generated interface is never
    // *provably* indexable, though the wire only carries plain JSON here — and
    // the host still validates the whole value against the declared schema.
    shells: meta.shells as unknown as JsonValue,
    last_seen: meta.last_seen,
    // The row carries what the registry already bounded: one summary line and
    // the address of the full text. A listing must stay one line per node, so
    // the description itself is only ever a read away.
    description_summary: meta.description_summary,
    description_resource: meta.description_resource,
  }
}
