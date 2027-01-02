import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'

import { expect, it } from 'vitest'

import { parseSourceDomain } from '#legendlore/common/source-domain'
import { createMemoryService } from '#legendlore/index'
import { loadMigrationCatalog } from '#legendlore/migration/catalog'
import { object } from '#legendlore/migration/files'
import { openHindsightMigration } from '#legendlore/providers/hindsight/migration'

import {
  CHANGED,
  DATE,
  KEY,
  NAMESPACE,
  OLD_BANK,
  OLD_OMP_TAG,
  OLD_SPACE,
  OLD_TAG,
  OMP_BANK,
  OMP_EVENT,
  OMP_OP,
  PENDING_OP,
  RAW,
  RETAIN_OP,
  SPACE,
  TARGET_BANK,
  TOKEN,
  UNKNOWN_OP,
  cli,
  ledgerInput,
  migrationFixture,
  oldLedger,
  seedSource,
} from './fixture.js'

import type { CliResult } from './fixture.js'

function output(result: CliResult): unknown {
  expect(result.stderr).toBe('')
  expect(result.status).toBe(0)
  return JSON.parse(result.stdout)
}

it('previews frozen raw ledgers and OMP exports without writes or private diagnostics', async () => {
  const fx = await migrationFixture()
  try {
    const ledger = oldLedger(join(fx.root, 'old-account.sqlite'), (db) => {
      seedSource(db, 'ready', 'r-known', 'ready')
      seedSource(db, 'old-deleted', 'r-deleted', 'ready')
      seedSource(db, 'accepted', 'r-accepted', 'accepted')
      seedSource(db, 'unknown', 'r-unknown', 'unknown', UNKNOWN_OP)
      db.prepare('INSERT INTO invalid_sources VALUES (?, ?, ?)').run(
        OLD_SPACE,
        'old-deleted',
        'r-deleted',
      )
      db.prepare('INSERT INTO invalid_items VALUES (?, ?)').run(OLD_SPACE, 'forgotten-fact')
      db.prepare('INSERT INTO fact_receipts VALUES (?, ?, ?, ?)').run(
        OLD_SPACE,
        'receipt-fact',
        DATE,
        'partial',
      )
      db.prepare('INSERT INTO invalid_versions VALUES (?, ?, ?)').run(
        OLD_SPACE,
        'updated-fact',
        DATE,
      )
      db.prepare('INSERT INTO remote_ops(space,kind,target_id,state) VALUES (?, ?, ?, ?)').run(
        OLD_SPACE,
        'forget_record',
        'pending-forget',
        'verify',
      )
      db.prepare('INSERT INTO remote_items VALUES (?, ?, ?, ?, ?, ?)').run(
        OLD_SPACE,
        'observe',
        DATE,
        'observation',
        DATE,
        '[]',
      )
      db.prepare(`INSERT INTO records (id,space,text,remote_status) VALUES (?, ?, ?, 'local')`).run(
        'local-original',
        OLD_SPACE,
        RAW,
      )
      db.prepare(`INSERT INTO records (id,space,text,remote_status,remote_doc_id,remote_revision,remote_operation_id)
        VALUES (?, ?, ?, 'pending', ?, ?, ?)`).run(
        'original',
        OLD_SPACE,
        RAW,
        'pending',
        'r-pending',
        PENDING_OP,
      )
    })
    fx.add(OLD_BANK, 'ready', [OLD_TAG], 'r-known', [
      { id: 'current-fact', text: 'a current authored fact' },
      { id: 'forgotten-fact', text: 'suppression keeps this private' },
      { id: 'receipt-fact', text: 'partially deleted fact must not return' },
      { id: 'updated-fact', text: 'a separately curated fact', updated_at: CHANGED },
      { id: 'pending-forget', text: 'pending cleanup keeps this private' },
    ])
    fx.add(OLD_BANK, 'old-deleted', [OLD_TAG], 'r-deleted', [
      { id: 'deleted-fact', text: 'never resurrect this' },
    ])
    fx.add(OLD_BANK, 'accepted', [OLD_TAG], 'r-accepted', [
      { id: 'accepted-fact', text: 'the operation and document both agree' },
    ])
    fx.operations.set(RETAIN_OP, 'completed')
    fx.operations.set(OMP_OP, 'completed')
    const omp = fx.add(OMP_BANK, 'omp-doc', [OLD_OMP_TAG], null, [
      { id: 'omp-fact', text: 'historical OMP project fact' },
    ])
    const global = fx.add(OMP_BANK, 'omp-approved-global', ['explicit-global'], null, [
      { id: 'omp-global-fact', text: 'approved historical global fact' },
    ])
    const noConsent = fx.add(OMP_BANK, 'omp-unapproved-global', ['explicit-global'], null, [
      { id: 'unapproved-fact', text: 'not approved for global' },
    ])
    const untagged = fx.add(OMP_BANK, 'omp-untagged', [], null, [
      { id: 'untagged-fact', text: 'untagged is not global' },
    ])
    const mixed = fx.add(OMP_BANK, 'omp-mixed', [OLD_OMP_TAG, 'foreign'], null, [
      { id: 'mixed-fact', text: 'ambiguous ownership' },
    ])
    const pages = fx.write('omp-document-export.json', {
      total: 5,
      limit: 50,
      offset: 0,
      total_is_estimate: false,
      items: [omp, global, noConsent, untagged, mixed].map(({ facts: _facts, ...d }) => d),
    })
    const event = fx.write(`${OMP_EVENT}.json`, {
      version: 1,
      id: OMP_EVENT,
      sequence: 1,
      scope: 'project',
      tags: [OLD_OMP_TAG],
      timestamp: DATE,
      content: RAW,
      context: 'private session context',
      sessionId: 'sensitive-session',
    })
    const operations = fx.write('operations.json', {
      version: 1,
      operations: [{ id: OMP_OP, recordedAt: Date.parse(DATE) }],
    })
    const config = fx.config([
      ledgerInput(ledger),
      {
        kind: 'omp',
        bank: OMP_BANK,
        documents: [pages],
        events: [event],
        operations,
        rules: [
          { from: OLD_OMP_TAG, to: SPACE },
          { from: 'explicit-global', to: 'global' },
        ],
        globalDocuments: ['omp-approved-global', 'omp-untagged'],
      },
    ])
    const before = readFileSync(ledger)
    const files = readdirSync(fx.root)
    const preview = await cli(config).done
    expect(output(preview)).toMatchObject({
      state: 'preview',
      inventory: {
        localOriginals: 2,
        localOnly: 1,
        unsent: 1,
        cachedObservations: 1,
        pendingCleanup: 1,
        untagged: 1,
        mixed: 1,
        globalNotApproved: 1,
        ompEvents: 1,
      },
      classified: { adopted: 4, operationCompleted: 1, operationUnknown: 1, eventUnverified: 1 },
      facts: 5,
      suppressedFacts: 3,
    })
    expect(preview.stdout).not.toMatch(/synthetic|private|old-account|omp-doc|migrate-/u)
    expect(readdirSync(fx.root)).toEqual(files)
    expect(readFileSync(ledger)).toEqual(before)
    expect(
      fx.service.requests.filter(
        ({ method, url }) => method !== 'GET' || url.searchParams.get('q') === 'old-deleted',
      ),
    ).toEqual([])

    expect((await cli(config, 'apply').done).stderr).toContain('--stopped')
    expect(output(await cli(config, 'apply', '--stopped').done)).toMatchObject({
      state: 'published',
      adoptedSources: 4,
    })
    const path = join(fx.root, 'state/catalog.json')
    const privateCatalog = readFileSync(path, 'utf8')
    expect(privateCatalog).not.toMatch(
      /synthetic|historical OMP project fact|forgotten-fact|pending-forget|old-origin|session/u,
    )
    const catalog: unknown = JSON.parse(privateCatalog)
    if (!object(catalog) || !object(catalog.payload) || !Array.isArray(catalog.payload.entries))
      throw new Error('No archived entries in released catalog')
    const oldOmp: unknown = catalog.payload.entries.find(
      (entry: unknown) => object(entry) && entry.id === 'omp-doc',
    )
    expect(oldOmp).toMatchObject({ revision: null })

    const connect = (root: string) =>
      createMemoryService(root, {
        provider: 'hindsight',
        options: {
          url: fx.service.url,
          bank: TARGET_BANK,
          namespace: NAMESPACE,
          writer: 'independent-reader',
          sourceKey: KEY,
          apiKey: TOKEN,
          migrationCatalog: path,
        },
      })
    const ctx = {
      space: SPACE,
      binding: 'separately-verified',
      nodeId: 'new-node',
      canWrite: true,
      signal: new AbortController().signal,
      check: () => {},
      verify: async () => {},
    }
    await Promise.all(
      ['reader-one', 'reader-two'].map(async (root) => {
        const service = connect(join(fx.root, root))
        try {
          const project = await service.execute(ctx, { action: 'recall' })
          expect(project.items?.map((item) => item.id).toSorted()).toEqual([
            'accepted-fact',
            'current-fact',
            'omp-fact',
            'updated-fact',
          ])
          expect(project.items).toEqual(
            expect.arrayContaining([
              expect.objectContaining({
                id: 'omp-fact',
                actions: [],
                differentEnvironment: true,
                sourceRevision: DATE,
              }),
            ]),
          )
          const hidden = await service.execute(
            { ...ctx, space: 'project:unrelated' },
            { action: 'recall' },
          )
          expect(hidden.items).toEqual([])
          const worldwide = await service.execute({ ...ctx, space: 'global' }, { action: 'recall' })
          expect(worldwide.items?.map((item) => item.id)).toEqual(['omp-global-fact'])
          await expect(
            service.execute(ctx, {
              action: 'memory_edit',
              id: 'omp-fact',
              revision: DATE,
              text: 'not editable',
            }),
          ).rejects.toHaveProperty('code')
          await expect(
            service.execute(ctx, { action: 'forget', id: 'omp-fact', revision: DATE }),
          ).rejects.toHaveProperty('code')
          await expect(
            service.execute(ctx, {
              action: 'memory_delete',
              scope: 'source',
              id: 'omp-doc',
              revision: DATE,
            }),
          ).rejects.toHaveProperty('code')
        } finally {
          service.close()
        }
      }),
    )
    expect(
      fx.service.requests.every(
        ({ method, url, authorization }) =>
          method === 'GET' && (url.pathname === '/version' || authorization === `Bearer ${TOKEN}`),
      ),
    ).toBe(true)

    fx.add(OLD_BANK, 'pending', [OLD_TAG], 'r-pending', [{ id: 'mixed-delivery', text: RAW }])
    fx.controls.mixFacts = true
    expect((await cli(config, 'handoff', '--task', 'pending', '--stopped').done).status).toBe(1)
    expect(readdirSync(join(fx.root, 'state')).some((name) => name.startsWith('handoff-'))).toBe(
      false,
    )
    fx.controls.mixFacts = false
    fx.remove(OLD_BANK, 'pending')
    const handoff = await cli(config, 'handoff', '--task', 'pending', '--stopped').done
    expect(output(handoff)).toEqual({ staged: 1, alreadyStaged: 0 })
    expect(handoff.stdout).not.toContain(RAW)
    const tickets = readdirSync(join(fx.root, 'state')).filter((name) =>
      name.startsWith('handoff-'),
    )
    expect(tickets).toHaveLength(1)
    const [ticket] = tickets
    if (ticket === undefined) throw new Error('No handoff found')
    expect(JSON.parse(readFileSync(join(fx.root, 'state', ticket), 'utf8'))).toMatchObject({
      namespace: NAMESPACE,
      space: SPACE,
      action: 'retain',
      text: RAW,
    })
    unlinkSync(join(fx.root, 'state', ticket))
    expect(output(await cli(config, 'handoff', '--task', 'pending', '--stopped').done)).toEqual({
      staged: 0,
      alreadyStaged: 1,
    })
    expect(existsSync(join(fx.root, 'state', ticket))).toBe(false)
    expect((await cli(config, 'handoff', '--task', 'unknown', '--stopped').done).status).toBe(1)
    expect(readFileSync(ledger)).toEqual(before)
  } finally {
    await fx.close()
  }
})

