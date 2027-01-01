import { formatTarget, parsePermissions, parseTarget, requireAgentAccess } from 'arcanist'
import { z } from 'zod'

import { fail } from '#dsh-grimoire/errors'

import type {
  AgentAccess,
  AgentAccessStore,
  DelegationAdmission,
  Permissions,
  Target,
} from 'arcanist'
import type { ZodType } from 'zod'

/**
 * The unit-name rule every storage medium enforces.
 *
 * Repeated here for the same reason the global layer repeats it: a dotted or
 * upper-case name passes this module's own checks and then fails when the unit
 * opens — after the plugin has reported itself healthy. Refusing the literal
 * below at import time turns that into a load failure instead of an index that
 * answers `storage_unavailable` forever.
 */
const DOMAIN_NAME = /^[a-z][a-z0-9_]*$/u

/**
 * Domain the Agent-scoped target policies are stored in.
 *
 * Separate from `grimoire_files`: that domain is the model-editable global
 * layer, and this one is the host's own index of what each managed Session may
 * reach. Mixing them would put a durable authorization record behind the same
 * store the model writes files into.
 */
export const AGENT_ACCESS_DOMAIN = 'grimoire_agents'

if (!DOMAIN_NAME.test(AGENT_ACCESS_DOMAIN)) {
  throw new Error(
    `storage domain name ${JSON.stringify(AGENT_ACCESS_DOMAIN)} must match ${String(DOMAIN_NAME)}: a medium refuses any other name when it opens the unit`,
  )
}

/** The one table the domain declares, keyed by Agent (Session) id. */
export const AGENT_ACCESS_TABLE = 'agents'

/** `data.reason` for a deployment whose `grimoire_agents` domain is not open. */
export const AGENT_ACCESS_REASON_STORAGE_UNAVAILABLE = 'storage_unavailable'

/**
 * The record shape the domain stores: one Agent's closed policy.
 *
 * Strict in both directions. The record carries exactly the two permission
 * lists and the optional default target — the fields {@link Permissions} and
 * {@link AgentAccess} are made of — so an unknown field means a writer this
 * build does not know about, and reading it by dropping the field would hide
 * state instead of refusing it. The medium validates this schema at its durable
 * boundary, and a record that fails it rejects the whole open (the spec declares
 * no `invalidRecords` fallback): an authoritative authorization index has no
 * disposable rows.
 *
 * Target *grammar* is not validated here. This schema validates shape at the
 * durable boundary; {@link decodeAccess} validates the strings with the core's
 * own parsers whenever a record is read, which is where the typed `Target`
 * values the store serves are built.
 */
const AgentAccessRecordSchema = z.strictObject({
  permissions: z.strictObject({
    allow: z.array(z.string()).optional(),
    deny: z.array(z.string()).optional(),
  }),
  defaultTarget: z.string().optional(),
})

/** One stored Agent access record, exactly as the domain holds it. */
export type AgentAccessRecord = z.infer<typeof AgentAccessRecordSchema>

/**
 * One KV table, as this module uses it.
 *
 * The medium's table handle: synchronous reads over authoritative in-memory
 * state, and writes that resolve only after durability. Reads are never copied,
 * so nothing here mutates a returned record — every write replaces one.
 */
export interface StorageTable<Row> {
  /** One record, by Agent id. */
  get(agentId: string): unknown
  /** Snapshot iterator over `[agentId, record]` pairs. */
  entries(): IterableIterator<[string, unknown]>
  /** Insert or overwrite one record durably. */
  put(agentId: string, record: Row): Promise<void>
  /** Delete one record durably; false when it was already absent. */
  delete(agentId: string): Promise<boolean>
  /**
   * Atomic read-modify-write on the domain's write chain.
   *
   * The transform sees the record current at its queue slot, which is what makes
   * a default-target change preserve the permissions it never looked at: the
   * read and the write are one step, not two reads of the same row.
   */
  update(agentId: string, transform: (current: unknown) => Row): Promise<unknown>
}

export type AgentTableLike = StorageTable<AgentAccessRecord>

