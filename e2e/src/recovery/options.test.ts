import assert from 'node:assert/strict'
import test from 'node:test'

import { postgresEnvironment, recoveryBackend } from './options.ts'

const lab = {
  SCRIBE_POSTGRES_URL: 'postgresql://lab@127.0.0.1:55433/synthetic',
  PGHOST: '127.0.0.1',
  PGPORT: '55433',
  PGUSER: 'lab',
  PGDATABASE: 'synthetic',
}

await test('a misspelled backend cannot run a different recovery drill', () => {
  assert.throws(() => recoveryBackend(['--backend=srcibe']), /Usage/u)
  assert.throws(() => recoveryBackend(['--backend=scribe', '--backend=local']), /Usage/u)
})

await test('PG inspection cannot target a different host, database, role or port', () => {
  for (const overrides of [
    { SCRIBE_POSTGRES_URL: 'postgresql://lab@192.0.2.1:55433/synthetic', PGHOST: '192.0.2.1' },
    { PGDATABASE: 'other' },
    { PGUSER: 'other' },
    { PGPORT: '5432' },
    { SCRIBE_POSTGRES_URL: `${lab.SCRIBE_POSTGRES_URL}?host=192.0.2.2` },
  ]) {
    assert.throws(
      () => postgresEnvironment({ ...lab, ...overrides }, '/synthetic-home'),
      /disposable database/u,
    )
  }
})

await test('ambient libpq overrides cannot redirect isolated inspection', () => {
  const env = postgresEnvironment(
    {
      ...lab,
      HOME: '/unrelated-home',
      PGSERVICE: 'unrelated',
      PGSERVICEFILE: '/unrelated-service.conf',
      PGHOSTADDR: '192.0.2.1',
      PGOPTIONS: '-c role=other',
    },
    '/synthetic-home',
  )
  assert.equal(env.HOME, '/synthetic-home')
  assert.equal(env.PGHOST, lab.PGHOST)
  assert.equal(env.PGSERVICE, undefined)
  assert.equal(env.PGSERVICEFILE, undefined)
  assert.equal(env.PGHOSTADDR, undefined)
  assert.doesNotMatch(env.PGOPTIONS ?? '', /role/u)
})
