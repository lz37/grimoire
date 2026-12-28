import {
  GLOBAL_BODY_MAX_BYTES,
  GLOBAL_REMOVE_MAX_KEYS,
  GLOBAL_ROOT,
  GLOBAL_SKILLS_PREFIX,
  globalBodyRefusal,
  globalFilePath,
  globalRemovalCovers,
  globalRemovalTarget,
} from 'arcanist'
import { SigilError } from 'sigil'
import { z } from 'zod'

import { fail } from '#dsh-grimoire/errors'

import type { GlobalStorePort } from 'arcanist'
import type { ZodType } from 'zod'

type RemovalTarget =
  | { readonly kind: 'file'; readonly path: string }
  | {
      readonly kind: 'skill'
      readonly name: string
      readonly prefix: string
      readonly manifest: string
    }

export type RemovalGuard = { readonly versions: Readonly<Record<string, string>> }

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

/** `data.reason` for a deployment whose `grimoire_files` domain is not open. */
export const GLOBAL_REASON_STORAGE_UNAVAILABLE = 'storage_unavailable'

/** `data.reason` of a refusal whose body exceeds the global write cap. */
export const GLOBAL_REASON_BODY_TOO_LARGE = 'body_too_large'

/** Cordis service name the domain facility is mounted as. */
const STORAGE_DOMAIN_SERVICE = 'storageDomain'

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

/**
 * The read and write face of the global layer.
 *
 * Reads are synchronous in the domain layer (authoritative in-memory state over
 * the medium); this interface stays asynchronous so a store that must await a
 * backend remains implementable without changing callers.
 */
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
   * @param expected - version guard: a stored version string that must match,
   *   `null` to create only when the path is absent, or omitted to write
   *   unconditionally.
   * @returns the stored file, with the version this write produced.
   */
  write(path: string, body: string, expected?: string | null): Promise<GlobalFile>
  /**
   * Remove one stored key.
   * @param path - path inside the global layer; must pass the whitelist.
   * @param expected - if supplied, the stored version must still match.
   * @returns whether the key existed.
   */
  remove(path: string, expected?: string): Promise<boolean>
  /**
   * Remove one removal unit: a file path or a whole skill directory.
   *
   * A skill removal validates its member count and the complete expected
   * membership and versions in both directions before committing one atomic
   * batch, under the store's serialization, so a refused removal never leaves a
   * partial skill behind. Without a guard the removal is unguarded, matching
   * ordinary direct calls.
   * @param path - a removable virtual address.
   * @param guard - expected concrete member versions when guarded.
   */
  removeUnit(path: string, guard?: RemovalGuard): Promise<void>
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
  /** Delete several records durably in one atomic table batch. */
  deleteMany(keys: readonly string[]): Promise<number>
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
    typeof value['entries'] === 'function' &&
    typeof value['deleteMany'] === 'function'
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
 * The global layer as the core port sees it, resolved per call so a late-mounted
 * domain is reachable.
 *
 * It maps the host's key-value table and versions only. Virtual paths, removal
 * units and operation limits are decided in Arcanist.
 *
 * @param ctx - the plugin context, of unknown shape by design.
 * @returns the core port over the open domain.
 */