/** A non-null, non-array object. */
function isRecordObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * The wire spelling of one target, refused when the grammar would not accept it
 * back.
 *
 * `formatTarget` only joins strings; the name rule lives in the parser. Encoding
 * runs every spelling through that parser so a policy handed to this store can
 * never become a row this build could not read on the next open — one unreadable
 * row makes the whole domain refuse to open.
 *
 * @param target - the target to spell.
 * @returns the wire string, exactly as the record stores it.
 */
function targetString(target: Target): string {
  const wire = formatTarget(target)
  parseTarget(wire)
  return wire
}

/**
 * Encode one Agent's policy as the record the domain stores.
 *
 * Permissions are stored as the closed `{ allow?, deny? }` object with target
 * strings in the core's own wire spelling, so the medium holds exactly what
 * `parsePermissions` accepts back. A target the grammar refuses cannot be
 * encoded, which is why the store validates on the way out as well as on the way
 * in.
 *
 * @param access - the policy to store.
 * @returns the record to put.
 */
export function encodeAccess(access: AgentAccess): AgentAccessRecord {
  const { allow, deny } = access.permissions
  return {
    permissions: {
      ...(allow === undefined ? {} : { allow: allow.map(targetString) }),
      ...(deny === undefined ? {} : { deny: deny.map(targetString) }),
    },
    ...(access.defaultTarget === undefined
      ? {}
      : { defaultTarget: targetString(access.defaultTarget) }),
  }
}

/**
 * Decode one stored record into the policy the core consumes, or refuse loudly.
 *
 * A present record this layer cannot read is corruption, not absence: answering
 * `undefined` would call a restricted Session unrestricted, so every unreadable
 * shape — the wrong object, an unknown field, a target string outside the
 * grammar — is a failure naming the Agent. Nothing is skipped and nothing is
 * repaired. The one caller that turns this into a denial instead of a failure is
 * {@link DurableAgentAccessStore.get}, because a tool pipeline may not fail
 * because a row is unreadable; it must simply not be granted access.
 *
 * @param agentId - the Agent the record belongs to, for the refusal.
 * @param raw - the stored value, of unknown shape.
 * @returns the decoded policy.
 * @throws HarnessError `upstream_error` when the value is not a valid record.
 */
export function decodeAccess(agentId: string, raw: unknown): AgentAccess {
  const parsed = AgentAccessRecordSchema.safeParse(raw)
  if (!parsed.success) {
    fail(
      'upstream_error',
      `the stored ${AGENT_ACCESS_DOMAIN} record for agent ${agentId} is not an agent access record; refusing to read ${AGENT_ACCESS_DOMAIN} state this layer cannot interpret`,
    )
  }
  let permissions: Permissions
  let defaultTarget: Target | undefined
  try {
    permissions = parsePermissions(parsed.data.permissions)
    defaultTarget =
      parsed.data.defaultTarget === undefined ? undefined : parseTarget(parsed.data.defaultTarget)
  } catch (error) {
    fail(
      'upstream_error',
      `the stored ${AGENT_ACCESS_DOMAIN} record for agent ${agentId} is corrupt: ${error instanceof Error ? error.message : String(error)}; refusing to read ${AGENT_ACCESS_DOMAIN} state this layer cannot interpret`,
    )
  }
  return defaultTarget === undefined ? { permissions } : { permissions, defaultTarget }
}

/**
 * The serialization chain of one table, shared by every store attached to it.
 *
 * Create-only registration is a read of one row followed by a write of it, and a
 * KV table offers no compare-and-set across keys. The table — not the store — is
 * therefore the unit of serialization: two stores attached to one medium take
 * turns, so one registration cannot slip between another's check and its insert,
 * and a default target cannot interleave with a registration for the same id.
 *
 * The chain is keyed by the table object itself, so it disappears with the table
 * and needs no teardown. This is single-process serialization; dsh supplies the
 * durability and the atomic `update` behind it, and no cross-process
 * compare-and-set is invented here.
 */
const TABLE_CHAINS = new WeakMap<object, Promise<unknown>>()

/** Run one check-write step after every earlier step on the same table. */
function serializeOnTable<Outcome>(
  table: AgentTableLike,
  work: () => Promise<Outcome>,
): Promise<Outcome> {
  const tail = TABLE_CHAINS.get(table) ?? Promise.resolve()
  const next = tail.then(work, work)
  // The chain must never stay rejected: the next caller has to run.
  TABLE_CHAINS.set(
    table,
    next.then(
      () => undefined,
      () => undefined,
    ),
  )
  return next
}

