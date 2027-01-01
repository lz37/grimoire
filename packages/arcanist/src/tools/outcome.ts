import type { Facts } from 'sigil'

import type { Json } from '#arcanist/domain/errors'
import type { ImageAttachment } from '#arcanist/domain/image'
import type { Advisory } from '#arcanist/tools/advisory'

/**
 * One model-facing content part. An attachment names stored bytes; it never
 * carries them.
 *
 * The reference is kept whole rather than flattened into the part so a host can
 * hand it to its own content block unchanged: the store's reference is the
 * store's contract, and a projection that rebuilt it field by field would be a
 * second, silently narrower definition of it.
 */
export type ContentPart =
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'attachment'; readonly attachment: ImageAttachment }

/** Only the producer may issue a continuation. An MCP value is opaque application data. */
export interface Execution {
  readonly target: string
  readonly server?: string
  readonly tool?: string
  readonly method?: string
  readonly stored?: {
    readonly target: 'result'
    readonly path: string
    readonly selector: readonly string[]
  }
  /** The producer ran; a failed registration is not permission to replay it. */
  readonly storageError?: 'result_unavailable'
  /** Provenance comes from the transport, not nested tool data. */
  readonly recovery?: 'not_dispatched' | 'unknown' | 'in_progress' | 'read_only'
  /** MCP retention, without duplicating block descriptions already in the value. */
  readonly facts?: Pick<
    Facts,
    | 'bytes_seen'
    | 'bytes_kept'
    | 'total_lines'
    | 'head_dropped'
    | 'partial_first_line'
    | 'source_complete'
    | 'incomplete_reason'
  >
}

/**
 * Trusted, bounded summary of one tool result for context maintenance.
 *
 * The shape is the consumer's Evidence contract: a copyable result receipt and
 * opaque file coverage identity never live in model-facing text or business
 * data. Only producers attach it; the host persists it as `tool/result.meta.history`.
 */
export interface ToolHistory {
  readonly receipt?: string
  /** The model-visible result carries trusted state or references not covered by its main receipt. */
  readonly protect?: boolean
  readonly failed?: boolean
  readonly resource?: string
  readonly version?: string
  readonly selector?: string
  readonly complete?: boolean
}

/** What the projector hands to the host: a system value plus its model-visible projection. */
export interface ToolOutcome {
  readonly execution?: Execution
  readonly history?: ToolHistory
  readonly value: Json
  readonly content: readonly ContentPart[]
  readonly advisories: readonly Advisory[]
  readonly isError?: boolean
}
