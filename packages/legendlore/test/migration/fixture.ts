import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'

import { list, loopback, reply } from '../hindsight/http-fixture.js'

export const OLD_SPACE = 'ws:private-old-project'
export const SPACE = 'project:verified-project'
export const NAMESPACE = 'migration-fixture'
export const OLD_BANK = 'legacy-bank'
export const OMP_BANK = 'old-omp-bank'
export const OLD_OMP_TAG = 'omp:private-project'
export const TARGET_BANK = 'new-bank'
export const DATE = '2026-11-01T00:00:00.001001Z'
export const CHANGED = '2026-11-01T00:00:00.002001Z'
export const SALT = 'abc12300000000000000000000000000'
export const OLD_TAG = `lore-${SALT}-${createHash('sha256').update(OLD_SPACE).digest('hex').slice(0, 16)}`
export const KEY = 'synthetic-source-domain-key'
export const TOKEN = 'synthetic-current-credential'
export const RAW = 'synthetic unpublished legacy text'
export const RETAIN_OP = '10000000-0000-4000-8000-000000000001'
export const UNKNOWN_OP = '10000000-0000-4000-8000-000000000002'
export const PENDING_OP = '10000000-0000-4000-8000-000000000003'
export const OMP_OP = '10000000-0000-4000-8000-000000000004'
export const OMP_EVENT = 'omp-retain-123456789012345678901234567890ab'
export const ENV = { MIGRATION_SOURCE_KEY: KEY, MIGRATION_API_KEY: TOKEN }

const ENTRY = fileURLToPath(new URL('../../src/migration/index.ts', import.meta.url))
const SRC = new URL('../../src/', import.meta.url).href
const HOOK = `data:text/javascript,${encodeURIComponent(`
  import { registerHooks } from 'node:module';
  registerHooks({ resolve(specifier, context, next) {
    if (specifier.startsWith('#legendlore/')) {
      return next(new URL(specifier.slice(12) + '.ts', ${JSON.stringify(SRC)}).href, context);
    }
    return next(specifier, context);
  } });
`)}`

export interface CliResult {
  readonly status: number | null
  readonly signal: string | null
  readonly stdout: string
  readonly stderr: string
}

