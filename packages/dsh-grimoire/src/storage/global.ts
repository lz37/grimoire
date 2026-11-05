/**
 * The dsh-side global layer: `res://global` over the `grimoire.files` domain.
 *
 * The global layer is a flat virtual directory, not a filesystem. Its keys are
 * relative paths (`AGENTS.md`, `skills/<name>/SKILL.md`), its values are
 * `{ body, updatedAt }` with a body of at most 64 KiB (a write-side constraint;
 * a reader never refuses state that is already stored), and exactly those two
 * path shapes are addressable — the whitelist is defined here, once, so no
 * adapter, tool or future write path can disagree about what a legal global
 * path is.
 *
 * Durable state lives in dsh's storage-domain seam, resolved structurally from
 * the plugin context exactly like the approval seam: this package never imports
 * `@deepseek-ai/dsh-storage-domain`, never opens a file, and never keeps an
 * in-memory shadow of the domain. The runtime shape the lookup expects is the
 * one the installed `dsh-storage-domain` advertises — `ctx.get('storageDomain')`
 * → a facility whose `get(name)` returns an *already open* domain → that
 * domain's `table(name)` → a KV handle whose `get(key)` and `entries()` read
 * synchronously, with each record a `{ body, updatedAt }` value whose
 * `updatedAt` is epoch milliseconds. When the deployment has no mounted
 * `storageDomain`, or the domain is not open, reads fail closed with
 * `path_invalid` + `data.reason: storage_unavailable` rather than inventing an
 * empty directory or quietly reading a local file.
 *
 * Opening `grimoire.files` (its spec, version and zod schemas) belongs to the
 * owner of the domain, not to a reader; this module only ever looks up a domain
 * that is already open.
 *
 * Reads are synchronous in the domain layer (authoritative in-memory state over
 * the medium); the {@link GlobalStore} interface stays asynchronous so a store
 * that must await a backend remains implementable without changing callers.
 */
import { fail } from '#src/errors'
import { SigilError } from 'sigil'

/** Root of the global layer. */
export const GLOBAL_ROOT = 'res://global'

/** Prefix every address under the root carries. */
export const GLOBAL_PREFIX = `${GLOBAL_ROOT}/`

/** Domain the global layer is stored in. */
export const GLOBAL_FILES_DOMAIN = 'grimoire.files'

/** The one table the domain declares, keyed by relative path. */
export const GLOBAL_FILES_TABLE = 'files'

/** Key of the global rules file. */
export const GLOBAL_AGENTS_PATH = 'AGENTS.md'

/** Key prefix of one global skill directory. */
export const GLOBAL_SKILLS_PREFIX = 'skills/'

/** File name one skill directory must carry. */
export const GLOBAL_SKILL_FILE = 'SKILL.md'

/** `data.reason` for a deployment whose `grimoire.files` domain is not open. */
export const GLOBAL_REASON_STORAGE_UNAVAILABLE = 'storage_unavailable'

/** Cordis service name the domain facility is mounted as. */
const STORAGE_DOMAIN_SERVICE = 'storageDomain'

/** Skill names: the shared resource alphabet, minus the two directory names. */
const SKILL_NAME = /^[a-z0-9._-]+$/u

/**
 * Whether one skill directory name is legal.
 *
 * Same alphabet as every other resource name, and `.`/`..` are excluded by name
 * because they are directory traversal spellings rather than skill names — the
 * key is flat, but an address that reads like traversal is still not one.
 *
 * @param name - the candidate directory name.
 * @returns whether it may name a skill.
 */
export function isGlobalSkillName(name: string): boolean {
  return SKILL_NAME.test(name) && name !== '.' && name !== '..'
}

/**
 * The stored key one relative path names.
 *
 * The whitelist is exactly two shapes: the rules file, and one skill's
 * `SKILL.md`. Anything else — an unknown file, a deeper path, a skill directory
 * whose name is outside the alphabet, a bare `skills/<name>` — names nothing
 * this layer stores.
 *
 * @param path - a path relative to `res://global`, without a leading slash.
 * @returns the key to store or look up, or undefined when the path is not one.
 */
export function globalFilePath(path: string): string | undefined {
  if (path === GLOBAL_AGENTS_PATH) return path
  if (!path.startsWith(GLOBAL_SKILLS_PREFIX)) return undefined
  const rest = path.slice(GLOBAL_SKILLS_PREFIX.length)
  if (!rest.endsWith(`/${GLOBAL_SKILL_FILE}`)) return undefined
  const name = rest.slice(0, -(GLOBAL_SKILL_FILE.length + 1))
  return isGlobalSkillName(name) ? path : undefined
}