/**
 * The durable Agent access index.
 *
 * Four facts decide everything here:
 *
 * - **The medium is the index.** A managed policy is read from the table on
 *   every lookup and never copied into this store, so two stores attached to one
 *   table agree, a write one store made is visible to the other immediately, and
 *   a reattach cannot serve a snapshot taken before the write it missed.
 * - **A read the medium cannot serve is a denial, never a fallback.** If the
 *   table is closed or its record cannot be decoded, `get` answers "no access".
 *   Falling back to the root record would hand a managed Session the
 *   unrestricted policy of a root Session that happens to share its id.
 * - **Roots are in-memory by construction.** A root is a live top-level Session
 *   of this process; its unrestricted policy is not state anyone resumes from,
 *   so it is never written. Its default target stays in memory for the same
 *   reason: the requirement that persists child Sessions is about managed rows.
 * - **Managed registration is create-only**, decided under the table's shared
 *   chain: no two registrations for one id can both observe "absent".
 *
 * There is no permissions mutator. A managed policy is decided when the child is
 * created; only the default target moves afterwards, and it moves through the
 * table's atomic `update`.
 */
export class DurableAgentAccessStore implements AgentAccessStore {
  /** The open table, or undefined while the deployment has no open domain. */
  #table: AgentTableLike | undefined
  /** This process's root Sessions, unrestricted and never written. */
  readonly #roots = new Map<string, AgentAccess>()

  /** Whether this store currently has a medium behind it. */
  get attached(): boolean {
    return this.#table !== undefined
  }

  /**
   * Attach the authoritative table; call once the domain opens.
   *
   * Every stored record is decoded before the store accepts the table, so a row
   * this build cannot read fails the attach instead of surfacing later as a
   * silent denial. Nothing is cached: the scan exists to refuse corruption
   * loudly, and every later lookup reads the table again.
   *
   * @param table - the open `agents` table handle.
   * @throws HarnessError `upstream_error` when a stored record cannot be read.
   */
  attach(table: AgentTableLike): void {
    // A failed replacement must not leave the previous incarnation readable.
    this.#table = undefined
    for (const [agentId, raw] of table.entries()) {
      decodeAccess(agentId, raw)
    }
    this.#table = table
  }

  /**
   * Let go of the medium; call when the domain closes.
   *
   * There is nothing to forget: managed policies live in the table this store no
   * longer reaches, so every managed lookup answers "no access" from here on and
   * a later attach reads the rows again. Roots are unaffected — they never
   * depended on the medium.
   */
  detach(): void {
    this.#table = undefined
  }

