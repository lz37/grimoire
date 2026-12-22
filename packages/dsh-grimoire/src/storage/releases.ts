import { closeSync, fsyncSync, lstatSync, mkdirSync, openSync } from 'node:fs'
import { dirname } from 'node:path'

import { describeError } from 'sigil'
import { z } from 'zod'

import { fail } from '#dsh-grimoire/errors'
import { leaseStorageDomain } from '#dsh-grimoire/storage/agents'

import type { DomainSpecLike, StorageTable } from '#dsh-grimoire/storage/agents'

/** The unit-name rule every storage medium enforces. */
const DOMAIN_NAME = /^[a-z][a-z0-9_]*$/u

/** Domain holding workspace releases the host still owes a node. */
export const RELEASE_DOMAIN = 'grimoire_releases'

if (!DOMAIN_NAME.test(RELEASE_DOMAIN)) {
  throw new Error(`storage domain name ${JSON.stringify(RELEASE_DOMAIN)} is not a medium unit name`)
}

/**
 * A deployment which ever enabled the outbox must not silently boot in memory
 * mode while its storage service starts. Otherwise an open followed by a failed
 * conflict-pause write and a crash is indistinguishable from a safe replay.
 * The empty directory holds no keys or records; only storageDomain owns those.
 */
export function journalRequired(marker: string): boolean {
  // Only ENOENT means a new, possibly memory-only deployment. An inaccessible
  // home must not silently downgrade a persistent host.
  return lstatSync(marker, { throwIfNoEntry: false }) !== undefined
}

/** Publish the admission requirement before the first journal write. */
export function requireJournal(marker: string): void {
  mkdirSync(marker, { recursive: true, mode: 0o700 })
  // Persist the directory entry as well as the journal. Windows does not
  // support opening a directory descriptor with fs.openSync.
  if (process.platform === 'win32') return
  const parent = openSync(dirname(marker), 'r')
  try {
    fsyncSync(parent)
  } finally {
    closeSync(parent)
  }
}

/** The one table the release outbox declares. */
export const RELEASE_TABLE = 'releases'

/** The record shape the outbox stores for one `(agent, node_id)` pair. */
const ReleaseRecordSchema = z.strictObject({
  agent: z.string(),
  nodeId: z.string(),
  node: z.string(),
  paused: z.boolean(),
})

/** One stored release intent, exactly as the domain holds it. */
export type ReleaseRecord = z.infer<typeof ReleaseRecordSchema>

/**
 * The table key of one release unit.
 *
 * JSON encodes the pair unambiguously, so no Agent or node id can collide with
 * another pair by containing the delimiter.
 */
export function releaseKey(agent: string, nodeId: string): string {
  return JSON.stringify([agent, nodeId])
}

/** Validate and return one record exactly as the medium stores it. */
export function encodeRelease(record: ReleaseRecord): ReleaseRecord {
  const parsed = ReleaseRecordSchema.safeParse(record)
  if (!parsed.success) {
    fail('upstream_error', `cannot encode workspace release record: ${parsed.error.message}`)
  }
  return parsed.data
}

/**
 * Decode one stored release record, refusing a row this build cannot read.
 *
 * A corrupt row is never treated as an empty table: losing a release intent
 * would let an old holder or a stale replay surprise a replacement Agent.
 */
export function decodeRelease(key: string, raw: unknown): ReleaseRecord {
  const parsed = ReleaseRecordSchema.safeParse(raw)
  if (!parsed.success) {
    fail(
      'upstream_error',
      `the stored ${RELEASE_DOMAIN} record ${key} is not a workspace release record; refusing to read ${RELEASE_DOMAIN} state this layer cannot interpret`,
    )
  }
  if (key !== releaseKey(parsed.data.agent, parsed.data.nodeId)) {
    fail(
      'upstream_error',
      `the stored ${RELEASE_DOMAIN} record ${key} does not match its own (agent, node) key; refusing to read ${RELEASE_DOMAIN} state this layer cannot interpret`,
    )
  }
  return parsed.data
}

/** One KV table, as this module uses it. */
export type ReleaseTableLike = StorageTable<ReleaseRecord>

export const RELEASE_SPEC: DomainSpecLike<ReleaseRecord> = {
  name: RELEASE_DOMAIN,
  version: 1,
  layout: 'single',
  tables: { [RELEASE_TABLE]: { valueSchema: ReleaseRecordSchema } },
}

/**
 * The durable workspace release outbox.
 *
 * Reads are served from the open table on every call so a reattach never keeps
 * a stale snapshot. A detached or corrupt medium raises instead of answering an
 * empty list.
 */
export class DurableReleaseStore {
  #table: ReleaseTableLike | undefined

  /** Whether this store currently has a medium behind it. */
  get attached(): boolean {
    return this.#table !== undefined
  }

  /**
   * Attach the authoritative table; call once the domain opens.
   *
   * Every row is decoded before the store accepts the table, so corruption on
   * one row rejects the whole attach instead of quietly dropping that intent.
   */
  attach(table: ReleaseTableLike): void {
    this.#table = undefined
    this.#scan(table)
    this.#table = table
  }

  /** Let go of the medium; durable rows stay in the domain. */
  detach(): void {
    this.#table = undefined
  }

  /** Every release row currently stored, refusing a corrupt or detached medium. */
  records(): readonly ReleaseRecord[] {
    return this.#scan(this.#medium('read workspace releases'))
  }

  /** Durably insert or replace one release record. */
  async put(record: ReleaseRecord): Promise<void> {
    const table = this.#medium('store a workspace release')
    const clean = encodeRelease(record)
    await table.put(releaseKey(clean.agent, clean.nodeId), clean)
  }

  /** Durably remove one confirmed release record. */
  async remove(agent: string, nodeId: string): Promise<void> {
    const table = this.#medium('remove a workspace release')
    await table.delete(releaseKey(agent, nodeId))
  }

  #medium(operation: string): ReleaseTableLike {
    if (this.#table === undefined) {
      fail(
        'upstream_error',
        `cannot ${operation}: this deployment has no open ${RELEASE_DOMAIN} storage domain`,
      )
    }
    return this.#table
  }

  #scan(table: ReleaseTableLike): ReleaseRecord[] {
    const records: ReleaseRecord[] = []
    try {
      for (const [key, raw] of table.entries()) records.push(decodeRelease(key, raw))
    } catch (error) {
      fail(
        'upstream_error',
        `cannot read ${RELEASE_DOMAIN} state: ${error instanceof Error ? error.message : describeError(error)}`,
      )
    }
    return records
  }
}

/** Everything {@link attachReleaseStorage} hands its owner. */
export interface ReleaseStorage {
  /** Detach the medium and hand back the domain lease. Idempotent. */
  close(): Promise<void>
}

/**
 * Attach the durable release outbox, or report that this deployment has none.
 *
 * Mirrors `attachAgentAccessStorage`: the plugin owns the lifecycle and calls
 * {@link ReleaseStorage.close} on disposal. An unreadable row fails the attach
 * loudly instead of serving part of the table.
 */
export async function attachReleaseStorage(
  ctx: unknown,
  store: DurableReleaseStore,
): Promise<ReleaseStorage | undefined> {
  const lease = await leaseStorageDomain(ctx, RELEASE_SPEC, RELEASE_TABLE)
  if (!lease) return undefined
  try {
    store.attach(lease.table)
  } catch (error) {
    await lease.release()
    throw error
  }
  let closing: Promise<void> | undefined
  return {
    close: () => {
      closing ??= (async () => {
        store.detach()
        await lease.release()
      })()
      return closing
    },
  }
}
