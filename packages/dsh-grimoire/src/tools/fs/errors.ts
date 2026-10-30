/**
 * Translating a node's wire failure into the native filesystem error a dsh
 * consumer already knows how to route.
 *
 * The wire and the native provider answer the same questions with different
 * vocabulary. A guarded write that lost its no-clobber race is
 * `precondition_failed` with `data.reason: already_exists` on the wire and
 * `FS_NOT_OBSERVED` natively; a stale guard is `stale_version` and
 * `FS_STALE_VERSION`; a literal edit that matched nothing is `edit_no_match` and
 * `FS_EDIT_NOT_FOUND`. Retagging here — rather than teaching every consumer a
 * second set of codes — is what lets retry, permission, and UI layers branch on
 * one taxonomy whichever world the file lives in.
 *
 * Only the codes with an unambiguous native counterpart are retagged. Everything
 * else (`path_denied`, `timeout`, `node_offline`, `bad_frame`, `upstream_error`,
 * …) stays the wire code it is: those are conditions the native provider has no
 * equivalent for, and inventing one would hide what actually happened. The
 * mapped errors keep the node's own text as `cause`, and the two guarded
 * failures carry the same remedy sentence the native `write`/`edit` tools append
 * — the model sees the same instruction whether the file was local or remote.
 *
 * The two precondition reasons are the generated protocol's own constants. The
 * third, `not_found`, is weaved's path-level reason rather than a protocol
 * constant — the frozen table has no "missing file" code, so a missing path
 * arrives as `path_invalid` with that discriminator. It is declared here because
 * this side must not edit the protocol crate or its generated module; it is wire
 * vocabulary compared literally against what a node sent, not a second protocol
 * definition.
 */
import { FsError } from '@deepseek-ai/dsh-fs'
import { isSigilError } from '#src/errors'
import { REASON_ALREADY_EXISTS, REASON_STALE_VERSION } from '#src/protocol.gen'

/** `data.reason` of a `path_invalid` failure that means "no such file". */
export const REASON_NOT_FOUND = 'not_found'

/**
 * The discriminator a node attached to its failure.
 * @param error - any caught value.
 * @returns the wire `data.reason`, or undefined when the value is not a wire
 *   failure or carried no structured body.
 */
export function wireReason(error: unknown): string | undefined {
  if (!isSigilError(error)) return undefined
  const data = error.data
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return undefined
  const reason = (data as Record<string, unknown>).reason
  return typeof reason === 'string' ? reason : undefined
}

/**
 * Whether a failure is the node's confirmed "this path does not exist".
 *
 * This is the one negative observation worth recording: the node looked and said
 * the file is not there. Every other failure — a denied root, a timeout, a dead
 * socket — leaves presence unknown, and recording it as absent would let a later
 * write create a file the model only failed to reach.
 *
 * @param error - any caught value.
 * @returns true only for `path_invalid` with `data.reason: not_found`.
 */
export function isAbsentPath(error: unknown): boolean {
  return (
    isSigilError(error) && error.code === 'path_invalid' && wireReason(error) === REASON_NOT_FOUND
  )
}

/**
 * Retag a failed write as the native error it means.
 * @param error - the caught value from one `fs.write`.
 * @param displayPath - model-facing `res://fs` address of the target.
 * @returns an `FsError` for a guarded failure, else the original value.
 */
export function writeFailure(error: unknown, displayPath: string): unknown {
  const reason = wireReason(error)
  if (isSigilError(error) && error.code === 'precondition_failed') {
    if (reason === REASON_ALREADY_EXISTS) {
      return new FsError(
        `cannot modify "${displayPath}": file has not been read — read the file, then retry`,
        'FS_NOT_OBSERVED',
        { cause: error },
      )
    }
    if (reason === REASON_STALE_VERSION) {
      return new FsError(`${error.message} — re-read the file, then retry`, 'FS_STALE_VERSION', {
        cause: error,
      })
    }
  }
  return error
}

/**
 * Retag a failed edit as the native error it means.
 * @param error - the caught value from one `fs.edit`.
 * @param guarded - whether this call carried a version guard, which decides
 *   whether a missing path is the native `FS_NOT_FOUND` or an unexplained one.
 * @returns an `FsError` for a mapped failure, else the original value.
 */
export function editFailure(error: unknown, guarded: boolean): unknown {
  if (!isSigilError(error)) return error
  const reason = wireReason(error)
  if (error.code === 'edit_no_match') {
    return new FsError(error.message, 'FS_EDIT_NOT_FOUND', { cause: error })
  }
  if (error.code === 'edit_ambiguous') {
    return new FsError(error.message, 'FS_AMBIGUOUS_EDIT', { cause: error })
  }
  if (error.code === 'precondition_failed' && reason === REASON_STALE_VERSION) {
    return new FsError(`${error.message} — re-read the file, then retry`, 'FS_STALE_VERSION', {
      cause: error,
    })
  }
  // A guarded edit that finds nothing is a stale guard, never a missing path: the
  // node reports `not_found` only when no guard was applied, which is the plain
  // "there is no such file to edit" the native provider raises.
  if (!guarded && isAbsentPath(error)) {
    return new FsError(error.message, 'FS_NOT_FOUND', { cause: error })
  }
  return error
}
