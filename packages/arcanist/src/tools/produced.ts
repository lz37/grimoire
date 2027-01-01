import { MAX_PROGRAM_BYTES } from 'sigil'

import type { Json } from '#arcanist/domain/errors'
import type { Advisory } from '#arcanist/tools/advisory'
import type { ContentPart, Execution, ToolHistory } from '#arcanist/tools/outcome'

/** Opted-in consumer data. `project` deliberately never forwards this field. */
export interface ProgramData {
  readonly status: 'complete' | 'partial' | 'limit'
  readonly value?: Json
  readonly reason?: string
}

/** Same measure as the node: bare UTF-8 for text and wire JSON for structured values. */
export function programBytes(value: Json): number {
  return Buffer.byteLength(typeof value === 'string' ? value : JSON.stringify(value))
}

export function programOf(value: Json, maxBytes: number | undefined): ProgramData | undefined {
  if (maxBytes === undefined) return undefined
  const limit = Math.min(maxBytes, MAX_PROGRAM_BYTES)
  return limit > 0 && programBytes(value) <= limit
    ? { status: 'complete', value }
    : { status: 'limit', reason: 'program_bytes' }
}

/** Only call on a typed protocol envelope, never on the tool's business value. */
export function withProgram<T extends object>(
  result: T,
  produce: (display: T, program: ProgramData | undefined) => Produced,
): Produced {
  if (!Object.hasOwn(result, 'program')) return produce(result, undefined)
  const { program, ...display } = result as T & { readonly program?: ProgramData }
  const output = produce(display as T, program)
  return program === undefined ? output : { ...output, program }
}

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
  readonly program?: ProgramData
  /** Trusted producer facts for run receipts, never projected as guest or model data. */
  /** Producer metadata kept outside stored program output. */
  readonly trustedSuffix?: string
  readonly cancelled?: boolean
  readonly programReceipt?: {
    readonly body?: string
    readonly job?: string
    readonly facts?: Execution['facts']
  }
  readonly execution?: Execution
  /** Trusted context-maintenance facts, never derived from text or guest values. */
  readonly history?: ToolHistory
  readonly value: Json
  readonly text?: string
  readonly parts?: readonly ContentPart[]
  readonly advisories?: readonly Advisory[]
  readonly isError?: boolean
}
