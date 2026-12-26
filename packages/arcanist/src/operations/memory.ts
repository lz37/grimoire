import { CoreError } from '#arcanist/domain/errors'
import { formatTarget } from '#arcanist/domain/target'
import {
  optionalNumber,
  optionalString,
  optionalStrings,
  requiredString,
} from '#arcanist/operations/args'
import { continuation, pageFields, pageText, textProduced } from '#arcanist/render/text'
import { memoryUnavailable } from '#arcanist/runtime/memory'
import { READ_CAPABILITIES } from '#arcanist/selection/capabilities'
import { readLinePage } from '#arcanist/selection/core'
import { assertSelector } from '#arcanist/selection/schema'
import { programOf } from '#arcanist/tools/produced'

import type { MemoryRequest } from 'legendlore'

import type { OperationContext, ValidatedArgs } from '#arcanist/tools/pipeline'
import type { Produced } from '#arcanist/tools/produced'
import type { OperationTable } from '#arcanist/tools/registry'

const MAX_TEXT_BYTES = 64 * 1024

function nonBlank(value: string, field: string): string {
  if (/\S/u.test(value)) return value
  throw new CoreError('bad_frame', `${field} must not be blank`, {
    reason: 'invalid_arguments',
    field,
  })
}

function textOf(args: ValidatedArgs): string {
  const text = requiredString(args, 'text')
  if (Buffer.byteLength(text) > MAX_TEXT_BYTES) {
    throw new CoreError('bad_frame', 'text exceeds 64 KiB of UTF-8', {
      reason: 'invalid_arguments',
      field: 'text',
      max_bytes: MAX_TEXT_BYTES,
    })
  }
  return nonBlank(text, 'text')
}

function reference(args: ValidatedArgs): { id: string; revision: string } {
  return {
    id: nonBlank(requiredString(args, 'id'), 'id'),
    revision: nonBlank(requiredString(args, 'revision'), 'revision'),
  }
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
  const page = readLinePage(lines.join('\n'), selector, READ_CAPABILITIES['memory.recall'])
  const next = continuation(page, 'recall', {
    target: formatTarget(ctx.target),
    ...(request.receipt === undefined ? {} : { receipt: request.receipt }),
    ...(request.query === undefined ? {} : { query: request.query }),
    ...(request.limit === undefined ? {} : { limit: request.limit }),
  })
  return textProduced({ ...result, ...pageFields(page) }, pageText(page, next))
}

export const memoryOperations: OperationTable = {
  'memory.recall': async (args, ctx) => {
    const query = optionalString(args, 'query')
    const limit = optionalNumber(args, 'limit')
    const receipt = optionalString(args, 'receipt')
    const selector = optionalStrings(args, 'selector')
    assertSelector(READ_CAPABILITIES['memory.recall'], selector)
    if (receipt !== undefined) {
      if (query !== undefined || limit !== undefined) {
        throw new CoreError('bad_frame', 'receipt cannot be combined with query or limit', {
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
      },
      selector,
    )
  },
  'memory.retain': (args, ctx) => execute(ctx, { action: 'retain', text: textOf(args) }),
  'memory.edit': (args, ctx) =>
    execute(ctx, { action: 'memory_edit', ...reference(args), text: textOf(args) }),
  'memory.forget': (args, ctx) => execute(ctx, { action: 'forget', ...reference(args) }),
  'memory.delete': (args, ctx) => {
    const scope = requiredString(args, 'scope')
    if (scope !== 'record' && scope !== 'source') {
      throw new Error('validated deletion scope is invalid')
    }
    return execute(ctx, { action: 'memory_delete', ...reference(args), scope })
  },
}