it('authenticates the catalog and refuses stale, mixed, unsupported or non-authorized remote evidence', async () => {
  const fx = await migrationFixture()
  try {
    const doc = fx.add(OMP_BANK, 'legacy', [OLD_OMP_TAG], null, [
      { id: 'live', text: 'version-bound words' },
    ])
    const { facts: _facts, ...metadata } = doc
    const input = fx.write('historical-documents.json', {
      items: [metadata],
      limit: 50,
      total: 1,
      offset: 0,
    })
    const config = fx.config([
      {
        kind: 'omp',
        bank: OMP_BANK,
        documents: [input],
        rules: [{ from: OLD_OMP_TAG, to: SPACE }],
      },
    ])
    expect(output(await cli(config, 'apply', '--stopped').done)).toMatchObject({
      adoptedSources: 1,
    })
    expect(output(await cli(config, 'verify').done)).toEqual({ current: 1, stale: 0 })
    // The service update changes the Hindsight API version, not the catalog's
    // authored source revisions or the evidence it must prove.
    fx.controls.version = '1.4.1'
    fx.controls.observations = true
    expect(output(await cli(config, 'verify').done)).toEqual({ current: 1, stale: 0 })
    const path = join(fx.root, 'state/catalog.json')
    const domain = parseSourceDomain({ namespace: NAMESPACE, writer: 'rotated', sourceKey: KEY })
    if (domain === undefined) throw new Error('Shared domain missing')
    const provider = openHindsightMigration({
      url: fx.service.url,
      bank: TARGET_BANK,
      apiKey: TOKEN,
    })
    expect(() =>
      loadMigrationCatalog(path, { ...domain, sourceKey: 'different-key' }, { bank: TARGET_BANK }),
    ).toThrow('signature')
    expect(() => loadMigrationCatalog(path, domain, { bank: 'other-bank' })).toThrow(
      'configured domain',
    )
    const bytes = readFileSync(path, 'utf8')
    writeFileSync(path, bytes.replace(SPACE, 'project:unapproved'))
    expect(() => loadMigrationCatalog(path, domain, { bank: TARGET_BANK })).toThrow('signature')
    writeFileSync(path, bytes)
    const catalog = loadMigrationCatalog(path, domain, { bank: TARGET_BANK })
    const abort = new AbortController().signal
    const verified = await catalog.recall(SPACE, 'version words', 2, abort, provider)
    expect(verified.map(({ text }) => text)).toEqual(['version-bound words'])
    const record = verified[0]
    if (record === undefined) throw new Error('No verified fact')
    expect(catalog.allows(SPACE, { ...record })).toBe(false)
    expect(catalog.allows('project:unapproved', record)).toBe(false)
    const first = doc.facts[0]
    if (first === undefined) throw new Error('No fixture fact')
    first.text = 'changed without a timestamp bump'
    expect(await catalog.recall(SPACE, undefined, 2, abort, provider)).toEqual([])
    expect(output(await cli(config, 'verify').done)).toEqual({ current: 0, stale: 1 })
    first.text = 'version-bound words'
    fx.controls.mixFacts = true
    expect(await catalog.recall(SPACE, undefined, 2, abort, provider)).toEqual([])
    expect(output(await cli(config, 'verify').done)).toEqual({ current: 0, stale: 1 })
    fx.controls.mixFacts = false
    first.fact_type = 'observation'
    expect(await catalog.recall(SPACE, undefined, 2, abort, provider)).toEqual([])
    expect(output(await cli(config, 'verify').done)).toEqual({ current: 0, stale: 1 })
    first.fact_type = 'world'
    fx.controls.estimated = true
    expect(output(await cli(config, 'verify').done)).toEqual({ current: 1, stale: 0 })
    fx.controls.failFor = 'legacy'
    const failure = await cli(config, 'verify').done
    expect(failure.stderr).toBe('Provider proof failed (unavailable)\n')
    expect(failure.stdout).toBe('')
    fx.controls.failFor = ''
  } finally {
    await fx.close()
  }
})