  /**
   * Register one live root Session.
   *
   * Idempotent: the plugin attaches an Agent on creation and again when it
   * backfills the agents that already exist, and neither may discard a default
   * target the Session already chose. A durable record always wins over a root
   * record in {@link get}, so this can never widen a managed policy.
   *
   * @param agentId - the root Agent's id.
   */
  registerRoot(agentId: string): void {
    if (this.#roots.has(agentId)) return
    // The same unrestricted spelling the core's memory store uses: no `allow`
    // list narrows the caller and the deny list is empty.
    this.#roots.set(agentId, { permissions: { deny: [] } })
  }

  /**
   * Drop one root's in-memory policy.
   *
   * Disposal calls this for every Agent that goes away. A managed row lives in
   * the medium and is not this method's to touch — its lifetime is the Session's,
   * and P9 owns the one cleanup path (a failed creation). Roots are a separate
   * map, so no durable row is reachable from here even by a mistaken id.
   *
   * @param agentId - the disposed Agent's id.
   * @returns whether a root record was dropped.
   */
  releaseRoot(agentId: string): boolean {
    return this.#roots.delete(agentId)
  }

  /** Managed rows and unreadable records take precedence even for a reused Session id. */
  isRoot(agentId: string): boolean {
    const root = this.#roots.get(agentId)
    return root !== undefined && this.get(agentId) === root
  }

  get(agentId: string): AgentAccess | undefined {
    const table = this.#table
    if (table !== undefined) {
      try {
        const raw = table.get(agentId)
        if (raw !== undefined) return decodeAccess(agentId, raw)
      } catch {
        // The medium refused the read (closed domain, unusable row). Deny: a
        // root fallback here could widen a managed Session, and a cached value
        // could outlive the write that changed it.
        return undefined
      }
    }
    return this.#roots.get(agentId)
  }

  async registerManaged(agentId: string, access: AgentAccess): Promise<void> {
    const table = this.#medium('register a managed access record for agent ' + agentId)
    return registerManagedRow(table, agentId, access)
  }

  async setDefaultTarget(agentId: string, target: Target | undefined): Promise<void> {
    const table = this.#table
    if (table !== undefined) {
      return serializeOnTable(table, async () => {
        if (table.get(agentId) !== undefined) {
          // One atomic step preserves whatever permissions the row currently
          // holds: the transform rewrites only the default target, and clearing
          // it removes the field instead of storing a null the schema rejects.
          await table.update(agentId, (current) => {
            const stored = decodeAccess(agentId, current)
            return encodeAccess({
              permissions: stored.permissions,
              ...(target === undefined ? {} : { defaultTarget: target }),
            })
          })
          return
        }
        // The row is absent, so this is a root — or nobody: a missing record is
        // the core's denial, not a silent creation.
        const root = requireAgentAccess(this.#roots.get(agentId), agentId)
        // A root default is served from memory, so it must still be a target
        // this store could spell into a record.
        if (target !== undefined) targetString(target)
        this.#roots.set(agentId, {
          permissions: root.permissions,
          ...(target === undefined ? {} : { defaultTarget: target }),
        })
      })
    }
    const root = requireAgentAccess(this.#roots.get(agentId), agentId)
    if (target !== undefined) targetString(target)
    this.#roots.set(agentId, {
      permissions: root.permissions,
      ...(target === undefined ? {} : { defaultTarget: target }),
    })
    return undefined
  }

  /**
   * Delete one managed record durably.
   *
   * The one non-disposal caller is P9: a child's registration is followed by its
   * creation, and a creation that fails rolls the registration back. A caller
   * whose medium is gone is told so rather than answered with a cleanup that may
   * not have happened.
   *
   * @param agentId - the Agent whose record is removed.
   */
  async remove(agentId: string): Promise<void> {
    const table = this.#medium('remove a managed access record for agent ' + agentId)
    return removeManagedRow(table, agentId)
  }

  /**
   * The open table, or the refusal a managed write raises without one.
   *
   * @param operation - what the caller was doing, for the message.
   * @returns the table handle.
   */
  #medium(operation: string): AgentTableLike {
    if (this.#table === undefined) {
      fail(
        'upstream_error',
        `cannot ${operation}: this deployment has no open ${AGENT_ACCESS_DOMAIN} storage domain (reason: ${AGENT_ACCESS_REASON_STORAGE_UNAVAILABLE}); managed agent access has no in-memory fallback`,
      )
    }
    return this.#table
  }
}

function registerManagedRow(table: AgentTableLike, id: string, access: AgentAccess): Promise<void> {
  const record = encodeAccess(access)
  return serializeOnTable(table, async () => {
    if (table.get(id) !== undefined) {
      fail(
        'precondition_failed',
        `agent ${id} already has a managed access record; managed registration is create-only`,
      )
    }
    await table.put(id, record)
  })
}

function removeManagedRow(table: AgentTableLike, id: string): Promise<void> {
  return serializeOnTable(table, async () => {
    await table.delete(id)
  })
}

/** One domain spec, as the facility validates and `descriptorOf` projects it. */
export interface DomainSpecLike<Row = unknown> {
  /** Domain name; doubles as the backend unit name. */
  readonly name: string
  /** Current domain format version. */
  readonly version: number
  /** Medium layout: one document per record. */
  readonly layout?: 'single' | 'per-record'
  /** Table declarations: a name and the zod schema of its records. */
  readonly tables: Record<string, { readonly valueSchema: ZodType<Row> }>
}

/**
 * The `grimoire_agents` declaration.
 *
 * One table keyed by Agent (Session) id, in the `single` layout: the unit is one
 * document holding every managed policy, which is what keeps a resume from
 * having to enumerate per-record documents to find its own row. `invalidRecords`
 * is deliberately absent — the default rejects the whole open, because a
 * policy that cannot be read must not be replaced by "no policy".
 */
