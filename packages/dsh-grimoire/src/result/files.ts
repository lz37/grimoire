import { closeSync, constants, fstatSync, lstatSync, openSync } from 'node:fs'

import type { BigIntStats } from 'node:fs'

export const WINDOWS = process.platform === 'win32'
export const RESULT_FILE_MODE = 0o600

const BIGINT = { bigint: true } as const
const IF_PRESENT = { ...BIGINT, throwIfNoEntry: false } as const
// Windows does not expose either flag. O_NONBLOCK keeps a raced FIFO open from blocking on Unix.
const SAFE_OPEN_FLAGS = WINDOWS ? 0 : constants.O_NOFOLLOW | constants.O_NONBLOCK

class InvalidResultFile extends Error {
  readonly code = 'EINVAL'
}

function requireRegularFile(stats: BigIntStats): BigIntStats {
  if (!stats.isFile() || stats.nlink !== 1n) {
    throw new InvalidResultFile('not a regular result file with a single link')
  }
  return stats
}

export function statResultFile(path: string): BigIntStats {
  return requireRegularFile(lstatSync(path, BIGINT))
}

export function resultFileIfPresent(path: string): BigIntStats | undefined {
  const stats = lstatSync(path, IF_PRESENT)
  return stats === undefined ? undefined : requireRegularFile(stats)
}

/** Open without mutation; callers read or truncate only after checking the handle. */
export function openResultFile(
  path: string,
  flags: number,
  expected = statResultFile(path),
): number {
  const fd = openSync(path, flags | SAFE_OPEN_FLAGS)
  try {
    const opened = requireRegularFile(fstatSync(fd, BIGINT))
    if (opened.dev !== expected.dev || opened.ino !== expected.ino) {
      throw new InvalidResultFile('result file changed while opening')
    }
    // Windows lacks O_NOFOLLOW. Refuse a link installed after the first lstat,
    // even if it points to the original file under a different name.
    if (WINDOWS) {
      const current = statResultFile(path)
      if (current.dev !== opened.dev || current.ino !== opened.ino) {
        throw new InvalidResultFile('result file changed while opening')
      }
    }
    return fd
  } catch (error) {
    closeSync(fd)
    throw error
  }
}

export function createResultFile(path: string, flags: number = constants.O_WRONLY): number {
  return openSync(
    path,
    flags | constants.O_CREAT | constants.O_EXCL | SAFE_OPEN_FLAGS,
    RESULT_FILE_MODE,
  )
}
