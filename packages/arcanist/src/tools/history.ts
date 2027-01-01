import { createHash } from 'node:crypto'

import type { Execution, ToolHistory } from '#arcanist/tools/outcome'
import type { Produced } from '#arcanist/tools/produced'

/** The default text window every read surface opens when no selector is sent. */
const DEFAULT_SELECTOR = 'folded:1-2000'
const SELECTOR_MAX = 256
const RECEIPT_MAX = 1024
const SHORT_MAX = 128

function digest(text: string): string {
  return createHash('sha256').update(text).digest('hex')
}

/** Copyable read arguments for one stored result, the one model-facing address form. */
export function resultReadContinuation(path: string, selector: readonly string[]): string {
  return `read { target: "result", path: ${JSON.stringify(path)}, selector: ${JSON.stringify(selector)} }`
}

/** Keep only contract fields with bounded values; never persist an untrusted value object. */
export function historyOf(input: unknown): ToolHistory | undefined {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) return undefined
  const record = input as Record<string, unknown>
  const text = (name: string, max: number): string | undefined => {
    const value = record[name]
    return typeof value === 'string' && value.length > 0 && Buffer.byteLength(value) <= max
      ? value
      : undefined
  }
  const receipt = text('receipt', RECEIPT_MAX)
  const resource = text('resource', SHORT_MAX)
  const version = text('version', SHORT_MAX)
  const selector = text('selector', SELECTOR_MAX)
  const failed = record['failed'] === true ? true : undefined
  const complete = typeof record['complete'] === 'boolean' ? record['complete'] : undefined
  const history: ToolHistory = {
    ...(receipt === undefined ? {} : { receipt }),
    ...(record['protect'] === true ? { protect: true } : {}),
    ...(failed === undefined ? {} : { failed }),
    ...(resource === undefined ? {} : { resource }),
    ...(version === undefined ? {} : { version }),
    ...(selector === undefined ? {} : { selector }),
    ...(complete === undefined ? {} : { complete }),
  }
  return Object.keys(history).length === 0 ? undefined : history
}

/** Merge producer metadata with failure and the canonical stored receipt, if any. */
export function resultHistory(
  produced: Pick<Produced, 'isError' | 'execution' | 'history' | 'programReceipt'>,
): ToolHistory | undefined {
  const base: ToolHistory = historyOf(produced.history) ?? {}
  const stored = produced.execution?.stored
  const receipt =
    stored === undefined ? base.receipt : resultReadContinuation(stored.path, stored.selector)
  // Start receipts are trusted producer metadata; the stored tail is not a job control handle.
  const started = produced.programReceipt?.job !== undefined
  const recovery = {
    ...(receipt === undefined ? {} : { receipt }),
    ...(base.protect || started ? { protect: true } : {}),
  }
  if (produced.isError === true || base.failed === true) {
    return historyOf({ ...recovery, failed: true, complete: false })
  }
  return historyOf({ ...base, ...recovery, ...(started ? { complete: false } : {}) })
}

/** Canonical selector token string; absent and empty selectors share the default window. */
export function readSelectorKey(selector: readonly string[] | undefined): string {
  const tokens = selector === undefined || selector.length === 0 ? [DEFAULT_SELECTOR] : selector
  const text = [...new Set(tokens)].toSorted().join(' ')
  return text.length <= SELECTOR_MAX ? text : `s1:${digest(text)}`
}

/**
 * Opaque identity of one physical file on one resolved target.
 *
 * The hash input carries the authenticated node, the resolved workspace binding
 * and the node-canonical absolute path. None of those raw values enter result
 * metadata, and a different node, registration, root or path never matches.
 */
export function fileResource(input: {
  readonly kind?: 'node' | 'workspace'
  readonly nodeId?: string
  readonly root?: string
  readonly registration?: string
  readonly path: string
}): string | undefined {
  if (input.nodeId === undefined || input.nodeId.length === 0 || input.path.length === 0)
    return undefined
  const identity = JSON.stringify([
    'file',
    input.kind ?? null,
    input.nodeId,
    input.root ?? null,
    input.registration ?? null,
    input.path,
  ])
  return `f1:${digest(identity)}`
}

/** Opaque identity of one host-global file, distinct from every node file. */
export function globalFileResource(file: string): string | undefined {
  if (file.length === 0) return undefined
  return `g1:${digest(JSON.stringify(['global', file]))}`
}

/**
 * Coverage metadata for one successful text file read.
 *
 * Only a physical target resolved during the call yields identity. Incomplete
 * pages keep the identity and version with `complete: false` so they are never
 * mistaken for a whole read; a failed or missing identity produces nothing.
 */
export function fileReadHistory(input: {
  readonly resource: string | undefined
  readonly version: string | undefined
  readonly selector: string
  readonly complete: boolean
}): ToolHistory | undefined {
  if (input.resource === undefined || input.version === undefined) return undefined
  return historyOf({
    resource: input.resource,
    version: input.version,
    selector: input.selector,
    complete: input.complete,
  })
}

/** History for a canonical stored result; a missing address keeps only failure/completeness. */
export function receiptHistory(
  execution: Pick<Execution, 'stored'> | undefined,
  complete: boolean,
  failed = false,
): ToolHistory | undefined {
  const stored = execution?.stored
  const whole = !failed && complete
  if (stored === undefined) {
    return failed || !whole
      ? historyOf({ ...(failed ? { failed: true } : {}), complete: false })
      : undefined
  }
  return historyOf({
    receipt: resultReadContinuation(stored.path, stored.selector),
    ...(failed ? { failed: true } : {}),
    complete: whole,
  })
}
