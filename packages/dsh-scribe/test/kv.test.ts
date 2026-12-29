import { randomBytes } from 'node:crypto'

import { defineDomain, domainTable } from '@deepseek-ai/dsh-storage-domain'
import { expect, test } from 'vitest'
import { z } from 'zod'

import { TestDeployment, admin, host, postgresUrl, until, writerPid } from './support.ts'

const records = domainTable(z.object({ text: z.string().min(1) }))
const domains = {
  original: defineDomain({
    name: 'test_domain',
    version: 1,
    tables: { records },
    global: { schema: z.string(), initial: 'unset' },
  }),
  upgraded: defineDomain({
    name: 'test_domain',
    version: 2,
    compatibleVersions: [1],
    tables: { records },
    global: { schema: z.string(), initial: 'unset' },
  }),
}

test.runIf(postgresUrl !== undefined)(
  'official Domain validates, publishes in order, and recovers opaque keys and version stamps',
  async () => {
    await using control = await admin()
    await using deployment = new TestDeployment(control)
    const keys = [
      '',
      '__proto__',
      'quoted"/opaque?#',
      '\u0000\ud800\u1234',
      randomBytes(4_800).toString('hex'),
    ]
    {
      await using scribe = await host(deployment.name, { kv: true })
      const domain = await scribe.ctx.storageDomain.open(domains.original)
      const table = domain.table('records')
      const changes: string[] = []
      scribe.ctx.on('domain/changed', (change) => {
        if (change.table === 'records' && change.operation === 'put') {
          changes.push(table.get(change.key)?.text ?? 'not visible')
        }
      })
      const puts = keys.map((key, i) => table.put(key, { text: `value-${i}` }))
      await Promise.all(puts)
      expect(changes).toEqual(keys.map((_, i) => `value-${i}`))
      await domain.global.set('durable-global')
      await domain.close()
    }
    {
      await using scribe = await host(deployment.name, { kv: true })
      const domain = await scribe.ctx.storageDomain.open(domains.upgraded)
      const table = domain.table('records')
      expect(keys.map((key) => table.get(key)?.text)).toEqual(keys.map((_, i) => `value-${i}`))
      expect(domain.global.get()).toBe('durable-global')
      expect(await table.deleteMany(['missing', 'missing'])).toBe(0)
      const stamps = () =>
        control.query<{ version: string }>(
          'SELECT version::text FROM dsh_scribe.kv_units WHERE deployment = $1 AND domain = $2',
          [deployment.name, domains.original.name],
        )
      expect((await stamps()).rows).toEqual([{ version: '1' }])
      expect(await table.deleteMany([keys[1], keys[3], keys[1], 'missing'])).toBe(2)
      expect(table.get(keys[1])).toBeUndefined()
      expect((await stamps()).rows).toEqual([{ version: '2' }])
      await domain.close()
      // dsh validates persisted values on open, not at the typed put boundary.
      await control.query(
        'UPDATE dsh_scribe.kv_records SET value = $1 WHERE deployment = $2 AND record_key = $3',
        [JSON.stringify({ text: '' }), deployment.name, JSON.stringify(keys[0])],
      )
      await expect(scribe.ctx.storageDomain.open(domains.upgraded)).rejects.toMatchObject({
        code: 'invalid-record',
        detail: { table: 'records', key: keys[0] },
      })
      await expect(scribe.ctx.storageDomain.open(domains.original)).rejects.toMatchObject({
        code: 'version-mismatch',
      })
    }
  },
)

test.runIf(postgresUrl !== undefined)(
  'rolling back a rejected batch leaves the durable and synchronous snapshots intact',
  async () => {
    await using control = await admin()
    await using blocker = await admin()
    await using deployment = new TestDeployment(control)
    await using scribe = await host(deployment.name, { kv: true })
    const domain = await scribe.ctx.storageDomain.open(domains.original)
    const table = domain.table('records')
    await table.put('first', { text: 'one' })
    await table.put('locked', { text: 'two' })
    const deleted: string[] = []
    scribe.ctx.on('domain/changed', (change) => {
      if (change.operation === 'deleted') deleted.push(change.key)
    })
    await blocker.query('BEGIN')
    try {
      await blocker.query(
        `SELECT 1 FROM dsh_scribe.kv_records WHERE deployment = $1 AND domain = $2
        AND record_key = $3 FOR UPDATE`,
        [deployment.name, domains.original.name, JSON.stringify('locked')],
      )
      const rejection = expect(table.deleteMany(['first', 'locked'])).rejects.toMatchObject({
        code: '57014',
      })
      const pid = await until(
        () => writerPid(control, deployment.name, true),
        'blocked Scribe delete',
      )
      await control.query('SELECT pg_cancel_backend($1)', [pid])
      await rejection
      expect(deleted).toEqual([])
      expect(table.get('first')).toEqual({ text: 'one' })
      expect(table.get('locked')).toEqual({ text: 'two' })
      const committed = await control.query<{ value: { text: string } }>(
        'SELECT value FROM dsh_scribe.kv_records WHERE deployment = $1 ORDER BY record_key',
        [deployment.name],
      )
      expect(committed.rows.map(({ value }) => value.text)).toEqual(['one', 'two'])
    } finally {
      await blocker.query('ROLLBACK')
    }
    expect(await table.deleteMany(['first', 'locked'])).toBe(2)
    await domain.close()
  },
)
