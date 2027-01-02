import { CoreError } from '#arcanist/domain/errors'
import { formatTarget } from '#arcanist/domain/target'
import {
  optionalNumber,
  optionalString,
  optionalStrings,
  requiredString,
} from '#arcanist/operations/args'
import { pageFields, textProduced } from '#arcanist/render/text'
import { memoryUnavailable } from '#arcanist/runtime/memory'
import { READ_CAPABILITIES } from '#arcanist/selection/capabilities'
import { readLinePage } from '#arcanist/selection/core'
import { assertSelector } from '#arcanist/selection/schema'
import { PREVIEW_BYTES, storedHint, storedPreview } from '#arcanist/sources/result'
import { receiptHistory } from '#arcanist/tools/history'
import { programOf } from '#arcanist/tools/produced'

import type { MemoryRequest } from 'legendlore'

import type { Execution } from '#arcanist/tools/outcome'
import type { OperationContext, ValidatedArgs } from '#arcanist/tools/pipeline'
import type { Produced } from '#arcanist/tools/produced'
import type { OperationTable } from '#arcanist/tools/registry'

function nonBlank(value: string, field: string): string {
  if (/\S/u.test(value)) return value
  throw new CoreError('bad_frame', `${field} must not be blank`, {
    reason: 'invalid_arguments',
    field,
  })
}

function reference(args: ValidatedArgs): { id: string; revision: string } {
  return {
    id: nonBlank(requiredString(args, 'id'), 'id'),
    revision: nonBlank(requiredString(args, 'revision'), 'revision'),
  }
}

const FOLDED_START = /^folded:(\d+)(?:-|$)/u

/**
 * A shortened preview must not point back at the same oversized folded window.
 * Keep only as many folded rows as fit the display budget, starting where the
 * caller's folded preview began, so following the address yields readable pages
 * with their own continuation.
 */
function recoverySelector(
  selector: readonly string[] | undefined,
  text: string,
  maxBytes: number,
): string[] {
  let start = 1
  for (const token of selector ?? []) {
    const match = FOLDED_START.exec(token)
    if (match !== null) {
      start = Number(match[1])
      break
    }
  }
  let used = 0
  let count = 0
  for (const line of text.split('\n')) {
    const bytes = Buffer.byteLength(line) + (count === 0 ? 0 : 1)
    if (count > 0 && used + bytes > maxBytes) break
    used += bytes
    count += 1
  }
  return [`folded:${start}-${start + Math.max(count, 1) - 1}`]
}

async function execute(
  ctx: OperationContext,
  request: MemoryRequest,
  selector?: readonly string[],
): Promise<Produced> {
  if (ctx.dispatch === undefined || ctx.target === undefined) throw memoryUnavailable()
  let result = await ctx.dispatch.executeMemory(request)
  if (request.action === 'recall' && request.receipt !== undefined && result.items !== undefined) {
    const { items: _items, ...status } = result
    result = status
  }
  if (ctx.program !== undefined) {
    return { value: result, program: programOf(result, ctx.program.maxBytes) }
  }
  if (request.action !== 'recall') return textProduced(result, JSON.stringify(result))

  // One JSON record per logical line keeps multiline memory text in its record.
  const { items, ...receipt } = result
  const lines = [JSON.stringify(receipt)]
  for (const item of items ?? []) lines.push(JSON.stringify(item))
  const fullText = lines.join('\n')
  const page = readLinePage(fullText, selector, READ_CAPABILITIES['memory.recall'])
  const previewIncomplete = Buffer.byteLength(page.text) > PREVIEW_BYTES
  const overBudget = previewIncomplete || Buffer.byteLength(fullText) > PREVIEW_BYTES
  if (!overBudget && page.next_selector === undefined && !page.truncated) {
    return textProduced({ ...result, ...pageFields(page) }, page.text)
  }

  // The complete recall document is stored once; paging reads this snapshot
  // rather than repeating the query or observing later edits.
  const target = formatTarget(ctx.target)
  const published = await ctx.dispatch.publishMemorySnapshot(fullText)
  // `next_selector` belongs only to next_selectable contracts; a recall result
  // continues through the trusted result address instead.
  const { next_selector: _next, ...pageValue } = pageFields(page)
  if (published === undefined) {
    const failed = { storageError: 'result_unavailable' as const }
    const preview = storedPreview(page.text, failed, 'first-page', PREVIEW_BYTES)
    const execution: Execution = { target, storageError: 'result_unavailable' }
    const history = receiptHistory(undefined, false)
    return {
      value: {
        ...receipt,
        ...pageValue,
        truncated: true,
        storageError: 'result_unavailable',
      },
      execution,
      ...(history === undefined ? {} : { history }),
      text: `${preview}\nresult registration unavailable; this recall preview is incomplete and no result address was issued.`,
    }
  }
  const recovery = previewIncomplete
    ? recoverySelector(selector, page.text, PREVIEW_BYTES)
    : selector !== undefined && selector.length > 0
      ? [...selector]
      : ['folded:1-2000']
  const continuation =
    page.next_selector !== undefined && !previewIncomplete ? [...page.next_selector] : recovery
  const stored = {
    target: 'result' as const,
    path: published.path,
    selector: continuation,
  }
  const execution: Execution = { target, stored }
  const preview = storedPreview(page.text, execution, 'first-page', PREVIEW_BYTES)
  const label = page.next_selector !== undefined && !previewIncomplete ? 'next: ' : 'stored: '
  // Storing the snapshot does not make an upstream partial recall complete.
  const history = receiptHistory(execution, result.status !== 'partial')
  return {
    value: {
      ...receipt,
      ...pageValue,
      truncated: true,
      stored: {
        target: 'result' as const,
        path: published.path,
        selector: [...recovery],
      },
    },
    execution,
    ...(history === undefined ? {} : { history }),
    text: `${preview}\n${storedHint(execution, label)}`,
  }
}