it('quarantines ambiguous mappings and in-flight unlinked OMP operations without replacing files', async () => {
  const fx = await migrationFixture()
  try {
    const doc = fx.add(OMP_BANK, 'old-omp', [OLD_OMP_TAG], null, [
      { id: 'independent-fact', text: 'scoped old fact' },
    ])
    const { facts: _facts, ...metadata } = doc
    const documents = fx.write('export.json', { items: [metadata], limit: 50, offset: 0, total: 1 })
    const operations = fx.write('operations.json', {
      version: 1,
      operations: [{ id: OMP_OP, recordedAt: Date.parse(DATE) }],
    })
    const config = fx.config([
      {
        kind: 'omp',
        bank: OMP_BANK,
        documents: [documents],
        operations,
        rules: [{ from: OLD_OMP_TAG, to: SPACE }],
      },
    ])
    fx.operations.set(OMP_OP, 'processing')
    expect(output(await cli(config).done)).toMatchObject({
      classified: { operationProcessing: 1, bankUnsettled: 1 },
      facts: 0,
    })
    const ambiguous = fx.config(
      [
        {
          kind: 'omp',
          bank: OMP_BANK,
          documents: [documents],
          rules: [
            { from: OLD_OMP_TAG, to: SPACE },
            { from: OLD_OMP_TAG, to: 'node:unrelated' },
          ],
        },
      ],
      'ambiguous.json',
    )
    expect(output(await cli(ambiguous).done)).toMatchObject({
      inventory: { conflicts: 1 },
      facts: 0,
    })
    mkdirSync(join(fx.root, 'state'))
    const collision = join(fx.root, 'state/catalog.json')
    writeFileSync(collision, 'preexisting non-migration data')
    expect((await cli(config, 'apply', '--stopped').done).stderr).toContain('unowned catalog')
    expect(readFileSync(collision, 'utf8')).toBe('preexisting non-migration data')
  } finally {
    await fx.close()
  }
})

