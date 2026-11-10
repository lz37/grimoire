import type { Json } from '#arcanist/domain/errors'
import type { ContentPart } from '#arcanist/tools/outcome'

/**
 * Where a truncated or partial body continues.
 *
 * The node computes it, because only the node knows which real lines it kept and
 * which it did not. A host renders it; it never builds one itself, which is what
 * keeps selector grammar out of every caller.
 */
export interface Continuation {
  readonly tool: 'read' | 'result'
  readonly args: Readonly<Record<string, Json>>
}

/**
 * What a tool's `execute` hands back: the system value plus everything the model
 * sees around it.
 *
 * `text` is the raw body and `parts` are the blocks that follow it, in order: an
 * attachment, or a trailing text block a wrapper appended. `project` is the
 * single place that turns the pair into an outcome's ordered content. Keeping the body out of `parts` is what lets a later slice
 * measure it, fold it, or replace it with a pointer without every producer
 * knowing those rules.
 */
export interface Produced {
  readonly value: Json
  readonly text?: string
  readonly parts?: readonly ContentPart[]
  readonly isError?: boolean
}