/** One entry of the flat global directory. */
export interface GlobalEntry {
  /** Path relative to `res://global`, e.g. `skills/report/SKILL.md`. */
  readonly path: string
  /** UTF-8 byte length of the stored body. */
  readonly bytes: number
  /** Opaque version token, derived from the stored `updatedAt` stamp. */
  readonly version: string
}

/** One stored file: its body and the version a write must match. */
export interface GlobalFile {
  /** Complete body, never truncated here; the read view windows it. */
  readonly body: string
  /** Opaque version token, derived from the stored `updatedAt` stamp. */
  readonly version: string
}

/** The read face of the global layer. */
export interface GlobalStore {
  /**
   * Every stored entry whose path starts with `prefix`, sorted by path.
   * @param prefix - key prefix; the empty string names the whole layer.
   * @returns the matching entries.
   */
  list(prefix: string): Promise<readonly GlobalEntry[]>
  /**
   * One stored file.
   * @param path - path relative to `res://global`.
   * @returns the file, or undefined when nothing is stored under that path.
   */
  read(path: string): Promise<GlobalFile | undefined>
}

/** The record shape the domain stores: the body and its write stamp. */
interface GlobalRecord {
  /** The file's complete text. */
  readonly body: string
  /** Epoch milliseconds of the last write; the record's only version carrier. */
  readonly updatedAt: number
}

/** One KV table as the domain layer exposes it: synchronous reads from memory. */
export interface GlobalTableLike {
  /** One record, by key. */
  get(key: string): unknown
  /** Snapshot iterator over `[key, record]` pairs. */
  entries(): IterableIterator<[string, unknown]>
}

/** Whether a value is a non-null, non-array object. */
function isRecordObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Whether a value is a KV table handle, i.e. has the two read primitives this
 * reader uses. Anything else is some other object and must not be treated as
 * the opened domain's table.
 */
function isGlobalTable(value: unknown): value is GlobalTableLike {
  return (
    isRecordObject(value) &&
    typeof value['get'] === 'function' &&
    typeof value['entries'] === 'function'
  )
}

/**
 * Call one method on an unknown receiver, treating absence and any throw alike.
 *
 * Service lookup is the one place this plugin asks cordis a question it may not
 * be able to answer: a missing method, an unmounted facet, or a lookup that
 * throws because the fiber is not active all mean "this deployment has none".
 */
function callMethod(receiver: unknown, key: string, argument: string): unknown {
  if (!isRecordObject(receiver)) return undefined
  const method = Reflect.get(receiver, key)
  if (typeof method !== 'function') return undefined
  let answer: unknown
  try {
    answer = Reflect.apply(method, receiver, [argument])
  } catch {
    return undefined
  }
  return answer
}

/**
 * The open `grimoire.files` table, when this deployment has one.
 *
 * Resolution is the same structural chain the approval seam uses: `ctx.get` for
 * the facility (never an import), the facility for an already-open domain, the
 * domain for its declared table. A context that answers none of that is not an
 * error here — the read view turns its absence into `storage_unavailable`.
 *
 * @param ctx - the plugin context, of unknown shape by design.
 * @returns the table handle, or undefined when no domain is open.
 */
function globalFilesTable(ctx: unknown): GlobalTableLike | undefined {
  const facility = callMethod(ctx, 'get', STORAGE_DOMAIN_SERVICE)
  const domain = callMethod(facility, 'get', GLOBAL_FILES_DOMAIN)
  const table = callMethod(domain, 'table', GLOBAL_FILES_TABLE)
  return isGlobalTable(table) ? table : undefined
}

/**
 * The domain-backed store for one plugin context.
 *
 * @param ctx - the plugin context.
 * @returns the store, or undefined when `grimoire.files` is not open here.
 */
export function storageGlobalStore(ctx: unknown): GlobalStore | undefined {
  const table = globalFilesTable(ctx)
  return table === undefined ? undefined : new DomainGlobalStore(table)
}

/**
 * The failure a deployment with no global domain raises.
 *
 * The address is well formed and the feature exists; what is missing is the
 * store, so this is not "not found" and must never be reported as an empty
 * directory. `path_invalid` is the frozen code for every locally refused
 * address, and `data.reason` is the machine-readable half a host may branch on.
 *
 * @param uri - the address that could not be served.
 * @returns the failure to throw.
 */
export function globalStorageUnavailable(uri: string): SigilError {
  return new SigilError(
    'path_invalid',
    `${uri} is not readable: this deployment has no open ${GLOBAL_FILES_DOMAIN} storage domain (reason: ${GLOBAL_REASON_STORAGE_UNAVAILABLE}); there is no local or in-memory fallback`,
    { data: { reason: GLOBAL_REASON_STORAGE_UNAVAILABLE } },
  )
}

