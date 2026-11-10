/**
 * Path shape rules for fs calls.
 *
 * With a workspace, `path` is relative to the bound root; without one it must
 * be absolute. The core validates the shape only; the node canonicalizes and
 * decides what the target filesystem means.
 */
import { CoreError } from '#arcanist/domain/errors'
import type { Scope } from '#arcanist/domain/scope'
import { DETAIL_EMPTY, DETAIL_NOT_ABSOLUTE, DETAIL_NUL } from 'sigil'

/** Whether a path is absolute on a POSIX or Windows target. */
export function isAbsolutePath(path: string): boolean {
  return (
    path.startsWith('/') ||
    path.startsWith('//') ||
    path.startsWith('\\\\') ||
    /^[A-Za-z]:[\\/]/u.test(path)
  )
}

/** Refuse a path that does not fit the call's workspace scope. */
export function assertPathShape(scope: Scope, path: string): void {
  if (path.length === 0) {
    throw new CoreError('path_invalid', 'path is empty', { reason: DETAIL_EMPTY })
  }
  if (path.includes('\0')) {
    throw new CoreError('path_invalid', 'path contains NUL', { reason: DETAIL_NUL })
  }

  if (scope.workspace === undefined) {
    if (!isAbsolutePath(path)) {
      throw new CoreError('path_invalid', 'path must be absolute when no workspace is set', {
        reason: DETAIL_NOT_ABSOLUTE,
      })
    }
    return
  }

  if (isAbsolutePath(path)) {
    throw new CoreError('path_invalid', 'path must be relative when a workspace is set', {
      reason: 'absolute_in_workspace',
    })
  }
  if (/(?:^|[\\/])\.\.(?:[\\/]|$)/u.test(path)) {
    throw new CoreError('path_invalid', 'path must not contain a parent segment', {
      reason: 'traversal',
    })
  }
}