export const AGENT_ACCESS_SPEC: DomainSpecLike<AgentAccessRecord> = {
  name: AGENT_ACCESS_DOMAIN,
  version: 1,
  layout: 'single',
  tables: { [AGENT_ACCESS_TABLE]: { valueSchema: AgentAccessRecordSchema } },
}

/** One open domain, as much of it as this module uses. */
interface DomainLike {
  readonly name: string
  table(name: string): unknown
  close?(): Promise<void>
}

/** Whether a value is an open domain handle this module can use. */
function isDomainLike(value: unknown): value is DomainLike {
  return isRecordObject(value) && typeof value['table'] === 'function'
}

/** Whether a value is a KV table handle with every primitive this module calls. */
function isStorageTable<Row>(value: unknown): value is StorageTable<Row> {
  if (!isRecordObject(value)) return false
  for (const method of ['get', 'entries', 'put', 'delete', 'update']) {
    if (typeof value[method] !== 'function') return false
  }
  return true
}

/** Call one method on an unknown receiver, treating absence and any throw alike. */
function callMethod(receiver: unknown, key: string, argument: string): unknown {
  if (!isRecordObject(receiver)) return undefined
  const method = Reflect.get(receiver, key)
  if (typeof method !== 'function') return undefined
  try {
    return Reflect.apply(method, receiver, [argument])
  } catch {
    return undefined
  }
}

/** Whether `facility.open` refused because that domain name is already open. */
function isAlreadyOpen(error: unknown): boolean {
  return isRecordObject(error) && error['code'] === 'already-open'
}

/** One declared table of an open domain, validated as the handle this module uses. */
function declaredTable<Row>(domain: DomainLike, table: string): StorageTable<Row> {
  const handle = callMethod(domain, 'table', table)
  if (!isStorageTable<Row>(handle)) {
    fail('upstream_error', `the open ${domain.name} domain declares no usable ${table} table`)
  }
  return handle
}

/**
 * One coordinator entry: the domain incarnation every helper caller shares.
 *
 * `opening` holds the current incarnation's open — pending or settled — and every
 * caller awaits that same promise instead of asking the facility to open the
 * domain a second time, which is what keeps two attach calls from racing into
 * `already-open`. `closing` is the previous incarnation's close: a caller that
 * arrives while it runs waits for it and then opens a fresh domain, because the
 * domain being closed is about to free its name. `waiters` counts callers inside
 * `acquire`, so a slot is only forgotten when nobody can still reach it.
 */
interface DomainSlot {
  /** The pending or settled open of the current incarnation. */
  opening?: Promise<DomainLike>
  /** The pending close of the previous incarnation. */
  closing?: Promise<void>
  /** Outstanding leases on the current incarnation. */
  leases: number
  /** Callers between entering and leaving `acquire`. */
  waiters: number
}

/**
 * The process-local domain coordinator: one slot per facility object and domain
 * name.
 *
 * The facility object is the deployment's storage service, so a WeakMap keyed by
 * it disappears with the plugin host and needs no reset between reloads. Nothing
 * here is shared across processes; the only promises it shares are the ones this
 * process created.
 */
const COORDINATED = new WeakMap<object, Map<string, DomainSlot>>()

/** The slot for one facility and domain, created on first use. */
function slotFor(facility: Record<string, unknown>, name: string): DomainSlot {
  let slots = COORDINATED.get(facility)
  if (slots === undefined) {
    slots = new Map()
    COORDINATED.set(facility, slots)
  }
  let slot = slots.get(name)
  if (slot === undefined) {
    slot = { leases: 0, waiters: 0 }
    slots.set(name, slot)
  }
  return slot
}

/**
 * Forget an idle slot, so a later acquire starts from a clean entry.
 *
 * Only a slot with no open, no close, no lease and no caller can be reached by
 * nobody: deleting one earlier would let a waiting caller and a new caller hold
 * two different slots for one domain name, which is the double open this
 * coordinator exists to prevent.
 */
