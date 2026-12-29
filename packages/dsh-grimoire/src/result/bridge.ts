/**
 * The host's result namespace: one dedicated directory, reached through the
 * synchronous storage port the shared result core calls.
 *
 * `result-core` owns every rule a stored result obeys; this adapter owns only the
 * bytes. It makes one promise, and the core relies on it: a **key is opaque, flat
 * and confined**. The core builds a key (`<agent32>-<epoch>-<n>.jsonl`, `epoch`,
 * `*.tmp`), this adapter joins it into its own root, and nothing else ever names a
 * path — so no id, agent, selector or host configuration can address a file
 * outside the root. A key that is not a single path segment is refused rather than
 * normalized, because a normalized `..` is exactly the escape this boundary
 * exists to stop.
 *
 * The directory is `0700` and files are created `0600` on POSIX. On Windows,
 * permissions come from the directory's ACL. Handles are numbers into the
 * bridge's registry, never file descriptors, so the core cannot name an fd it
 * did not receive. Closing the bridge releases handles without deleting files.
 */
import { randomBytes } from 'node:crypto'
import {
  chmodSync,
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  ftruncateSync,
  lstatSync,
  lutimesSync,
  mkdirSync,
  readdirSync,
  readSync,
  renameSync,
  unlinkSync,
  writeSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'

import {
  createResultFile,
  openResultFile,
  RESULT_FILE_MODE,
  resultFileIfPresent,
  statResultFile,
  WINDOWS,
} from '#dsh-grimoire/result/files'

import type { ResultHostBridge, ScannedEntry } from '#dsh-grimoire/result/core'

const WINDOWS_DEVICE =
  /^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[1-9\u00b9\u00b2\u00b3]) *(?:\.|$)/iu

/** The root every key lives in, and the platform inputs the core may not read. */
export interface ResultBridgeOptions {
  /** The dedicated directory this namespace owns; `0700` on POSIX, inherited ACL on creation on Windows. */
  readonly root: string
  /** Milliseconds since the Unix epoch, for a file's idle clock. */
  readonly nowMs: () => number
  /** Report a failure the caller cannot see: a close that could not finish. */
  readonly warn: (message: string) => void
}

/** The bridge plus the two lifecycle answers a host needs and the core does not. */
export interface ResultFileBridge extends ResultHostBridge {
  /** Release every handle still open. Deletes nothing. */
  close(): void
  /** How many handles are still open, for a test that watches cleanup. */
  handles(): number
}

/** One file open for writing. */
interface AppendFile {
  readonly kind: 'append'
  readonly fd: number
}

/** One file open for reading, at its own position. */
interface SourceFile {
  readonly kind: 'source'
  readonly fd: number
  position: number
  /** Reused for every read, so a page does not allocate per call. */
  scratch: Buffer
}

/** One open file: a write handle, or a reader with its own position. */
type OpenFile = AppendFile | SourceFile

/**
 * One refusal, in the shape the core reads from a host call.
 *
 * `code` is a wire code and the message is free-form text nothing parses; the core
 * projects both straight into the `CoreError` the model sees. The type exists so a
 * platform error — which also carries an errno `code` — can never be mistaken for
 * this module's own decision.
 */
class FileRefusal extends Error {
  readonly code: string

  constructor(code: string, message: string) {
    super(message)
    this.name = 'FileRefusal'
    this.code = code
  }
}

