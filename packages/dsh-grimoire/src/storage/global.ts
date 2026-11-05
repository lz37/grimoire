/**
 * The dsh-side global layer: flat keys in the `grimoire_files` domain.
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
 * the plugin context: this package never imports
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
 * {@link ensureStorageDomains} is the owner side: it opens `grimoire_files`
 * from the spec declared here — a plain `DomainSpec` carrying the zod record
 * schema, which is exactly what `defineDomain` validates and `domainTable`
 * wraps — and returns the handle plus a closer for the domain it opened.
 * Opening is idempotent: a domain someone else already opened is reused and
 * never closed by this call. A deployment without the facility is not an error
 * here (the caller decides), but a backend failure while opening is.
 *
 * Writes are unconditional: the store owns the atomic publication, and no
 * caller binds a change to a version it showed somebody first. The `put` runs on
 * one promise chain, because a KV handle offers no compare-and-set of its own.
 *
 * Reads are synchronous in the domain layer (authoritative in-memory state over
 * the medium); the {@link GlobalStore} interface stays asynchronous so a store
 * that must await a backend remains implementable without changing callers.
 */
import { z, type ZodType } from 'zod'
import { fail } from '#src/errors'
import { SigilError } from 'sigil'

/**
 * Historical: the `res://` identity the retired read view gave the global layer.
 *
 * The model addresses this layer by field (`global {file}`) and never by an
 * address, so nothing model-facing may spell this value. It survives because the
 * old read view's whitelist helpers and the stored error payloads still use it
 * as a key; it is not a route.
 */
export const GLOBAL_ROOT = 'res://global'

/** Historical: the address prefix under {@link GLOBAL_ROOT}; see there. */
export const GLOBAL_PREFIX = `${GLOBAL_ROOT}/`

/**
 * The unit-name rule every storage medium enforces.
 *
 * A domain name is a medium unit name: `dsh-storage` validates it in
 * `defineDomain`, and a backend validates it again when the unit opens. A
 * dotted name passes here only because the specs below are plain literals, and
 * then fails at open time with `malformed-medium` — after the plugin has already
 * reported itself healthy. Repeating the rule turns that into an import-time
 * failure instead of a layer that answers `storage_unavailable` forever.
 */
const DOMAIN_NAME = /^[a-z][a-z0-9_]*$/u

/**
 * Name one storage domain, refusing a name no medium could open.
 * @param name - the candidate domain name.
 * @returns the same name.
 */
function domainName(name: string): string {
  if (!DOMAIN_NAME.test(name)) {
    throw new Error(
      `storage domain name ${JSON.stringify(name)} must match ${String(DOMAIN_NAME)}: a medium refuses any other name when it opens the unit`,
    )
  }
  return name
}

/** Domain the global layer is stored in. */
export const GLOBAL_FILES_DOMAIN = domainName('grimoire_files')

/** The one table the domain declares, keyed by relative path. */
export const GLOBAL_FILES_TABLE = 'files'

/** Key of the global rules file. */
export const GLOBAL_AGENTS_PATH = 'AGENTS.md'

/** Key prefix of one global skill directory. */
export const GLOBAL_SKILLS_PREFIX = 'skills/'

/** File name one skill directory must carry. */
export const GLOBAL_SKILL_FILE = 'SKILL.md'

/** `data.reason` for a deployment whose `grimoire_files` domain is not open. */
export const GLOBAL_REASON_STORAGE_UNAVAILABLE = 'storage_unavailable'

/** Longest body one global file may carry, as the contract states it. */
export const GLOBAL_BODY_MAX_BYTES = 64 * 1024

/** `data.reason` of a refusal whose body exceeds {@link GLOBAL_BODY_MAX_BYTES}. */
export const GLOBAL_REASON_BODY_TOO_LARGE = 'body_too_large'

/** How many keys one skill removal may cover. */
export const GLOBAL_REMOVE_MAX_KEYS = 32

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
 * @param path - a path inside the global layer, without a leading slash.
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

/**
 * Historical: whether one string is the retired `res://global` address form.
 *
 * The model addresses this layer by field now, so nothing calls this on a
 * model-written value. It stays because the old read view's whitelist tests
 * still describe the layer by address; it is not a route.
 *
 * @param uri - a candidate address.
 * @returns whether it is `res://global` or something below it.
 */
export function isGlobalAddress(uri: string): boolean {
  return uri === GLOBAL_ROOT || uri.startsWith(GLOBAL_PREFIX)
}

/**
 * The relative path one global address names.
 *
 * @param uri - an address below the historical root.
 * @returns the path without the root or its separator, or undefined when the
 *   value is the root itself or not a global address at all.
 */