function forgetIdle(facility: Record<string, unknown>, name: string, slot: DomainSlot): void {
  if (
    slot.opening !== undefined ||
    slot.closing !== undefined ||
    slot.leases > 0 ||
    slot.waiters > 0
  ) {
    return
  }
  const slots = COORDINATED.get(facility)
  if (slots?.get(name) === slot) slots.delete(name)
}

/**
 * Open one incarnation of a declared domain.
 *
 * A domain this process did not open is never adopted: adopting it would give
 * two owners one domain with no shared serialization and no clear close
 * ownership, so an already-open name — whether another package opened it first
 * or our own open raced an external one — fails closed instead.
 *
 * @param facility - the mounted storage-domain facility.
 * @param spec - the declaration to open.
 * @returns the open domain handle.
 */
async function openFresh(
  facility: Record<string, unknown>,
  spec: DomainSpecLike,
): Promise<DomainLike> {
  if (isDomainLike(callMethod(facility, 'get', spec.name))) {
    fail(
      'upstream_error',
      `the ${spec.name} domain is already open by another owner; refusing to adopt a domain this process did not open`,
    )
  }
  const open = Reflect.get(facility, 'open')
  if (typeof open !== 'function') {
    fail('upstream_error', `the mounted storage-domain facility cannot open ${spec.name}`)
  }
  let opened: unknown
  try {
    opened = await Reflect.apply(open, facility, [spec])
  } catch (error) {
    if (isAlreadyOpen(error)) {
      fail(
        'upstream_error',
        `the ${spec.name} domain was opened by another owner while this process was opening it; refusing to adopt a domain this process did not open`,
      )
    }
    throw error
  }
  if (!isDomainLike(opened)) {
    fail('upstream_error', `opening ${spec.name} answered no open domain handle`)
  }
  return opened
}

/**
 * Start the one open every caller of one slot shares.
 *
 * The failure handler clears the slot: a later acquire retries from scratch
 * instead of awaiting a promise that will never produce a domain.
 */
function startOpen(
  facility: Record<string, unknown>,
  spec: DomainSpecLike,
  slot: DomainSlot,
): Promise<DomainLike> {
  const opening = openFresh(facility, spec)
  slot.opening = opening
  void opening.catch(() => {
    if (slot.opening === opening) slot.opening = undefined
    forgetIdle(facility, spec.name, slot)
  })
  return opening
}

/**
 * Hand one lease back; the last lease closes the incarnation it held.
 *
 * Closing before resolving is the point: a caller that released its only lease
 * must not be told the storage is gone while the domain still holds the name, or
 * the next acquire would find a domain it cannot adopt.
 *
 * @param slot - the coordinator entry the lease came from.
 * @param domain - the incarnation being released.
 */
async function releaseLease(slot: DomainSlot, domain: DomainLike): Promise<void> {
  slot.leases -= 1
  if (slot.leases > 0) return
  const closing = (async () => {
    await domain.close?.()
  })()
  // New acquirers must wait for this close and then open a fresh incarnation.
  slot.closing = closing
  slot.opening = undefined
  try {
    await closing
  } finally {
    slot.closing = undefined
  }
}

/** One leased domain: its declared table handle plus the release that hands it back. */
interface DomainLease<Row> {
  readonly table: StorageTable<Row>
  /** Loan this incarnation independently of the owning attachment. */
  retain(): () => Promise<void>
  release(): Promise<void>
}

/**
 * Take one lease on a coordinated storage domain.
 *
 * All callers share one open, one domain and one table, and the domain closes
 * when its last lease is released. An acquire that arrives during a close waits
 * for that close to finish — the name must be free — and then opens a fresh
 * domain, so a reload never reuses a domain that is shutting down.
 *
 * @param ctx - the scope providing the storage-domain facility, if mounted.
 * @param spec - the declaration to open.
 * @param tableName - the table this caller uses from the open domain.
 * @returns the table handle and its release.
 * @throws HarnessError `upstream_error` when the domain cannot be opened or does
 *   not declare the table this caller uses.
 */
