import { CoreError } from '#arcanist/domain/errors'
import { assertPathShape } from '#arcanist/domain/path'
import {
  optionalBoolean,
  optionalString,
  optionalStrings,
  requiredString,
} from '#arcanist/operations/args'
import { operationScope } from '#arcanist/operations/scope'
import { READ_CAPABILITIES } from '#arcanist/selection/capabilities'
import { parseImageSelector } from '#arcanist/selection/core'
import { assertSelector } from '#arcanist/selection/schema'

import type { Operation } from '#arcanist/tools/pipeline'
import type { OperationTable } from '#arcanist/tools/registry'

function pathFor(args: Parameters<Operation>[0], ctx: Parameters<Operation>[1]) {
  const scope = operationScope(ctx)
  const path = requiredString(args, 'path')
  assertPathShape(scope, path)
  return { scope, path }
}

export const fsRead: Operation = async (args, ctx) => {
  const { scope, path } = pathFor(args, ctx)
  const selector = optionalStrings(args, 'selector')
  // One selector, one switch: an image token selects an image read and, for
  // rect/scale, the transform the node applies; every other selector is the
  // text grammar. Both refusals — a mixed selector and a malformed image token —
  // happen here, before the node is asked anything.
  const image = parseImageSelector(selector)
  if (!image.image) assertSelector(READ_CAPABILITIES['read.text'], selector)
  return ctx.fs.read(scope, path, {
    ...(selector === undefined ? {} : { selector }),
    mode: image.image ? 'img' : 'text',
  })
}

export const fsWrite: Operation = async (args, ctx) => {
  const { scope, path } = pathFor(args, ctx)
  return ctx.fs.write(scope, path, requiredString(args, 'content'))
}

export const fsEdit: Operation = async (args, ctx) => {
  const { scope, path } = pathFor(args, ctx)
  return ctx.fs.edit(scope, path, {
    oldString: requiredString(args, 'old_string'),
    newString: requiredString(args, 'new_string'),
    replaceAll: optionalBoolean(args, 'replace_all') ?? false,
  })
}

export const fsDelete: Operation = async (args, ctx) => {
  const { scope, path } = pathFor(args, ctx)
  return ctx.fs.delete(scope, path, optionalBoolean(args, 'recursive') ?? false)
}

export const fsGlob: Operation = async (args, ctx) => {
  const { scope, path } = pathFor(args, ctx)
  const selector = optionalStrings(args, 'selector')
  assertSelector(READ_CAPABILITIES.glob, selector)
  return ctx.fs.glob(scope, path, requiredString(args, 'pattern'), selector)
}

export const fsGrep: Operation = async (args, ctx) => {
  const { scope, path } = pathFor(args, ctx)
  const requestedMode = optionalString(args, 'mode')
  if (requestedMode !== undefined && requestedMode !== 'content' && requestedMode !== 'count') {
    throw new CoreError('bad_frame', 'mode must be content or count', {
      reason: 'invalid_params',
      field: 'mode',
    })
  }
  const mode = requestedMode ?? 'content'
  const selector = optionalStrings(args, 'selector')
  assertSelector(READ_CAPABILITIES[mode === 'count' ? 'grep.count' : 'grep.content'], selector)
  return ctx.fs.grep(scope, path, requiredString(args, 'pattern'), { mode, selector })
}

export const fsOperations: OperationTable = {
  'fs.read': fsRead,
  'fs.write': fsWrite,
  'fs.edit': fsEdit,
  'fs.delete': fsDelete,
  'fs.glob': fsGlob,
  'fs.grep': fsGrep,
}