export function storageGlobalPort(ctx: unknown): GlobalStorePort {
  const store = () => {
    const opened = storageGlobalStore(ctx)
    if (opened === undefined) throw globalStorageUnavailable('the global layer')
    return opened
  }
  return {
    async list() {
      const rows = await store().list('')
      return rows.map((row) => ({
        file: row.path,
        bytes: row.bytes,
        updatedAt: Number(row.version),
      }))
    },
    async read(file) {
      const found = await store().read(file)
      if (found === undefined) {
        throw new SigilError('path_invalid', `global file ${file} is not stored`, {
          data: { reason: 'not_found' },
        })
      }
      return { body: found.body, updatedAt: Number(found.version) }
    },
    async write(file, body, expected) {
      const written = await store().write(file, body, expected)
      return { updatedAt: Number(written.version) }
    },
    async delete(file, guard) {
      await store().removeUnit(file, guard)
    },
  }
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

/** What a decision answered: the decided value, or the one refusal that stopped it. */
export type Result<TValue, TRefusal> =
  | { readonly ok: true; readonly value: TValue }
  | { readonly ok: false; readonly error: TRefusal }

/** Why one write or removal was refused, before any of it reaches a caller. */
export type WriteRefusal =
  | {
      readonly kind: 'path_invalid'
      readonly path: string
      /**
       * Which operation refused the path. The three are one refusal — the same
       * whitelist answered all of them — but each keeps the wording it had
       * before the rule was shared, so a caller reading the message sees no
       * change. Only {@link refuseWrite} reads it.
       */
      readonly operation: 'write' | 'seed' | 'remove'
    }
  | { readonly kind: 'body_too_large'; readonly path: string; readonly bytes: number }
  | { readonly kind: 'too_many_entries'; readonly path: string; readonly entries: number }
  | { readonly kind: 'unreadable_record'; readonly path: string }
  | { readonly kind: 'already_exists'; readonly path: string }
  | { readonly kind: 'stale_version'; readonly path: string; readonly expected: string }

/** One write, decided: the key to store under and the record to store. */
export interface WritePlan {
  /** The stored key the path names. */
  readonly key: string
  /** The record to publish, its write stamp included. */
  readonly record: GlobalRecord
}

/** How a write picks the stamp that becomes the record's version. */
export type Stamp =
  | { readonly kind: 'monotonic' }
  | { readonly kind: 'exact'; readonly updatedAt: number }

/**
 * The whole write rule, pure apart from the clock an applier injects.
 *
 * Both stores apply this decision instead of each stating the rules again. The
 * rules, in the order they decide:
 *
 * - the whitelist decides the key, and a path outside it names nothing;
 * - the body cap decides whether the record may exist at all;
 * - a stored value this layer cannot read is corruption, and overwriting it
 *   would destroy state the model was never shown, so the write refuses;
 * - the stamp becomes the version, and it must move even inside one
 *   millisecond, or two writes in the same tick would share a version.
 *
 * Serialization is not a rule here: the caller decides when a decision runs.
 * @param input - the path, body, stored value, stamp mode and clock.
 * @returns the key and record to publish, or the refusal that stopped it.
 */
export function planWrite(input: {
  /** Path inside the global layer; the whitelist decides the key. */
  readonly path: string
  /** The file's complete new text. */
  readonly body: string
  /**
   * The raw value already stored under the key this plan derives, read once
   * after the path and body rules accept. It is a function so the key is
   * derived here and nowhere else — no caller parses the path a second time.
   */
  readonly current: (key: string) => unknown
  /**
   * Highest stamp a prior incarnation of the key published, even if that
   * incarnation was removed. Consulted only for a `monotonic` stamp, so a
   * delete and recreate inside one clock tick cannot reuse a version.
   */
  readonly floor?: (key: string) => number
  /**
   * Version guard: omitted writes unconditionally, `null` requires the key to
   * be absent, and a string must match `String(previous.updatedAt)` exactly.
   */
  readonly expected?: string | null
  /** How the stamp is chosen. A seed is exact; every write is monotonic. */
  readonly stamp: Stamp
  /** Wall clock; consulted only for a `monotonic` stamp. */
  readonly now: () => number
}): Result<WritePlan, WriteRefusal> {
  const { path, body, current, stamp, now } = input
  const key = globalFilePath(path)
  if (key === undefined) {
    // A seed is the exact-stamp caller; every other plan is a write.
    const operation = stamp.kind === 'exact' ? 'seed' : 'write'
    return { ok: false, error: { kind: 'path_invalid', path, operation } }
  }
  const oversize = globalBodyRefusal(path, body)
  if (oversize !== undefined) {
    return {
      ok: false,
      error: { kind: 'body_too_large', path: oversize.path, bytes: oversize.bytes },
    }
  }
  const stored = current(key)
  const previous = stored === undefined ? undefined : globalRecord(stored)
  if (stored !== undefined && previous === undefined) {
    return { ok: false, error: { kind: 'unreadable_record', path } }
  }
  const expected = input.expected
  if (expected === null) {
    if (stored !== undefined) {
      return { ok: false, error: { kind: 'already_exists', path } }
    }
  } else if (expected !== undefined) {
    if (previous === undefined || String(previous.updatedAt) !== expected) {
      return { ok: false, error: { kind: 'stale_version', path, expected } }
    }
  }
  const floor = stamp.kind === 'monotonic' ? (input.floor?.(key) ?? 0) : 0
  const updatedAt =
    stamp.kind === 'exact'
      ? stamp.updatedAt
      : Math.max(now(), (previous?.updatedAt ?? 0) + 1, floor + 1)
  return { ok: true, value: { key, record: { body, updatedAt } } }
}

/**
 * The key one removal deletes, decided from the same whitelist a write uses.
 *
 * A `SKILL.md` write and its removal address the same key; the store never
 * re-derives it, so the two paths cannot drift.
 * @param path - path inside the global layer.
 * @returns the key to delete, or the refusal that stopped it.
 */
export function planRemove(path: string): Result<string, WriteRefusal> {
  const key = globalFilePath(path)
  return key === undefined
    ? { ok: false, error: { kind: 'path_invalid', path, operation: 'remove' } }
    : { ok: true, value: key }
}

/**
 * The clause each refused path operation uses, verbatim from before the rule was
 * shared: the three call sites each had their own wording, and a shared refusal
 * must not rewrite text a caller may have read.
 */
const PATH_INVALID_CLAUSE: Record<'write' | 'seed' | 'remove', string> = {
  write: 'is not a writable path in',
  seed: 'is not a file path in',
  remove: 'is not a path in',
}

/**
 * Raise the one failure a refusal names.
 *
 * This is the only place a refusal becomes an error, so no applier branches on
 * a refusal kind and no rule can be re-stated as a `throw` somewhere else. A
 * body refusal keeps its `data.reason` because a host branches on the refusal
 * rather than parsing the message; the other two carry only the wire code.
 * @param refusal - the refusal a plan answered.
 * @returns never; the failure is thrown.
 */
export function refuseWrite(refusal: WriteRefusal): never {
  switch (refusal.kind) {
    case 'path_invalid':
      fail(
        'path_invalid',
        `${JSON.stringify(refusal.path)} ${PATH_INVALID_CLAUSE[refusal.operation]} ${GLOBAL_ROOT}`,
      )
    case 'body_too_large':
      throw new SigilError(
        'path_invalid',
        `${GLOBAL_ROOT}/${refusal.path} would hold ${refusal.bytes} bytes; a global file is at most ${GLOBAL_BODY_MAX_BYTES} bytes`,
        {
          data: {
            reason: GLOBAL_REASON_BODY_TOO_LARGE,
            path: `${GLOBAL_ROOT}/${refusal.path}`,
            bytes: refusal.bytes,
          },
        },
      )
    case 'too_many_entries':
      throw new SigilError(
        'path_invalid',
        `${GLOBAL_ROOT}/${refusal.path} would exceed the ${GLOBAL_REMOVE_MAX_KEYS}-file skill budget (${refusal.entries} files already stored)`,
        { data: { reason: 'too_many_entries' } },
      )
    case 'unreadable_record':
      fail(
        'upstream_error',
        `the stored record for ${GLOBAL_ROOT}/${refusal.path} is not a { body, updatedAt } value; refusing to overwrite ${GLOBAL_FILES_DOMAIN} state this layer cannot read`,
      )
    case 'already_exists':
      throw new SigilError(
        'precondition_failed',
        `${GLOBAL_ROOT}/${refusal.path} already exists; a create-only write requires an absent file`,
        { data: { reason: 'already_exists' } },
      )
    case 'stale_version':
      throw new SigilError(
        'precondition_failed',
        `${GLOBAL_ROOT}/${refusal.path} does not match expected version ${JSON.stringify(refusal.expected)}; the stored file changed or was removed`,
        { data: { reason: 'stale_version' } },
      )
  }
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

/** The file a caller sees for one stored record; the stamp is the version. */
function toGlobalFile(record: GlobalRecord): GlobalFile {
  return { body: record.body, version: String(record.updatedAt) }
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
  return toGlobalFile(record)
}

/**
 * Serialization chain and version watermark of one table, shared by every store
 * attached to it.
 *
 * A version guard is a read of one record followed by its write, and a KV handle
 * offers no compare-and-set of its own. The table — not one store instance — is
 * therefore the unit of serialization: `storageGlobalStore` builds a fresh
 * `DomainGlobalStore` on every lookup, and two handles over the same table must
 * still take turns so a guard cannot interleave with another handle's write or
 * removal. The chain is keyed by the table object, so it disappears with the
 * table and needs no teardown.
 *
 * The floor remembers the highest stamp a key ever published, including a
 * deleted incarnation. Without it, removing and recreating a key inside one
 * clock tick could hand the new record the old version and let a stale guarded
 * write match the wrong incarnation.
 */
const TABLE_CHAINS = new WeakMap<GlobalTableLike, Promise<unknown>>()
const TABLE_FLOORS = new WeakMap<GlobalTableLike, Map<string, number>>()

/** Run one read-check-write step after every earlier step on the same table. */
function serializeOnTable<Outcome>(
  table: GlobalTableLike,
  work: () => Promise<Outcome>,
): Promise<Outcome> {
  const tail = TABLE_CHAINS.get(table) ?? Promise.resolve()
  const next = tail.then(work, work)
  // The chain must never stay rejected: the next writer has to run.
  TABLE_CHAINS.set(
    table,
    next.then(
      () => undefined,
      () => undefined,
    ),
  )
  return next
}

function assertRemovalVersion(
  path: string,
  record: GlobalRecord | undefined,
  expected: string | undefined,
): void {
  if (expected !== undefined && (record === undefined || String(record.updatedAt) !== expected)) {
    refuseWrite({ kind: 'stale_version', path, expected })
  }
}

/** Remember one published stamp so a later incarnation of the key cannot reuse it. */
function rememberFloor(table: GlobalTableLike, key: string, updatedAt: number): void {
  let floors = TABLE_FLOORS.get(table)
  if (floors === undefined) {
    floors = new Map()
    TABLE_FLOORS.set(table, floors)
  }
  if (updatedAt > (floors.get(key) ?? 0)) floors.set(key, updatedAt)
}

function skillPrefixOf(path: string): string | undefined {
  if (!path.startsWith(GLOBAL_SKILLS_PREFIX)) return undefined
  const rest = path.slice(GLOBAL_SKILLS_PREFIX.length)
  const name = rest.split('/')[0]
  return name === undefined ? undefined : `${GLOBAL_SKILLS_PREFIX}${name}/`
}

function refusalForTooMany(path: string, entries: number): WriteRefusal {
  return { kind: 'too_many_entries', path, entries }
}

function removalMembers(
  entries: Iterable<readonly [string, unknown]>,
  target: RemovalTarget,
): Array<readonly [string, unknown]> {
  const members: Array<readonly [string, unknown]> = []
  for (const entry of entries) {
    const [key, value] = entry
    if (globalFilePath(key) === undefined || !globalRemovalCovers(target, key)) continue
    members.push([key, value])
  }
  return members
}

function notObservedRemoval(path: string): SigilError {
  return new SigilError('precondition_failed', `read ${path} before removing it`, {
    data: { reason: 'not_observed', path },
  })
}

/**
 * The global layer over an already-open `grimoire_files` table.
 *
 * Writes run on the table's shared chain, because a version guard and the
 * monotonic stamp both read the stored record before publishing its replacement
 * and a KV handle offers no compare-and-set of its own. Removals share that
 * chain so a guarded write cannot overlap the delete that makes its expectation
 * stale.
 */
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

  async write(path: string, body: string, expected?: string | null): Promise<GlobalFile> {
    // The decision runs on the table's shared chain: it reads the record it
    // overwrites, and a KV handle offers no compare-and-set to publish atomically.
    return serializeOnTable(this.#table, async () => {
      const plan = planWrite({
        path,
        body,
        expected,
        current: (key) => this.#table.get(key),
        floor: (key) => TABLE_FLOORS.get(this.#table)?.get(key) ?? 0,
        stamp: { kind: 'monotonic' },
        now: Date.now,
      })
      if (!plan.ok) refuseWrite(plan.error)
      const prefix = skillPrefixOf(plan.value.key)
      if (prefix !== undefined && this.#table.get(plan.value.key) === undefined) {
        const count = removalMembers(this.#table.entries(), {
          kind: 'skill',
          name: prefix,
          prefix,
          manifest: `${prefix}SKILL.md`,
        }).length
        if (count >= GLOBAL_REMOVE_MAX_KEYS) {
          refuseWrite(refusalForTooMany(plan.value.key, count))
        }
      }
      await this.#table.put(plan.value.key, plan.value.record)
      rememberFloor(this.#table, plan.value.key, plan.value.record.updatedAt)
      return toGlobalFile(plan.value.record)
    })
  }

  async remove(path: string, expected?: string): Promise<boolean> {
    const plan = planRemove(path)
    if (!plan.ok) refuseWrite(plan.error)
    const key = plan.value
    return serializeOnTable(this.#table, async () => {
      const raw = this.#table.get(key)
      const record = raw === undefined ? undefined : globalRecord(raw)
      assertRemovalVersion(path, record, expected)
      const removed = await this.#table.delete(key)
      if (removed && record !== undefined) rememberFloor(this.#table, key, record.updatedAt)
      return removed
    })
  }

  async removeUnit(path: string, guard?: RemovalGuard): Promise<void> {
    const target = globalRemovalTarget(path)
    if (target === undefined) refuseWrite({ kind: 'path_invalid', path, operation: 'remove' })
    if (target.kind === 'file') {
      if (guard === undefined) {
        await this.remove(target.path)
        return
      }
      const expected = guard.versions[target.path]
      if (expected === undefined) throw notObservedRemoval(target.path)
      await this.remove(target.path, expected)
      return
    }
    await serializeOnTable(this.#table, async () => {
      const members = removalMembers(this.#table.entries(), target)
      if (members.length > GLOBAL_REMOVE_MAX_KEYS) {
        throw new SigilError(
          'path_invalid',
          `skill ${target.name} has ${members.length} files, above the ${GLOBAL_REMOVE_MAX_KEYS}-file removal budget`,
          { data: { reason: 'too_many_entries' } },
        )
      }
      if (guard !== undefined) {
        const present = new Map(members)
        for (const [key, expected] of Object.entries(guard.versions)) {
          if (globalFilePath(key) === undefined || !globalRemovalCovers(target, key)) continue
          const raw = present.get(key)
          if (raw === undefined) {
            refuseWrite({ kind: 'stale_version', path: key, expected })
          }
          const record = globalRecord(raw)
          if (record === undefined || String(record.updatedAt) !== expected) {
            refuseWrite({ kind: 'stale_version', path: key, expected })
          }
        }
        for (const [key] of members) {
          if (!Object.hasOwn(guard.versions, key)) throw notObservedRemoval(key)
        }
      }
      if (members.length === 0) return
      await this.#table.deleteMany(members.map(([key]) => key))
      for (const [key, raw] of members) {
        const record = globalRecord(raw)
        if (record !== undefined) rememberFloor(this.#table, key, record.updatedAt)
      }
    })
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
  /** Highest stamp each key ever published, including deleted incarnations. */
  readonly #floors = new Map<string, number>()

  /**
   * @param seeds - initial files; every path must pass the whitelist.
   */
  constructor(seeds: Iterable<MemoryGlobalSeed> = []) {
    for (const seed of seeds) this.put(seed.path, seed.body, seed.updatedAt ?? 0)
  }

  /**
   * Store one seed file.
   *
   * A seed states the stamp it means, so the plan is exact: `updatedAt: 0` is a
   * version like any other and must survive as `0` rather than be pushed to the
   * clock. Every other rule is the shared write rule, and nothing stored is
   * read first because a seed replaces whatever the memory store held.
   * @param path - path inside the global layer, whitelist enforced.
   * @param body - the file's text.
   * @param updatedAt - write stamp in epoch milliseconds.
   */
  put(path: string, body: string, updatedAt = 0): void {
    const plan = planWrite({
      path,
      body,
      current: () => undefined,
      stamp: { kind: 'exact', updatedAt },
      now: Date.now,
    })
    if (!plan.ok) refuseWrite(plan.error)
    this.#files.set(plan.value.key, plan.value.record)
    this.#remember(plan.value.key, plan.value.record.updatedAt)
  }

  async list(prefix: string): Promise<readonly GlobalEntry[]> {
    return entriesUnder(this.#files.entries(), prefix)
  }

  async read(path: string): Promise<GlobalFile | undefined> {
    const key = globalFilePath(path)
    if (key === undefined) return undefined
    return fileUnder(key, this.#files.get(key))
  }

  async write(path: string, body: string, expected?: string | null): Promise<GlobalFile> {
    const plan = planWrite({
      path,
      body,
      expected,
      current: (key) => this.#files.get(key),
      floor: (key) => this.#floors.get(key) ?? 0,
      stamp: { kind: 'monotonic' },
      now: Date.now,
    })
    if (!plan.ok) refuseWrite(plan.error)
    const prefix = skillPrefixOf(plan.value.key)
    if (prefix !== undefined && !this.#files.has(plan.value.key)) {
      const count = removalMembers(this.#files.entries(), {
        kind: 'skill',
        name: prefix,
        prefix,
        manifest: `${prefix}SKILL.md`,
      }).length
      if (count >= GLOBAL_REMOVE_MAX_KEYS) {
        refuseWrite(refusalForTooMany(plan.value.key, count))
      }
    }
    this.#files.set(plan.value.key, plan.value.record)
    this.#remember(plan.value.key, plan.value.record.updatedAt)
    return toGlobalFile(plan.value.record)
  }

  async remove(path: string, expected?: string): Promise<boolean> {
    const plan = planRemove(path)
    if (!plan.ok) refuseWrite(plan.error)
    const key = plan.value
    const raw = this.#files.get(key)
    const record = raw === undefined ? undefined : globalRecord(raw)
    assertRemovalVersion(path, record, expected)
    const removed = this.#files.delete(key)
    if (removed && record !== undefined) this.#remember(key, record.updatedAt)
    return removed
  }

  async removeUnit(path: string, guard?: RemovalGuard): Promise<void> {
    const target = globalRemovalTarget(path)
    if (target === undefined) refuseWrite({ kind: 'path_invalid', path, operation: 'remove' })
    if (target.kind === 'file') {
      if (guard === undefined) {
        await this.remove(target.path)
        return
      }
      const expected = guard.versions[target.path]
      if (expected === undefined) throw notObservedRemoval(target.path)
      await this.remove(target.path, expected)
      return
    }
    const members = removalMembers(this.#files.entries(), target)
    if (members.length > GLOBAL_REMOVE_MAX_KEYS) {
      throw new SigilError(
        'path_invalid',
        `skill ${target.name} has ${members.length} files, above the ${GLOBAL_REMOVE_MAX_KEYS}-file removal budget`,
        { data: { reason: 'too_many_entries' } },
      )
    }
    if (guard !== undefined) {
      const present = new Map(members)
      for (const [key, expected] of Object.entries(guard.versions)) {
        if (globalFilePath(key) === undefined || !globalRemovalCovers(target, key)) continue
        const raw = present.get(key)
        if (raw === undefined) {
          refuseWrite({ kind: 'stale_version', path: key, expected })
        }
        const record = globalRecord(raw)
        if (record === undefined || String(record.updatedAt) !== expected) {
          refuseWrite({ kind: 'stale_version', path: key, expected })
        }
      }
      for (const [key] of members) {
        if (!Object.hasOwn(guard.versions, key)) throw notObservedRemoval(key)
      }
    }
    for (const [key, raw] of members) {
      const record = globalRecord(raw)
      const removed = this.#files.delete(key)
      if (removed && record !== undefined) this.#remember(key, record.updatedAt)
    }
  }

  /** Remember one published stamp so a later incarnation cannot reuse it. */
  #remember(key: string, updatedAt: number): void {
    if (updatedAt > (this.#floors.get(key) ?? 0)) this.#floors.set(key, updatedAt)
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