/** One stored record, validated; anything else is not a record this layer wrote. */
function globalRecord(value: unknown): GlobalRecord | undefined {
  if (!isRecordObject(value)) return undefined
  const { body, updatedAt } = value
  if (typeof body !== 'string') return undefined
  if (typeof updatedAt !== 'number' || !Number.isSafeInteger(updatedAt) || updatedAt < 0) {
    return undefined
  }
  return { body, updatedAt }
}

/**
 * Project raw records into the index entries one prefix names.
 *
 * Records this layer cannot read are skipped rather than guessed at: an index
 * states what is there, and a record that is not `{ body, updatedAt }` is not
 * something a caller can be promised. A key outside the whitelist is skipped for
 * the same reason — `read` would refuse it anyway.
 */
function entriesUnder(records: Iterable<[string, unknown]>, prefix: string): GlobalEntry[] {
  const entries: GlobalEntry[] = []
  for (const [key, value] of records) {
    const path = globalFilePath(key)
    if (path === undefined || !path.startsWith(prefix)) continue
    const record = globalRecord(value)
    if (record === undefined) continue
    entries.push({
      path,
      bytes: Buffer.byteLength(record.body, 'utf8'),
      version: String(record.updatedAt),
    })
  }
  return entries.toSorted((left, right) =>
    left.path < right.path ? -1 : left.path > right.path ? 1 : 0,
  )
}

/**
 * Resolve one stored file from a raw record.
 *
 * A present record this layer cannot read is corruption, not absence: reporting
 * it as missing would invite the model to treat real stored state as empty, so
 * the failure names the key and the shape it must have.
 */
function fileUnder(path: string, raw: unknown): GlobalFile | undefined {
  if (raw === undefined) return undefined
  const record = globalRecord(raw)
  if (record === undefined) {
    fail(
      'upstream_error',
      `the stored record for ${GLOBAL_ROOT}/${path} is not a { body, updatedAt } value; the ${GLOBAL_FILES_DOMAIN} domain is corrupt for that key`,
    )
  }
  return { body: record.body, version: String(record.updatedAt) }
}

/** The global layer over an already-open `grimoire.files` table. */
export class DomainGlobalStore implements GlobalStore {
  readonly #table: GlobalTableLike

  /**
   * @param table - the domain's `files` table handle.
   */
  constructor(table: GlobalTableLike) {
    this.#table = table
  }

  async list(prefix: string): Promise<readonly GlobalEntry[]> {
    return entriesUnder(this.#table.entries(), prefix)
  }

  async read(path: string): Promise<GlobalFile | undefined> {
    const key = globalFilePath(path)
    if (key === undefined) return undefined
    return fileUnder(key, this.#table.get(key))
  }
}

/** One seed for the in-memory store. */
export interface MemoryGlobalSeed {
  /** Path relative to `res://global`; must pass the whitelist. */
  readonly path: string
  /** The file's text. */
  readonly body: string
  /** Write stamp in epoch milliseconds; defaults to `0`. */
  readonly updatedAt?: number
}

/**
 * In-memory {@link GlobalStore} for tests.
 *
 * It exists so tests can state a directory of global files without building a
 * domain, and it deliberately owns no storage seam: nothing wires it into a
 * production path, because a memory store that shadowed the domain would be
 * exactly the silent fallback the contract forbids.
 */
export class MemoryGlobalStore implements GlobalStore {
  readonly #files = new Map<string, GlobalRecord>()

  /**
   * @param seeds - initial files; every path must pass the whitelist.
   */
  constructor(seeds: Iterable<MemoryGlobalSeed> = []) {
    for (const seed of seeds) this.put(seed.path, seed.body, seed.updatedAt ?? 0)
  }

  /**
   * Store one file.
   * @param path - path relative to `res://global`, whitelist enforced.
   * @param body - the file's text.
   * @param updatedAt - write stamp in epoch milliseconds.
   */
  put(path: string, body: string, updatedAt = 0): void {
    const key = globalFilePath(path)
    if (key === undefined) {
      fail('path_invalid', `${JSON.stringify(path)} is not a file path in ${GLOBAL_ROOT}`)
    }
    this.#files.set(key, { body, updatedAt })
  }

  async list(prefix: string): Promise<readonly GlobalEntry[]> {
    return entriesUnder(this.#files.entries(), prefix)
  }

  async read(path: string): Promise<GlobalFile | undefined> {
    const key = globalFilePath(path)
    if (key === undefined) return undefined
    return fileUnder(key, this.#files.get(key))
  }
}
