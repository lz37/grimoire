import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'

import { postgresEnvironment } from './options.ts'

const schema = 'dsh_scribe'
const deploymentFilter = "deployment = :'deployment'"
const releaseFilter = `${deploymentFilter} AND domain = 'grimoire_releases'`

const tables = [
  ['kv_units', 'domain'],
  ['kv_records', 'domain, table_name, record_key'],
  ['sessions', 'session_id'],
  ['session_chunks', 'session_id, first_seq'],
] as const

function literal(text: string): string {
  // psql reads the SQL from stdin. Do not expose even the synthetic data in argv.
  return `'${text.replaceAll("'", "''")}'`
}

export class PostgresRecovery {
  readonly #deployment: string
  readonly #env: NodeJS.ProcessEnv
  readonly #cache: URL | undefined

  constructor(deployment: string, env: NodeJS.ProcessEnv, home: string) {
    this.#deployment = deployment
    this.#env = postgresEnvironment(env, home)
    if (env.SCRIBE_REDIS_URL) {
      const cache = URL.parse(env.SCRIBE_REDIS_URL)
      if (
        cache === null ||
        cache.protocol !== 'redis:' ||
        cache.hostname !== '127.0.0.1' ||
        !cache.port ||
        !/^\/(?:0|[1-9][0-9]*)?$/u.test(cache.pathname || '/') ||
        cache.search ||
        cache.hash
      ) {
        throw new Error(
          'Scribe recovery requires a disposable loopback SCRIBE_REDIS_URL with an explicit port',
        )
      }
      this.#cache = cache
    }
  }

  #sql(label: string, sql: string): string {
    const result = spawnSync(
      'psql',
      ['-XqwAt', '-v', 'ON_ERROR_STOP=1', '-v', `deployment=${this.#deployment}`, '-f', '-'],
      { env: this.#env, input: sql, encoding: 'utf8', timeout: 8000 },
    )
    if (result.error || result.status !== 0) {
      // Child diagnostics may include connection parameters. Report only the operation.
      throw new Error(`psql ${label} failed; check psql, disposable PG connection and schema`)
    }
    return result.stdout.trim()
  }

  schemaPresent(): boolean {
    return this.#sql('schema probe', "SELECT to_regnamespace('dsh_scribe') IS NOT NULL;") === 't'
  }

  writerActive(): boolean {
    return (
      this.#sql(
        'writer probe',
        "SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND application_name = 'dsh-scribe:' || :'deployment');",
      ) === 't'
    )
  }

  disconnectWriter(): void {
    const terminated = this.#sql(
      'disconnect synthetic writer',
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
       WHERE datname = current_database() AND usename = current_user
         AND application_name = 'dsh-scribe:' || :'deployment';`,
    )
    assert.equal(terminated, 't', 'expected exactly one isolated writer to disconnect')
  }

  globalFiles(): string {
    return this.#sql(
      'read global files',
      `SELECT COALESCE(json_agg(json_build_array(record_key, value) ORDER BY record_key), '[]')
       FROM ${schema}.kv_records WHERE ${deploymentFilter} AND domain = 'grimoire_files';`,
    )
  }

  releases(): unknown {
    return JSON.parse(
      this.#sql(
        'read releases',
        `SELECT COALESCE(json_agg(json_build_array(record_key::json, value) ORDER BY record_key), '[]')
       FROM ${schema}.kv_records WHERE ${releaseFilter} AND table_name = 'releases';`,
      ),
    ) as unknown
  }

  snapshot(): string {
    const members = tables.map(
      ([table, order]) =>
        `'${table}', (SELECT COALESCE(json_agg(t ORDER BY ${order}), '[]') FROM ${schema}.${table} t WHERE ${deploymentFilter})`,
    )
    return this.#sql('snapshot', `SELECT json_build_object(${members.join(', ')});`)
  }

  restore(snapshot: string): void {
    const restoreRows = tables.map(
      ([table]) => `
      INSERT INTO ${schema}.${table}
      SELECT * FROM json_populate_recordset(NULL::${schema}.${table},
        (SELECT document -> '${table}' FROM recovery_snapshot))
      WHERE ${deploymentFilter};`,
    )
    this.#sql(
      'restore',
      `
      BEGIN;
      SET LOCAL standard_conforming_strings = on;
      CREATE TEMP TABLE recovery_snapshot (document json) ON COMMIT DROP;
      INSERT INTO recovery_snapshot VALUES (${literal(snapshot)}::json);
      DELETE FROM ${schema}.kv_units WHERE ${deploymentFilter};
      DELETE FROM ${schema}.sessions WHERE ${deploymentFilter};
      ${restoreRows.join('\n')}
      COMMIT;`,
    )
    assert.deepEqual(
      JSON.parse(this.snapshot()),
      JSON.parse(snapshot),
      'PG restore changed the snapshot',
    )
  }

  breakJournal(): void {
    const version = this.#sql(
      'set unsupported journal version',
      `UPDATE ${schema}.kv_units SET version = 0 WHERE ${releaseFilter} AND version = 1 RETURNING version;`,
    )
    assert.equal(version, '0', 'expected one v1 release unit')
  }

  removeAccess(id: string): void {
    const removed = this.#sql(
      'remove synthetic grant',
      `
      SET standard_conforming_strings = on;
      DELETE FROM ${schema}.kv_records
      WHERE ${deploymentFilter} AND domain = 'grimoire_agents' AND table_name = 'agents'
        AND record_key = ${literal(JSON.stringify(id))}
      RETURNING record_key;`,
    )
    assert.equal(removed, JSON.stringify(id), 'expected exactly one managed grant')
  }

  clearCache(): number | undefined {
    const cache = this.#cache
    if (cache === undefined) return undefined
    const raw = this.#sql(
      'list synthetic history chunks',
      `
      SELECT json_build_array(v.store_id, c.deployment, c.session_id::json,
                              s.generation, c.first_seq, c.digest)
      FROM ${schema}.session_chunks c
      JOIN ${schema}.sessions s USING (deployment, session_id)
      CROSS JOIN ${schema}.schema_version v
      WHERE c.${deploymentFilter};`,
    )
    assert(raw, 'expected synthetic history chunks')
    const keys = raw
      .split('\n')
      .map((row) => `dsh-scribe:history:1:${JSON.stringify(JSON.parse(row))}`)
    const result = spawnSync(
      'valkey-cli',
      [
        '--raw',
        '-h',
        cache.hostname,
        '-p',
        cache.port,
        '-n',
        cache.pathname.slice(1) || '0',
        ...(cache.username ? ['--user', decodeURIComponent(cache.username)] : []),
        'DEL',
        ...keys,
      ],
      {
        env: {
          PATH: this.#env.PATH,
          HOME: this.#env.HOME,
          VALKEYCLI_AUTH: decodeURIComponent(cache.password) || undefined,
        },
        encoding: 'utf8',
        timeout: 8000,
      },
    )
    if (result.error || result.status !== 0 || !/^\d+\s*$/u.test(result.stdout)) {
      throw new Error(
        'Could not evict the synthetic history chunks; check valkey-cli and the lab cache',
      )
    }
    const count = Number(result.stdout)
    assert(count > 0, 'expected the PG-only boot to populate at least one of these cache keys')
    return count
  }
}