export const memoryOperations: OperationTable = {
  'memory.recall': async (args, ctx) => {
    const query = optionalString(args, 'query')
    const limit = optionalNumber(args, 'limit')
    const receipt = optionalString(args, 'receipt')
    const match = optionalString(args, 'match')
    const selector = optionalStrings(args, 'selector')
    assertSelector(READ_CAPABILITIES['memory.recall'], selector)
    if (match !== undefined && match !== 'any' && match !== 'all') {
      throw new CoreError('bad_frame', 'match must be any or all', {
        reason: 'invalid_arguments',
        field: 'match',
      })
    }
    if (receipt !== undefined) {
      if (query !== undefined || limit !== undefined || match !== undefined) {
        throw new CoreError('bad_frame', 'receipt cannot be combined with query, limit, or match', {
          reason: 'invalid_arguments',
          field: 'receipt',
        })
      }
      return execute(ctx, { action: 'recall', receipt: nonBlank(receipt, 'receipt') }, selector)
    }
    return execute(
      ctx,
      {
        action: 'recall',
        ...(query === undefined ? {} : { query: nonBlank(query, 'query') }),
        ...(limit === undefined ? {} : { limit }),
        ...(match === undefined ? {} : { match }),
      },
      selector,
    )
  },
  'memory.retain': (args, ctx) =>
    execute(ctx, { action: 'retain', text: nonBlank(requiredString(args, 'text'), 'text') }),
  'memory.edit': (args, ctx) =>
    execute(ctx, {
      action: 'memory_edit',
      ...reference(args),
      text: nonBlank(requiredString(args, 'text'), 'text'),
    }),
  'memory.forget': (args, ctx) => execute(ctx, { action: 'forget', ...reference(args) }),
  'memory.delete': (args, ctx) => {
    const rawScope = args['scope']
    if (ctx.memory?.capabilities?.sourceDelete !== true) {
      if (rawScope !== undefined) {
        throw new CoreError('bad_frame', 'scope is not accepted by this memory provider', {
          reason: 'invalid_arguments',
          field: 'scope',
        })
      }
      return execute(ctx, { action: 'memory_delete', ...reference(args), scope: 'record' })
    }
    if (typeof rawScope !== 'string' || (rawScope !== 'record' && rawScope !== 'source')) {
      throw new CoreError('bad_frame', 'scope must be record or source', {
        reason: 'invalid_arguments',
        field: 'scope',
      })
    }
    return execute(ctx, { action: 'memory_delete', ...reference(args), scope: rawScope })
  },
}