it('resumes a committed batch after an actual process crash and rolls back only its own catalog', async () => {
  const fx = await migrationFixture()
  try {
    const ledger = oldLedger(join(fx.root, 'frozen.sqlite'), (db) => {
      seedSource(db, 'a-sealed', 'a', 'ready')
      seedSource(db, 'b-interrupted', 'b', 'ready')
    })
    fx.add(OLD_BANK, 'a-sealed', [OLD_TAG], 'a', [{ id: 'fact-a', text: 'committed first' }])
    fx.add(OLD_BANK, 'b-interrupted', [OLD_TAG], 'b', [{ id: 'fact-b', text: 'prepared last' }])
    const config = fx.config([ledgerInput(ledger)])
    const path = join(fx.root, 'state/catalog.json')
    const original = readFileSync(ledger)
    expect(output(await cli(config, 'apply', '--stopped', '--batch', '1').done)).toMatchObject({
      state: 'incomplete',
      checked: 1,
      remaining: 1,
    })
    expect(existsSync(path)).toBe(false)
    const arrived = Promise.withResolvers<void>()
    fx.controls.hangFor = 'b-interrupted'
    fx.controls.whenHung = () => arrived.resolve()
    const crash = cli(config, 'resume', '--stopped')
    try {
      await Promise.race([
        arrived.promise,
        crash.done.then((result) => {
          throw new Error(`Resume did not reach proof: ${result.stderr}`)
        }),
      ])
      crash.child.kill('SIGKILL')
      expect((await crash.done).signal).toBe('SIGKILL')
    } finally {
      if (crash.child.exitCode === null && crash.child.signalCode === null)
        crash.child.kill('SIGKILL')
    }
    fx.controls.hangFor = ''
    expect(existsSync(path)).toBe(false)
    const drift = fx.config([ledgerInput(ledger, 'project:wrong')], 'drift.json')
    expect((await cli(drift, 'resume', '--stopped').done).stderr).toContain(
      'inputs or mapping changed',
    )
    expect(output(await cli(config, 'resume', '--stopped').done)).toMatchObject({
      state: 'published',
      adoptedSources: 2,
    })
    const released = readFileSync(path)
    const requests = fx.service.requests.length
    expect(output(await cli(config, 'apply', '--stopped').done)).toMatchObject({
      state: 'published',
      adoptedSources: 2,
    })
    expect(readFileSync(path)).toEqual(released)
    expect(fx.service.requests).toHaveLength(requests)
    expect(output(await cli(config, 'verify').done)).toEqual({ current: 2, stale: 0 })
    writeFileSync(path, 'not owned by this run')
    expect((await cli(config, 'rollback', '--stopped').done).stderr).toContain('not owned')
    expect(readFileSync(path, 'utf8')).toBe('not owned by this run')
    writeFileSync(path, released)
    expect(output(await cli(config, 'rollback', '--stopped').done)).toEqual({
      state: 'rolledBack',
      catalogsRemoved: 1,
    })
    expect(output(await cli(config, 'rollback', '--stopped').done)).toEqual({
      state: 'rolledBack',
      catalogsRemoved: 0,
    })
    expect(existsSync(path)).toBe(false)
    expect((await cli(config, 'resume', '--stopped').done).stderr).toContain('rolled back')
    expect(readFileSync(ledger)).toEqual(original)
  } finally {
    await fx.close()
  }
}, 10_000)
