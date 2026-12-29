import { CoreError } from '#arcanist/domain/errors'
import { globalFilePath, isGlobalDirectoryPath } from '#arcanist/domain/global'
import { assertPathShape } from '#arcanist/domain/path'
import {
  optionalBoolean,
  optionalString,
  optionalStrings,
  requiredString,
} from '#arcanist/operations/args'
import { readStored } from '#arcanist/operations/result'
import { operationScope } from '#arcanist/operations/scope'
import { programFs } from '#arcanist/program/context'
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

/** The global virtual fs is relative to its own root; no node path rules apply. */
function globalPath(args: Parameters<Operation>[0]): string {
  const path = requiredString(args, 'path')
  assertPathShape({ node: 'global', workspace: 'global' }, path)
  return path
}

function isGlobalDirectory(path: string): boolean {
  return path === '.' || path === './' || path.endsWith('/')
}

export const fsRead: Operation = async (args, ctx) => {
  if (args['target'] === 'result') return readStored(args, ctx)
  const selector = optionalStrings(args, 'selector')
  if (ctx.bridge?.files !== undefined) assertSelector(READ_CAPABILITIES['read.text'], selector)
  if (ctx.target?.kind === 'global') {
    const path = globalPath(args)
    const kind = ctx.bridge?.files === undefined ? programFs(ctx)?.read : 'file'
    if (
      kind === 'directory' ||
      (kind === undefined &&
        (isGlobalDirectory(path) ||
          (globalFilePath(path) === undefined && isGlobalDirectoryPath(path))))
    ) {
      assertSelector(READ_CAPABILITIES['global.list'], selector)
      return ctx.global.list(path, selector)
    }
    const image = parseImageSelector(selector)
    if (image.image) {
      throw new CoreError('path_invalid', 'the global layer is text only; images need a node', {
        reason: 'illegal_on_target',
        detail: 'image_on_global',
      })
    }
    assertSelector(READ_CAPABILITIES['global.read'], selector)
    return ctx.global.read(path, selector)
  }
  const { scope, path } = pathFor(args, ctx)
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
  if (ctx.target?.kind === 'global') {
    return ctx.global.write(globalPath(args), requiredString(args, 'content'))
  }
  const { scope, path } = pathFor(args, ctx)
  return ctx.fs.write(scope, path, requiredString(args, 'content'))
}

export const fsEdit: Operation = async (args, ctx) => {
  const op = {
    oldString: requiredString(args, 'old_string'),
    newString: requiredString(args, 'new_string'),
    replaceAll: optionalBoolean(args, 'replace_all') ?? false,
  }
  if (ctx.target?.kind === 'global') {
    return ctx.global.edit(globalPath(args), op)
  }
  const { scope, path } = pathFor(args, ctx)
  return ctx.fs.edit(scope, path, op)
}

export const fsDelete: Operation = async (args, ctx) => {
  const recursive = optionalBoolean(args, 'recursive') ?? false
  if (ctx.target?.kind === 'global') {
    if (recursive) {
      throw new CoreError('bad_frame', 'the global layer deletes one key, not a tree', {
        reason: 'invalid_params',
        field: 'recursive',
      })
    }
    return ctx.global.delete(globalPath(args))
  }
  const { scope, path } = pathFor(args, ctx)
  return ctx.fs.delete(scope, path, recursive)
}

function searchRoot(args: Parameters<Operation>[0], ctx: Parameters<Operation>[1]) {
  const scope = operationScope(ctx)
  const path = optionalString(args, 'path')
  if (path !== undefined) assertPathShape(scope, path)
  return { scope, path }
}

export const fsGlob: Operation = async (args, ctx) => {
  const { scope, path } = searchRoot(args, ctx)
  const selector = optionalStrings(args, 'selector')
  assertSelector(READ_CAPABILITIES.glob, selector)
  return ctx.fs.glob(scope, path, requiredString(args, 'pattern'), selector)
}

export const fsGrep: Operation = async (args, ctx) => {
  const { scope, path } = searchRoot(args, ctx)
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
  return ctx.fs.grep(scope, path, requiredString(args, 'pattern'), {
    mode,
    selector,
    include: optionalString(args, 'include'),
  })
}

export const fsOperations: OperationTable = {
  'fs.read': fsRead,
  'fs.present': (args, ctx) => {
    if (!ctx.present) throw new CoreError('target_denied', 'File presentation is not enabled')
    return ctx.present(ctx.target, args.files)
  },
  'fs.write': fsWrite,
  'fs.edit': fsEdit,
  'fs.apply_patch': (args, ctx) => ctx.fs.patch(operationScope(ctx), requiredString(args, 'input')),
  'fs.delete': fsDelete,
  'fs.glob': fsGlob,
  'fs.grep': fsGrep,
}