export async function leaseStorageDomain<Row>(
  ctx: unknown,
  spec: DomainSpecLike<Row>,
  tableName: string,
): Promise<DomainLease<Row> | undefined> {
  const facility = callMethod(ctx, 'get', 'storageDomain')
  if (!isRecordObject(facility)) return undefined
  const slot = slotFor(facility, spec.name)
  slot.waiters += 1
  try {
    for (;;) {
      const closing = slot.closing
      if (closing !== undefined) {
        // oxlint-disable-next-line no-await-in-loop -- The domain name cannot be reopened until the old close settles.
        await closing
        continue
      }
      const opening = slot.opening ?? startOpen(facility, spec, slot)
      // oxlint-disable-next-line no-await-in-loop -- Join this incarnation's open before claiming its lease.
      const domain = await opening
      // Even a settled promise yields here. If the last lease started closing
      // that incarnation meanwhile, this caller must join the close wait rather
      // than resurrecting the old domain with a new lease.
      if (slot.opening !== opening || slot.closing !== undefined) continue
      slot.leases += 1
      try {
        const table = declaredTable<Row>(domain, tableName)
        const releaseOnce = (): (() => Promise<void>) => {
          let released = false
          return async () => {
            if (released) return
            released = true
            try {
              await releaseLease(slot, domain)
            } finally {
              forgetIdle(facility, spec.name, slot)
            }
          }
        }
        return {
          table,
          retain() {
            slot.leases += 1
            return releaseOnce()
          },
          release: releaseOnce(),
        }
      } catch (error) {
        // oxlint-disable-next-line no-await-in-loop -- Return the unusable lease before the outer finally can forget its slot.
        await releaseLease(slot, domain)
        throw error
      }
    }
  } finally {
    slot.waiters -= 1
    forgetIdle(facility, spec.name, slot)
  }
}

/** Everything {@link attachAgentAccessStorage} hands its owner. */
export interface AgentAccessStorage {
  admit(agentId: string): DelegationAdmission | undefined
  /**
   * Stop admission and drain writes and their pre-start rollback before detaching.
   * Dispatched launches keep their own rollback lease, not the attachment.
   * Idempotent.
   * @returns resolution once this lease is released.
   */
  close(): Promise<void>
}

/**
 * Attach the durable index, or report that this deployment has none.
 *
 * The owner side of the seam, mirroring `ensureStorageDomains`: the plugin calls
 * it once, after `storageDomain` appears, and passes {@link AgentAccessStorage.close}
 * to its own disposal. A deployment without the facility gets `undefined` and a
 * store that still serves roots — managed policies are then absent and their
 * registration fails, which is the fail-closed answer, not a degraded one.
 *
 * A stored record that cannot be decoded fails the attach, releases the lease
 * this call took and reaches the caller as a rejection: nothing is skipped and
 * no row is moved aside.
 *
 * @param ctx - the plugin context, of unknown shape by design.
 * @param store - the store this instance injected into the runtime ports.
 * @returns the closer, or undefined when no facility is mounted.
 * @throws HarnessError `upstream_error` when the domain cannot be opened, does
 *   not declare the table, or holds a record this build cannot read.
 */
export async function attachAgentAccessStorage(
  ctx: unknown,
  store: DurableAgentAccessStore,
): Promise<AgentAccessStorage | undefined> {
  // A context that answers no facility is a deployment without storage, not an
  // error: the returned `undefined` is what keeps the plugin running with roots
  // and no managed records.
  const lease = await leaseStorageDomain(ctx, AGENT_ACCESS_SPEC, AGENT_ACCESS_TABLE)
  if (!lease) return undefined
  try {
    store.attach(lease.table)
  } catch (error) {
    await lease.release()
    throw error
  }
  const registering = new Set<Promise<void>>()
  let accepting = true
  let closing: Promise<void> | undefined
  return {
    admit(agentId) {
      if (!accepting) return undefined
      const release = lease.retain()
      const staged = Promise.withResolvers<void>()
      registering.add(staged.promise)
      const dispatched = () => {
        registering.delete(staged.promise)
        staged.resolve()
      }
      return {
        isOpen: () => accepting,
        write: (policy) => registerManagedRow(lease.table, agentId, policy),
        dispatched,
        rollback: () => removeManagedRow(lease.table, agentId),
        close() {
          dispatched()
          return release()
        },
      }
    },
    close() {
      accepting = false
      closing ??= (async () => {
        if (registering.size > 0) await Promise.all(registering)
        store.detach()
        await lease.release()
      })()
      return closing
    },
  }
}
