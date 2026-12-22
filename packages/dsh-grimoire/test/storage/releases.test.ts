import { describe, expect, it } from 'vitest'

import {
  DurableReleaseStore,
  RELEASE_DOMAIN,
  RELEASE_TABLE,
  attachReleaseStorage,
  releaseKey,
} from '#dsh-grimoire/storage/releases'

import type { ReleaseRecord, ReleaseTableLike } from '#dsh-grimoire/storage/releases'

/** One release table over a plain map, shaped like the domain's KV handle. */
class TestTable implements ReleaseTableLike {
  readonly records: Map<string, unknown>

  constructor(records: Iterable<[string, unknown]> = []) {
    this.records = new Map(records)
  }

  get(key: string): unknown {
    return this.records.get(key)
  }

  entries(): IterableIterator<[string, unknown]> {
    return new Map(this.records).entries()
  }

  async put(key: string, record: ReleaseRecord): Promise<void> {
    this.records.set(key, record)
  }

  async delete(key: string): Promise<boolean> {
    return this.records.delete(key)
  }

  async update(key: string, transform: (current: unknown) => ReleaseRecord): Promise<unknown> {
    const current = this.records.get(key)
    if (current === undefined) throw new Error(`missing ${key}`)
    const next = transform(current)
    this.records.set(key, next)
    return next
  }
}

/** The domain declaration the facility receives, as this fake reads it. */
interface FakeSpec {
  readonly name: string
  readonly version: number
  readonly layout?: string
  readonly tables: Record<string, unknown>
}

/** A storage-domain facility with the name lock the coordinator relies on. */
class FakeFacility {
  readonly specs: Array<{
    readonly name: string
    readonly version: number
    readonly layout?: string
    readonly tables: readonly string[]
  }> = []
  readonly events: string[] = []
  readonly #open = new Map<string, unknown>()
  readonly face: {
    get(name: string): unknown
    open(spec: FakeSpec): Promise<unknown>
  }

  constructor(tables: Record<string, ReleaseTableLike>) {
    this.face = {
      get: (name) => this.#open.get(name),
      open: async (spec) => {
        this.specs.push({
          name: spec.name,
          version: spec.version,
          layout: spec.layout,
          tables: Object.keys(spec.tables),
        })
        this.events.push(`open:${spec.name}`)
        const domain = {
          name: spec.name,
          table: (table: string) => tables[table],
          close: async () => {
            this.events.push(`close:${spec.name}`)
            this.#open.delete(spec.name)
          },
        }
        this.#open.set(spec.name, domain)
        return domain
      },
    }
  }
}

/** A plugin context whose `storageDomain` service is one fake facility. */
function contextOf(facility: FakeFacility): unknown {
  return { get: (service: string) => (service === 'storageDomain' ? facility.face : undefined) }
}

/** One complete release row. */
function recordOf(agent: string, nodeId: string, node: string, paused = false): ReleaseRecord {
  return { agent, nodeId, node, paused }
}

describe('Durable workspace release storage', () => {
  it('opens its own grimoire_releases domain and round-trips records', async () => {
    const table = new TestTable()
    const facility = new FakeFacility({ [RELEASE_TABLE]: table })
    const store = new DurableReleaseStore()
    const storage = await attachReleaseStorage(contextOf(facility), store)
    expect(storage).toBeDefined()
    expect(facility.specs).toEqual([
      {
        name: RELEASE_DOMAIN,
        version: 1,
        layout: 'single',
        tables: [RELEASE_TABLE],
      },
    ])
    expect(store.attached).toBe(true)

    const record = recordOf('agent-1', 'id-alpha', 'alpha')
    await store.put(record)
    expect(table.records.get(releaseKey('agent-1', 'id-alpha'))).toEqual(record)
    expect(store.records()).toEqual([record])
    await store.remove('agent-1', 'id-alpha')
    expect(store.records()).toEqual([])

    await storage?.close()
    await storage?.close()
    expect(store.attached).toBe(false)
    expect(facility.events).toEqual([`open:${RELEASE_DOMAIN}`, `close:${RELEASE_DOMAIN}`])
    expect(() => store.records()).toThrow(/grimoire_releases/)
    await expect(store.put(record)).rejects.toThrow(/grimoire_releases/)
  })

  it('refuses a corrupt or mismatched row instead of treating the table as empty', async () => {
    const corrupt = new TestTable([
      [
        releaseKey('agent-1', 'id-alpha'),
        { ...recordOf('agent-1', 'id-alpha', 'alpha'), extra: true },
      ],
    ])
    const corruptFacility = new FakeFacility({ [RELEASE_TABLE]: corrupt })
    const corruptStore = new DurableReleaseStore()
    await expect(attachReleaseStorage(contextOf(corruptFacility), corruptStore)).rejects.toThrow(
      /workspace release record/,
    )
    expect(corruptStore.attached).toBe(false)
    expect(corruptFacility.events).toEqual([`open:${RELEASE_DOMAIN}`, `close:${RELEASE_DOMAIN}`])

    const mismatched = new TestTable([['wrong-key', recordOf('agent-1', 'id-alpha', 'alpha')]])
    const mismatchFacility = new FakeFacility({ [RELEASE_TABLE]: mismatched })
    const mismatchStore = new DurableReleaseStore()
    await expect(attachReleaseStorage(contextOf(mismatchFacility), mismatchStore)).rejects.toThrow(
      /does not match/,
    )
    expect(mismatchStore.attached).toBe(false)
  })

  it('reports no storage when the deployment has no facility', async () => {
    const store = new DurableReleaseStore()
    await expect(attachReleaseStorage({ get: () => undefined }, store)).resolves.toBeUndefined()
    expect(store.attached).toBe(false)
  })

  it('shares one domain open between concurrent stores and closes after the last lease', async () => {
    const table = new TestTable()
    const facility = new FakeFacility({ [RELEASE_TABLE]: table })
    const first = new DurableReleaseStore()
    const second = new DurableReleaseStore()
    const [firstStorage, secondStorage] = await Promise.all([
      attachReleaseStorage(contextOf(facility), first),
      attachReleaseStorage(contextOf(facility), second),
    ])
    expect(facility.specs).toHaveLength(1)
    expect(facility.events).toEqual([`open:${RELEASE_DOMAIN}`])

    await firstStorage?.close()
    expect(facility.events).toEqual([`open:${RELEASE_DOMAIN}`])
    await secondStorage?.close()
    expect(facility.events).toEqual([`open:${RELEASE_DOMAIN}`, `close:${RELEASE_DOMAIN}`])
  })
})
