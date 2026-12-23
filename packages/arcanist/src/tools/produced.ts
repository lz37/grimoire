import type { Json } from '#arcanist/domain/errors'
import type { Advisory } from '#arcanist/tools/advisory'
import type { ContentPart, Execution } from '#arcanist/tools/outcome'

/**
 * What a tool's `execute` hands back: the system value plus everything the model
 * sees around it.
 *
 * `text` is the raw body and `parts` are the blocks that follow it, in order: an
 * attachment, or a trailing text block a wrapper appended. `project` is the
 * single place that turns the pair into an outcome's ordered content. Keeping the
 * body out of `parts` is what lets a later slice measure it, fold it, or replace
 * it with a pointer without every producer knowing those rules.
 *
 * `advisories` are suggestions the call itself produced, most notably the
 * structured repair that rides beside a failed call. The adapter appends what the
 * advice seam collects at the result exit; nothing here is folded into `text`.
 */
export interface Produced {
  readonly execution?: Execution
  readonly value: Json
  readonly text?: string
  readonly parts?: readonly ContentPart[]
  readonly advisories?: readonly Advisory[]
  readonly isError?: boolean
}