export function globalAddressPath(uri: string): string | undefined {
  if (!uri.startsWith(GLOBAL_PREFIX)) return undefined
  return uri.slice(GLOBAL_PREFIX.length)
}

/** What one removal address names: exactly one key, or a whole skill. */
export type GlobalRemovalTarget =
  | { readonly kind: 'file'; readonly key: string }
  | { readonly kind: 'skill'; readonly name: string; readonly prefix: string }

/**
 * What one removal of a global address covers.
 *
 * `delete` names a unit, not a file: the rules file is one key, and a skill is
 * its whole directory — the unit a human approved. A `SKILL.md` address is not a
 * removal target because the skill, not its manifest, is what disappears.
 *
 * @param path - a path inside the global layer.
 * @returns the target, or undefined when the path is not removable.
 */
export function globalRemovalTarget(path: string): GlobalRemovalTarget | undefined {
  if (path === GLOBAL_AGENTS_PATH) return { kind: 'file', key: path }
  if (!path.startsWith(GLOBAL_SKILLS_PREFIX)) return undefined
  const name = path.slice(GLOBAL_SKILLS_PREFIX.length)
  if (!isGlobalSkillName(name)) return undefined
  return { kind: 'skill', name, prefix: `${GLOBAL_SKILLS_PREFIX}${name}/` }
}

/** One entry of the flat global directory. */
export interface GlobalEntry {
  /** Path inside the global layer, e.g. `skills/report/SKILL.md`. */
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

/** The read and write face of the global layer. */
export interface GlobalStore {
  /**
   * Every stored entry whose path starts with `prefix`, sorted by path.
   * @param prefix - key prefix; the empty string names the whole layer.
   * @returns the matching entries.
   */
  list(prefix: string): Promise<readonly GlobalEntry[]>
  /**
   * One stored file.
   * @param path - path inside the global layer.
   * @returns the file, or undefined when nothing is stored under that path.
   */
  read(path: string): Promise<GlobalFile | undefined>
  /**
   * Store one complete body under a whitelisted path.
   * @param path - path inside the global layer; must pass the whitelist.
   * @param body - the file's complete new text.
   * @returns the stored file, with the version this write produced.
   */
  write(path: string, body: string): Promise<GlobalFile>
  /**
   * Remove one stored key.
   * @param path - path inside the global layer; must pass the whitelist.
   * @returns whether the key existed.
   */
  remove(path: string): Promise<boolean>
}

/** The record shape the domain stores: the body and its write stamp. */
export interface GlobalRecord {
  /** The file's complete text. */
  readonly body: string
  /** Epoch milliseconds of the last write; the record's only version carrier. */
  readonly updatedAt: number
}

/** One KV table as the domain layer exposes it. */
export interface GlobalTableLike {
  /** One record, by key. */
  get(key: string): unknown
  /** Snapshot iterator over `[key, record]` pairs. */
  entries(): IterableIterator<[string, unknown]>
  /** Insert or overwrite one record durably. */
  put(key: string, value: GlobalRecord): Promise<void>
  /** Delete one record durably; false when it was already absent. */
  delete(key: string): Promise<boolean>
}

/** One domain spec, as `defineDomain` validates and `descriptorOf` projects it. */
export interface DomainSpecLike {
  /** Domain name; doubles as the backend unit name. */
  readonly name: string
  /** Current domain format version. */
  readonly version: number
  /** Medium layout: one document per record. */
  readonly layout?: 'single' | 'per-record'
  /** Table declarations: a name and the zod schema of its records. */
  readonly tables: Record<string, { readonly valueSchema: ZodType }>
}

/** One open domain, as much of it as this module uses. */
interface DomainLike {
  readonly name: string
  table(name: string): unknown
  close?(): Promise<void>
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
 * The open `grimoire_files` table, when this deployment has one.
 *
 * Resolution is the same structural chain every other seam here uses: `ctx.get` for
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
 * @returns the store, or undefined when `grimoire_files` is not open here.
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
 * The same failure answers a read and a write: nothing in the global layer is
 * available without the domain, so there is no partial surface to describe.
 *
 * @param uri - the address that could not be served.
 * @returns the failure to throw.
 */
export function globalStorageUnavailable(uri: string): SigilError {
  return new SigilError(
    'path_invalid',
    `${uri} is unavailable: this deployment has no open ${GLOBAL_FILES_DOMAIN} storage domain (reason: ${GLOBAL_REASON_STORAGE_UNAVAILABLE}); there is no local or in-memory fallback`,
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
 * Refuse a body the domain would not store.
 *
 * The cap is a write-side constraint: a reader never refuses state that is
 * already stored, because a deployment that once stored more must still be
 * readable.
 *
 * @param path - the global path being written, for the message.
 * @param body - the exact text a write would send.
 */
export function assertGlobalBody(path: string, body: string): void {
  const bytes = Buffer.byteLength(body, 'utf8')
  if (bytes <= GLOBAL_BODY_MAX_BYTES) return
  throw new SigilError(
    'path_invalid',
    `${GLOBAL_ROOT}/${path} would hold ${bytes} bytes; a global file is at most ${GLOBAL_BODY_MAX_BYTES} bytes`,
    { data: { reason: GLOBAL_REASON_BODY_TOO_LARGE, path: `${GLOBAL_ROOT}/${path}`, bytes } },
  )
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

/** The global layer over an already-open `grimoire_files` table. */
export class DomainGlobalStore implements GlobalStore {
  readonly #table: GlobalTableLike
  /** Tail of the read-check-write chain; a KV handle has no compare-and-set. */
  #chain: Promise<unknown> = Promise.resolve()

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

  async write(path: string, body: string): Promise<GlobalFile> {
    const key = globalFilePath(path)
    if (key === undefined) {
      fail('path_invalid', `${JSON.stringify(path)} is not a writable path in ${GLOBAL_ROOT}`)
    }
    assertGlobalBody(key, body)
    return this.#serialized(async () => {
      const current = this.#table.get(key)
      const record = current === undefined ? undefined : globalRecord(current)
      if (current !== undefined && record === undefined) {
        fail(
          'upstream_error',
          `the stored record for ${GLOBAL_ROOT}/${path} is not a { body, updatedAt } value; refusing to overwrite ${GLOBAL_FILES_DOMAIN} state this layer cannot read`,
        )
      }
      // The stamp is the version: it must move even inside one millisecond, or
      // two writes in the same tick would share a version.
      const updatedAt = Math.max(Date.now(), (record?.updatedAt ?? 0) + 1)
      await this.#table.put(key, { body, updatedAt })
      return { body, version: String(updatedAt) }
    })
  }

  async remove(path: string): Promise<boolean> {
    const key = globalFilePath(path)
    if (key === undefined) {
      fail('path_invalid', `${JSON.stringify(path)} is not a path in ${GLOBAL_ROOT}`)
    }
    return this.#serialized(() => this.#table.delete(key))
  }

  /** Run one read-check-write on the store's single chain. */
  #serialized<Result>(work: () => Promise<Result>): Promise<Result> {
    const next = this.#chain.then(work, work)
    // The chain must never stay rejected: the next writer has to run.
    this.#chain = next.then(
      () => undefined,
      () => undefined,
    )
    return next
  }
}

/** One seed for the in-memory store. */
export interface MemoryGlobalSeed {
  /** Path inside the global layer; must pass the whitelist. */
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
   * @param path - path inside the global layer, whitelist enforced.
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