/** The message an unknown thrown value should read as: one line, never a stack. */
function said(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** The errno the platform attached to one failure, when it attached one. */
function errnoOf(error: unknown): string | undefined {
  if (!(error instanceof Error) || !('code' in error)) return undefined
  const code: unknown = error.code
  return typeof code === 'string' ? code : undefined
}

/**
 * The refusal one filesystem failure means to the core's plans.
 *
 * The wording is this module's, not Node's: the platform's own text embeds the
 * absolute path, and nothing downstream needs to learn where the namespace lives.
 */
function refusedWhat(what: string, key: string, error: unknown): FileRefusal {
  if (error instanceof FileRefusal) return error
  switch (errnoOf(error)) {
    case 'ENOENT':
      return new FileRefusal('not_found', `cannot ${what} ${key}: the result file does not exist`)
    case 'EEXIST':
      return new FileRefusal(
        'already_exists',
        `cannot ${what} ${key}: the result file already exists`,
      )
    case 'EACCES':
    case 'EPERM':
      return new FileRefusal('permission_denied', `cannot ${what} ${key}: the host refused access`)
    case 'EISDIR':
    case 'ENOTDIR':
    case 'EINVAL':
    case 'ENAMETOOLONG':
      return new FileRefusal('invalid_input', `cannot ${what} ${key}: the result key is unusable`)
    default:
      return new FileRefusal('upstream_error', `cannot ${what} ${key}: ${said(error)}`)
  }
}

/**
 * The one directory this namespace owns, and the port the core writes through.
 *
 * Opening it creates the directory when absent and tightens its mode on POSIX.
 * Storage operations refuse a root that has been replaced with a link. A host
 * can reopen the same directory after a restart; the epoch lives on disk.
 *
 * @param options - the root, the injected clock, and the warning sink.
 * @returns the bridge, plus `close`/`handles` for the provider's lifecycle.
 */
export function createResultFileBridge(options: ResultBridgeOptions): ResultFileBridge {
  const root = resolve(options.root)
  const requireRoot = () => {
    const stats = lstatSync(root)
    if (!stats.isDirectory()) {
      throw new FileRefusal('invalid_input', 'the result root is not a real directory')
    }
    return stats
  }
  try {
    if (lstatSync(root, { throwIfNoEntry: false }) === undefined) {
      mkdirSync(root, { recursive: true, mode: 0o700 })
    }
    const stats = requireRoot()
    if (!WINDOWS && (stats.mode & 0o777) !== 0o700) chmodSync(root, 0o700)
  } catch (error) {
    throw refusedWhat('use', root, error)
  }

  const handles = new Map<number, OpenFile>()
  let nextHandle = 1

  /** The path one opaque key names; every key is one flat segment. */
  const pathOf = (key: string): string => {
    if (key.length === 0 || key === '.' || key === '..') {
      throw new FileRefusal('invalid_input', `not a result key: ${JSON.stringify(key)}`)
    }
    if (key.includes('/') || key.includes('\\') || key.includes('\0')) {
      throw new FileRefusal('invalid_input', `not a flat result key: ${JSON.stringify(key)}`)
    }
    if (
      WINDOWS &&
      (key.includes(':') || key.endsWith('.') || key.endsWith(' ') || WINDOWS_DEVICE.test(key))
    ) {
      throw new FileRefusal('invalid_input', `not a Windows result key: ${JSON.stringify(key)}`)
    }
    // The syntactic check above is the decision; this is the assertion that it
    // still holds after a platform path rule this module did not anticipate.
    const path = join(root, key)
    if (dirname(path) !== root) {
      throw new FileRefusal('invalid_input', `not a confined result key: ${JSON.stringify(key)}`)
    }
    return path
  }

  /** Remember one open file under a fresh number the core can name. */
  const register = (file: OpenFile): number => {
    const handle = nextHandle
    nextHandle += 1
    handles.set(handle, file)
    return handle
  }

  /** One write handle, or a refusal that names what was wrong with the number. */
  const writeHandle = (file: number): AppendFile => {
    const handle = handles.get(file)
    if (handle === undefined) {
      throw new FileRefusal('invalid_input', `no open handle ${file}`)
    }
    if (handle.kind !== 'append') {
      throw new FileRefusal('invalid_input', `handle ${file} is not a write handle`)
    }
    return handle
  }

  /** One read handle, or a refusal that names what was wrong with the number. */
  const readHandle = (file: number): SourceFile => {
    const handle = handles.get(file)
    if (handle === undefined) {
      throw new FileRefusal('invalid_input', `no open handle ${file}`)
    }
    if (handle.kind !== 'source') {
      throw new FileRefusal('invalid_input', `handle ${file} is not a read handle`)
    }
    return handle
  }

  /** Every name in the namespace, as the platform listed it. */
  const keysInRoot = (): string[] => {
    try {
      requireRoot()
      return readdirSync(root)
    } catch (error) {
      throw refusedWhat('scan', root, error)
    }
  }

  /**
   * One file's entry, or `undefined` when it is not a file this namespace holds.
   *
   * A file the janitor removed between the listing and the stat is not a failure of
   * the scan; a directory is not a result; anything else is a real failure.
   */
  const entryOf = (key: string): ScannedEntry | undefined => {
    try {
      const stats = lstatSync(join(root, key), { throwIfNoEntry: false })
      if (!stats?.isFile() || stats.nlink !== 1) return undefined
      return { key, bytes: stats.size, modifiedMs: Math.trunc(stats.mtimeMs) }
    } catch (error) {
      throw refusedWhat('scan', key, error)
    }
  }

  /**
   * Open one file with one flag set, and register the handle the core receives.
   *
   * The key is resolved first: only a *platform* failure is re-spelled as a storage
   * code, so a refused key keeps the code this module decided for it.
   */
  const openRegistered = (what: string, key: string, open: (path: string) => OpenFile): number => {
    const path = pathOf(key)
    try {
      requireRoot()
      return register(open(path))
    } catch (error) {
      throw refusedWhat(what, key, error)
    }
  }

  const prepareWrite = (fd: number, truncate = false): AppendFile => {
    try {
      if (!WINDOWS) fchmodSync(fd, RESULT_FILE_MODE)
      if (truncate) ftruncateSync(fd)
      return { kind: 'append', fd }
    } catch (error) {
      closeSync(fd)
      throw error
    }
  }

  return {
    storage: {
      create(key) {
        return openRegistered('create', key, (path) =>
          prepareWrite(createResultFile(path, constants.O_WRONLY | constants.O_APPEND)),
        )
      },
      replace(key) {
        return openRegistered('replace', key, (path) => {
          const existing = resultFileIfPresent(path)
          if (existing === undefined) return prepareWrite(createResultFile(path))
          // O_TRUNC would modify a raced link target before the handle is verified.
          return prepareWrite(openResultFile(path, constants.O_WRONLY, existing), true)
        })
      },
      append(key) {
        return openRegistered('append to', key, (path) => ({
          kind: 'append',
          fd: openResultFile(path, constants.O_WRONLY | constants.O_APPEND),
        }))
      },
      open(key) {
        return openRegistered('open', key, (path) => ({
          kind: 'source',
          fd: openResultFile(path, constants.O_RDONLY),
          position: 0,
          scratch: Buffer.allocUnsafe(0),
        }))
      },
      len(key) {
        const path = pathOf(key)
        try {
          requireRoot()
          return Number(statResultFile(path).size)
        } catch (error) {
          throw refusedWhat('measure', key, error)
        }
      },
      rename(from, to) {
        const source = pathOf(from)
        const target = pathOf(to)
        try {
          requireRoot()
          statResultFile(source)
          resultFileIfPresent(target)
          renameSync(source, target)
        } catch (error) {
          throw refusedWhat('rename', from, error)
        }
      },
      remove(key) {
        // The key is resolved before the platform call so a refused key keeps its
        // own code instead of being re-spelled as a filesystem failure.
        const path = pathOf(key)
        try {
          requireRoot()
          statResultFile(path)
          unlinkSync(path)
        } catch (error) {
          throw refusedWhat('remove', key, error)
        }
      },
      touch(key) {
        const path = pathOf(key)
        const now = options.nowMs() / 1000
        try {
          requireRoot()
          statResultFile(path)
          lutimesSync(path, now, now)
        } catch (error) {
          throw refusedWhat('touch', key, error)
        }
      },
      scan() {
        const entries: ScannedEntry[] = []
        for (const key of keysInRoot()) {
          const entry = entryOf(key)
          if (entry !== undefined) entries.push(entry)
        }
        return entries
      },
    },
    append: {
      write(file, bytes) {
        const handle = writeHandle(file)
        let written = 0
        while (written < bytes.length) {
          try {
            const took = writeSync(handle.fd, bytes, written, bytes.length - written)
            if (took <= 0) {
              throw new FileRefusal('upstream_error', `write handle ${file} accepted no bytes`)
            }
            written += took
          } catch (error) {
            if (error instanceof FileRefusal) throw error
            throw new FileRefusal(
              'upstream_error',
              `cannot append to handle ${file}: ${said(error)}`,
            )
          }
        }
        return written
      },
      sync(file) {
        const handle = writeHandle(file)
        try {
          fsyncSync(handle.fd)
        } catch (error) {
          throw new FileRefusal('upstream_error', `cannot sync handle ${file}: ${said(error)}`)
        }
      },
      close(file) {
        const handle = writeHandle(file)
        handles.delete(file)
        try {
          closeSync(handle.fd)
        } catch (error) {
          throw new FileRefusal('upstream_error', `cannot close handle ${file}: ${said(error)}`)
        }
      },
    },
    source: {
      read(file, max) {
        const handle = readHandle(file)
        if (max <= 0) return new Uint8Array(0)
        if (handle.scratch.length < max) handle.scratch = Buffer.allocUnsafe(max)
        try {
          const took = readSync(handle.fd, handle.scratch, 0, max, handle.position)
          handle.position += took
          // The view is consumed inside the same call, before this position is read
          // again, so the reused buffer never aliases two live answers.
          return handle.scratch.subarray(0, took)
        } catch (error) {
          throw new FileRefusal('upstream_error', `cannot read handle ${file}: ${said(error)}`)
        }
      },
      seek(file, offset, whence) {
        const handle = readHandle(file)
        let base = 0
        if (whence === 1) base = handle.position
        if (whence === 2) {
          try {
            base = fstatSync(handle.fd).size
          } catch (error) {
            throw new FileRefusal('upstream_error', `cannot measure handle ${file}: ${said(error)}`)
          }
        }
        const next = base + offset
        if (next < 0) {
          throw new FileRefusal('invalid_input', `cannot seek handle ${file} before the start`)
        }
        handle.position = next
        return next
      },
      close(file) {
        const handle = readHandle(file)
        handles.delete(file)
        try {
          closeSync(handle.fd)
        } catch (error) {
          throw new FileRefusal('upstream_error', `cannot close handle ${file}: ${said(error)}`)
        }
      },
    },
    host: {
      nowMs: () => options.nowMs(),
      initialEpoch: () => {
        // 62 random bits with the top bit set: nonzero, below u64::MAX so a
        // restart can still increment it, and exact as a decimal string.
        const raw = randomBytes(8).readBigUInt64LE(0)
        return ((raw >> 2n) | (1n << 63n)).toString()
      },
      warn: (message) => options.warn(message),
    },
    close() {
      for (const [handle, file] of handles) {
        handles.delete(handle)
        try {
          closeSync(file.fd)
        } catch (error) {
          options.warn(`result files: closing handle ${handle} failed: ${said(error)}`)
        }
      }
    },
    handles: () => handles.size,
  }
}