export function cli(config: string, ...args: string[]) {
  const child = spawn(
    process.execPath,
    ['--disable-warning=ExperimentalWarning', '--import', HOOK, ENTRY, '--config', config, ...args],
    {
      env: ENV,
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  )
  let stdout = ''
  let stderr = ''
  child.stdout.setEncoding('utf8').on('data', (value: string) => {
    stdout += value
  })
  child.stderr.setEncoding('utf8').on('data', (value: string) => {
    stderr += value
  })
  const done = Promise.withResolvers<CliResult>()
  child.once('error', done.reject)
  child.once('close', (status, signal) => done.resolve({ status, signal, stdout, stderr }))
  return { child, done: done.promise }
}

export interface Fact {
  id: string
  text: string
  updated_at: string
  metadata: Record<string, unknown>
  tags: string[]
  document_id: string
  fact_type: 'world' | 'experience' | 'observation'
  state: 'valid' | 'invalidated'
}

type Document = {
  bank_id: string
  id: string
  tags: string[]
  updated_at: string
  document_metadata: Record<string, unknown>
  facts: Fact[]
}
type Operation = 'pending' | 'processing' | 'completed' | 'failed' | 'cancelled' | 'not_found'

export async function migrationFixture() {
  const root = mkdtempSync(join(tmpdir(), 'legend-migration-'))
  const documents = new Map<string, Document>()
  const operations = new Map<string, Operation>()
  const controls = {
    version: '1.3.0',
    observations: false,
    failFor: '',
    hangFor: '',
    whenHung: () => {},
    mixFacts: false,
    estimated: false,
  }
  const service = await loopback(
    ({ method, url, authorization, ...body }, response) => {
      if (method !== 'GET' || authorization !== `Bearer ${TOKEN}`)
        return reply(response, { diagnostic: 'synthetic secret' }, 401)
      const path = url.pathname.split('/')
      const bank = path[4]
      const route = path[5]
      if (route === 'operations') {
        const id = path[6]
        if (id === undefined) return reply(response, {}, 404)
        return reply(response, {
          operation_id: id,
          status: operations.get(id) ?? 'not_found',
          operation_type: 'retain',
        })
      }
      const tag = url.searchParams.get('tags')
      // Only ordinary recall in the destination Bank can use shared matching.
      const current =
        bank === TARGET_BANK && route === 'memories' && !url.searchParams.has('document_id')
      if (
        url.searchParams.get('tags_match') !== (current ? 'any_strict' : 'exact') ||
        !tag ||
        url.searchParams.getAll('tags').length !== 1
      )
        return reply(response, { diagnostic: 'unscoped history request' }, 400)
      const request = { method, url, authorization, ...body }
      if (route === 'documents') {
        const q = url.searchParams.get('q')
        if (q !== null && q === controls.hangFor) {
          controls.whenHung()
          return
        }
        if (q !== null && q === controls.failFor)
          return reply(response, { diagnostic: 'synthetic secret' }, 502)
        if (q !== null && controls.estimated)
          return reply(response, {
            items: [],
            total: 1000,
            offset: 0,
            limit: 50,
            total_is_estimate: true,
          })
        return list(
          request,
          response,
          [...documents.values()]
            .filter(
              (d) =>
                d.bank_id === bank &&
                (q === null || d.id === q) &&
                d.tags.length === 1 &&
                d.tags[0] === tag,
            )
            .map(({ facts, bank_id, id, tags, updated_at, document_metadata }) => ({
              bank_id,
              id,
              tags,
              updated_at,
              document_metadata,
              memory_unit_count: facts.filter(({ state }) => state === 'valid').length,
            })),
        )
      }
      if (route === 'memories' && url.searchParams.get('state') === 'valid') {
        const id = url.searchParams.get('document_id')
        const doc = id === null ? undefined : documents.get(`${bank}:${id}`)
        return list(
          request,
          response,
          (doc?.facts ?? [])
            .filter((fact) => fact.state === 'valid')
            .map((fact) =>
              controls.mixFacts ? Object.assign({}, fact, { tags: [OLD_TAG, 'foreign'] }) : fact,
            ),
        )
      }
      return reply(response, {}, 404)
    },
    () => controls.version,
    () => ({ observations: controls.observations }),
  )

  function write(name: string, data: unknown): string {
    const path = join(root, name)
    writeFileSync(path, JSON.stringify(data))
    return path
  }
  function add(
    bank: string,
    id: string,
    tags: string[],
    revision: string | null,
    facts: Array<Pick<Fact, 'id' | 'text'> & Partial<Fact>>,
  ): Document {
    const metadata = revision === null ? {} : { grimoire_legend_revision: revision }
    const row: Document = {
      bank_id: bank,
      id,
      tags,
      updated_at: DATE,
      document_metadata: metadata,
      facts: facts.map((fact) => ({
        updated_at: DATE,
        metadata,
        tags,
        document_id: id,
        fact_type: 'world',
        state: 'valid',
        ...fact,
      })),
    }
    documents.set(`${bank}:${id}`, row)
    return row
  }
  function config(inputs: unknown[], name = 'config.json', target: Record<string, unknown> = {}) {
    return write(name, {
      version: 1,
      defaultOrigin: 'old-origin',
      stateDirectory: 'state',
      target: {
        url: service.url,
        bank: TARGET_BANK,
        namespace: NAMESPACE,
        writer: 'migration-operator',
        sourceKeyEnv: 'MIGRATION_SOURCE_KEY',
        apiKeyEnv: 'MIGRATION_API_KEY',
        ...target,
      },
      inputs,
    })
  }
  return {
    root,
    service,
    write,
    config,
    operations,
    controls,
    remove: (bank: string, id: string) => documents.delete(`${bank}:${id}`),
    add,
    async close() {
      await service.close()
      rmSync(root, { recursive: true, force: true })
    },
  }
}

export function oldLedger(path: string, seed: (db: DatabaseSync) => void) {
  const db = new DatabaseSync(path)
  try {
    db.exec(`PRAGMA journal_mode=WAL;
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE sources (id TEXT PRIMARY KEY, space TEXT NOT NULL, revision TEXT NOT NULL,
        binding TEXT NOT NULL DEFAULT 'old-binding', node_id TEXT, status TEXT NOT NULL,
        operation_id TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
        next_ms INTEGER NOT NULL DEFAULT 0, verify_attempts INTEGER NOT NULL DEFAULT 0,
        time TEXT NOT NULL DEFAULT '${DATE}', time_ms INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE records (id TEXT PRIMARY KEY, space TEXT NOT NULL, binding TEXT NOT NULL DEFAULT 'old-binding',
        revision TEXT NOT NULL DEFAULT 'local-revision', text TEXT NOT NULL, time TEXT NOT NULL DEFAULT '${DATE}',
        time_ms INTEGER NOT NULL DEFAULT 0, seq INTEGER NOT NULL DEFAULT 0, node_id TEXT, state TEXT NOT NULL DEFAULT 'active',
        fallback INTEGER NOT NULL DEFAULT 1, remote_doc_id TEXT, remote_revision TEXT, remote_status TEXT NOT NULL,
        remote_operation_id TEXT, remote_attempts INTEGER NOT NULL DEFAULT 0, remote_next_ms INTEGER NOT NULL DEFAULT 0,
        verify_attempts INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE invalid_sources (space TEXT, source_id TEXT, source_revision TEXT, PRIMARY KEY (space, source_id));
      CREATE TABLE invalid_items (space TEXT, item_id TEXT, PRIMARY KEY (space, item_id));
      CREATE TABLE invalid_versions (space TEXT, item_id TEXT, revision TEXT, PRIMARY KEY (space, item_id, revision));
      CREATE TABLE remote_items (space TEXT, id TEXT, revision TEXT, kind TEXT, time TEXT, sources TEXT, PRIMARY KEY (space, id));
      CREATE TABLE remote_ops (space TEXT, kind TEXT, target_id TEXT, target_revision TEXT DEFAULT 'old',
        metadata TEXT NOT NULL DEFAULT '{}', state TEXT, attempts INTEGER DEFAULT 0, next_ms INTEGER DEFAULT 0,
        binding TEXT DEFAULT 'old', created_ms INTEGER DEFAULT 0, claim_token TEXT, claim_until_ms INTEGER DEFAULT 0,
        PRIMARY KEY (space, kind, target_id));
      CREATE TABLE fact_receipts (space TEXT, item_id TEXT, revision TEXT, status TEXT, PRIMARY KEY(space, item_id));
      CREATE TABLE fact_edit_dispatches (space TEXT, item_id TEXT, revision TEXT, source_id TEXT, source_revision TEXT,
        PRIMARY KEY (space, item_id, revision));`)
    db.prepare("INSERT INTO meta VALUES ('schema_version', '1'), ('store_salt', ?)").run(SALT)
    seed(db)
  } finally {
    db.close()
  }
  return path
}

export function seedSource(
  db: DatabaseSync,
  id: string,
  revision: string,
  status: string,
  operation = RETAIN_OP,
) {
  db.prepare(
    'INSERT INTO sources(id, space, revision, status, operation_id) VALUES (?, ?, ?, ?, ?)',
  ).run(id, OLD_SPACE, revision, status, operation)
}

export function ledgerInput(ledger: string, to = SPACE) {
  return { kind: 'grimoire', bank: OLD_BANK, ledger, rules: [{ from: OLD_SPACE, to }] }
}