  async write(path: string, body: string): Promise<GlobalFile> {
    const key = globalFilePath(path)
    if (key === undefined) {
      fail('path_invalid', `${JSON.stringify(path)} is not a writable path in ${GLOBAL_ROOT}`)
    }
    assertGlobalBody(key, body)
    const current = this.#files.get(key)
    const updatedAt = Math.max(Date.now(), (current?.updatedAt ?? 0) + 1)
    this.#files.set(key, { body, updatedAt })
    return { body, version: String(updatedAt) }
  }

  async remove(path: string): Promise<boolean> {
    const key = globalFilePath(path)
    if (key === undefined) {
      fail('path_invalid', `${JSON.stringify(path)} is not a path in ${GLOBAL_ROOT}`)
    }
    return this.#files.delete(key)
  }
}

/**
 * The record schema of one stored global file.
 *
 * Deliberately silent about the body cap: the cap is a write-side rule, and a
 * deployment that already stores a larger body must still open and read it.
 */
const GlobalRecordSchema = z.object({
  body: z.string(),
  updatedAt: z.int().nonnegative(),
})

/**
 * The `grimoire_files` declaration.
 *
 * `defineDomain` only checks identity and `domainTable(schema)` is
 * `{ valueSchema: schema }`, so this literal object is the whole spec: one table
 * keyed by the relative global path, in the `single` layout.
 *
 * The layout is not a preference. A medium's `per-record` layout turns every key
 * into a path segment and refuses anything outside `[a-zA-Z0-9_-]`, so the
 * contract's own keys — `AGENTS.md`, `skills/<name>/SKILL.md` — can never be
 * written there: the write fails with a backend error instead of storing the
 * file. The `single` layout keeps the key an opaque map key, which is what a
 * path-keyed domain needs; the unit is one document, and its size is bounded by
 * the 64 KiB body cap and the skill count rather than by the number of keys.
 */
export const GLOBAL_FILES_SPEC: DomainSpecLike = {
  name: GLOBAL_FILES_DOMAIN,
  version: 1,
  layout: 'single',
  tables: { [GLOBAL_FILES_TABLE]: { valueSchema: GlobalRecordSchema } },
}

/** Whether a value is an open domain handle this module can use. */
function isDomainLike(value: unknown): value is DomainLike {
  return isRecordObject(value) && typeof value['table'] === 'function'
}

/** Whether `facility.open` refused because that domain name is already open. */
function isAlreadyOpen(error: unknown): boolean {
  return isRecordObject(error) && error['code'] === 'already-open'
}

/**
 * Open one declared domain, or reuse the one already open under that name.
 *
 * Opening is idempotent across calls: a domain another owner opened is returned
 * as-is and never becomes this call's to close. A concurrent open that wins the
 * race is the same outcome, which is why `already-open` is a lookup and not a
 * failure.
 *
 * @param facility - the mounted storage-domain facility.
 * @param spec - the declaration to open.
 * @param owned - collects the handles this call opened, in order.
 * @returns the open domain handle.
 */
async function openDomain(
  facility: Record<string, unknown>,
  spec: DomainSpecLike,
  owned: DomainLike[],
): Promise<DomainLike> {
  const existing = callMethod(facility, 'get', spec.name)
  if (isDomainLike(existing)) return existing
  const open = Reflect.get(facility, 'open')
  if (typeof open !== 'function') {
    fail('upstream_error', `the mounted storage-domain facility cannot open ${spec.name}`)
  }
  try {
    const opened: unknown = await Reflect.apply(open, facility, [spec])
    if (!isDomainLike(opened)) {
      fail('upstream_error', `opening ${spec.name} answered no open domain handle`)
    }
    owned.push(opened)
    return opened
  } catch (error) {
    if (!isAlreadyOpen(error)) throw error
    const raced = callMethod(facility, 'get', spec.name)
    if (isDomainLike(raced)) return raced
    throw error
  }
}

/** One declared table of an open domain, validated as the handle this module uses. */
function declaredTable(domain: DomainLike, table: string): unknown {
  const handle = callMethod(domain, 'table', table)
  if (handle === undefined) {
    fail('upstream_error', `the open ${domain.name} domain declares no ${table} table`)
  }
  return handle
}

/** Everything `ensureStorageDomains` hands the plugin owner. */
export interface OpenedStorageDomains {
  /** The `grimoire_files` table, open for read and write. */
  readonly files: GlobalTableLike
  /**
   * Close the domain this call opened; a domain that was already open is left
   * to its owner. Idempotent.
   * @returns resolution once every owned domain is released.
   */
  close(): Promise<void>
}

/**
 * Open the Grimoire global-layer domain, or reuse the one already open.
 *
 * This is the owner side of the seam: `index.ts` calls it once at plugin start
 * and passes {@link OpenedStorageDomains.close} to its own disposal. Everything
 * else in this package keeps resolving the domain structurally, so a call site
 * added later needs no handle threaded through it.
 *
 * @param ctx - the plugin context, of unknown shape by design.
 * @returns the handle and its closer, or undefined when the deployment mounts
 *   no `storageDomain` facility (the read path then fails as
 *   `storage_unavailable`).
 * @throws HarnessError `upstream_error` when the domain cannot be opened or does
 *   not declare the table this package uses.
 */
export async function ensureStorageDomains(
  ctx: unknown,
): Promise<OpenedStorageDomains | undefined> {
  const facility = callMethod(ctx, 'get', STORAGE_DOMAIN_SERVICE)
  if (!isRecordObject(facility)) return undefined
  const owned: DomainLike[] = []
  let closed = false
  try {
    const files = await openDomain(facility, GLOBAL_FILES_SPEC, owned)
    const filesTable = declaredTable(files, GLOBAL_FILES_TABLE)
    if (!isGlobalTable(filesTable)) {
      fail('upstream_error', `${GLOBAL_FILES_DOMAIN}.${GLOBAL_FILES_TABLE} is not a KV table`)
    }
    return {
      files: filesTable,
      close: async () => {
        if (closed) return
        closed = true
        await Promise.allSettled(
          owned.splice(0).map(async (domain) => {
            await domain.close?.()
          }),
        )
      },
    }
  } catch (error) {
    await Promise.allSettled(
      owned.splice(0).map(async (domain) => {
        await domain.close?.()
      }),
    )
    throw error
  }
}
