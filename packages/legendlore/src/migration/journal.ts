import { createHmac, timingSafeEqual } from 'node:crypto'
import {
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import { parseCatalogEntry, serializeMigrationCatalog } from '#legendlore/migration/catalog'
import {
  hexDigest,
  MAX_DOCUMENTS,
  MAX_FACTS_PER_DOCUMENT,
  MigrationError,
  object,
  readBounded,
} from '#legendlore/migration/files'
import { outcomeKind } from '#legendlore/migration/plan'

import type { MigrationCatalogEntry } from '#legendlore/migration/catalog'
import type { MigrationConfig } from '#legendlore/migration/config'
import type { Outcome } from '#legendlore/migration/plan'

const APPLICATION_ID = 0x4c4d4931
const JOURNAL = 'journal.sqlite'
export const CATALOG_NAME = 'catalog.json'

type Phase = 'applying' | 'published' | 'rolledBack'

function notFound(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT'
}

function present(path: string): boolean {
  try {
    const info = lstatSync(path)
    if (!info.isFile()) throw new MigrationError('Migration output is not an ordinary file')
    return true
  } catch (error) {
    if (notFound(error)) return false
    throw error
  }
}

export function existingBytes(path: string): Buffer | undefined {
  return present(path) ? readBounded(path) : undefined
}

function stageFile(directory: string, destination: string, make: (path: string) => void): void {
  const staging = mkdtempSync(join(directory, '.migration-'))
  try {
    const path = join(staging, 'staged')
    make(path)
    linkSync(path, destination)
  } finally {
    rmSync(staging, { recursive: true, force: true })
  }
}

export function publishPrivate(directory: string, destination: string, bytes: string): void {
  stageFile(directory, destination, (path) =>
    writeFileSync(path, bytes, { flag: 'wx', mode: 0o600, flush: true }),
  )
}

export function openJournal(config: MigrationConfig, create: boolean): MigrationJournal {
  const directory = config.stateDirectory
  const path = join(directory, JOURNAL)
  if (!present(path)) {
    if (!create) throw new MigrationError('No migration journal to resume or roll back')
    mkdirSync(directory, { mode: 0o700, recursive: true })
    if (present(join(directory, CATALOG_NAME)))
      throw new MigrationError('Refusing to replace an unowned catalog')
    stageFile(directory, path, (temporary) => {
      writeFileSync(temporary, '', { flag: 'wx', mode: 0o600 })
      const db = new DatabaseSync(temporary)
      try {
        db.exec(`PRAGMA application_id = ${APPLICATION_ID};
          CREATE TABLE run (id INTEGER PRIMARY KEY CHECK(id = 1), fingerprint TEXT NOT NULL, phase TEXT NOT NULL);
          CREATE TABLE outcomes (ordinal INTEGER PRIMARY KEY, value TEXT NOT NULL, stamp TEXT NOT NULL);
          CREATE TABLE handoffs (id TEXT PRIMARY KEY);`)
      } finally {
        db.close()
      }
    })
  }
  const db = new DatabaseSync(path, { timeout: 80 })
  try {
    if (db.prepare('PRAGMA application_id').get()?.application_id !== APPLICATION_ID)
      throw new MigrationError('Invalid migration journal')
    db.exec('PRAGMA trusted_schema = OFF; PRAGMA synchronous = FULL')
    return new MigrationJournal(db, config)
  } catch (error) {
    db.close()
    throw error
  }
}

function sealedOutcome(
  config: MigrationConfig,
  fingerprint: string,
  index: number,
  value: string,
): string {
  return createHmac('sha256', config.domain.sourceKey)
    .update(JSON.stringify(['legendlore-migration-checkpoint-v1', fingerprint, index, value]))
    .digest('hex')
}

export class MigrationJournal {
  readonly #db: DatabaseSync
  readonly #config: MigrationConfig
  readonly #catalogPath: string

  constructor(db: DatabaseSync, config: MigrationConfig) {
    this.#db = db
    this.#config = config
    this.#catalogPath = join(config.stateDirectory, CATALOG_NAME)
  }

  close(): void {
    this.#db.close()
  }

  async transaction<T>(work: () => T | Promise<T>): Promise<T> {
    this.#db.exec('BEGIN IMMEDIATE')
    try {
      const result = await work()
      this.#db.exec('COMMIT')
      return result
    } catch (error) {
      this.#db.exec('ROLLBACK')
      throw error
    }
  }

  run(expected?: string, start = false): { fingerprint: string; phase: Phase } {
    const row = this.#db.prepare('SELECT fingerprint, phase FROM run WHERE id = 1').get()
    if (row === undefined) {
      if (!start || expected === undefined) throw new MigrationError('No migration run to resume')
      this.#db.prepare("INSERT INTO run VALUES (1, ?, 'applying')").run(expected)
      return { fingerprint: expected, phase: 'applying' }
    }
    const { fingerprint, phase } = row
    if (
      !hexDigest(fingerprint) ||
      (phase !== 'applying' && phase !== 'published' && phase !== 'rolledBack')
    )
      throw new MigrationError('Invalid migration checkpoint')
    if (expected !== undefined && expected !== fingerprint)
      throw new MigrationError(
        'Migration inputs or mapping changed; restore the frozen copy or start a new run',
      )
    return { fingerprint, phase }
  }

  outcomes(fingerprint: string): Outcome[] {
    const outcomes: Outcome[] = []
    for (const row of this.#db
      .prepare('SELECT ordinal, value, stamp FROM outcomes ORDER BY ordinal')
      .iterate()) {
      const { ordinal, value, stamp } = row
      if (
        ordinal !== outcomes.length ||
        ordinal >= MAX_DOCUMENTS ||
        typeof value !== 'string' ||
        !hexDigest(stamp) ||
        !timingSafeEqual(
          Buffer.from(stamp, 'hex'),
          Buffer.from(sealedOutcome(this.#config, fingerprint, ordinal, value), 'hex'),
        )
      )
        throw new MigrationError('Invalid migration checkpoint proof')
      const outcome: unknown = JSON.parse(value)
      if (!object(outcome)) throw new MigrationError('Invalid migration checkpoint outcome')
      const kind = outcomeKind(outcome.kind)
      const suppressedFacts = outcome.suppressedFacts ?? 0
      if (
        kind === undefined ||
        typeof suppressedFacts !== 'number' ||
        !Number.isSafeInteger(suppressedFacts) ||
        suppressedFacts < 0 ||
        suppressedFacts > MAX_FACTS_PER_DOCUMENT
      )
        throw new MigrationError('Invalid migration checkpoint outcome')
      const entry = kind === 'adopted' ? parseCatalogEntry(outcome.entry) : undefined
      outcomes.push({ kind, suppressedFacts, entry })
    }
    return outcomes
  }

  record(fingerprint: string, ordinal: number, result: Outcome): void {
    const value = JSON.stringify(result)
    this.#db
      .prepare('INSERT INTO outcomes VALUES (?, ?, ?)')
      .run(ordinal, value, sealedOutcome(this.#config, fingerprint, ordinal, value))
  }

  handedOff(id: string): boolean {
    return this.#db.prepare('SELECT 1 FROM handoffs WHERE id = ?').get(id) !== undefined
  }

  recordHandoff(id: string): void {
    this.#db.prepare('INSERT INTO handoffs VALUES (?)').run(id)
  }

  catalog(outcomes: readonly Outcome[]): { bytes: string; adopted: number; conflicting: number } {
    const entries: MigrationCatalogEntry[] = []
    const owners = new Map<string, MigrationCatalogEntry>()
    const conflicting = new Set<MigrationCatalogEntry>()
    for (const { entry } of outcomes) {
      if (entry === undefined) continue
      entries.push(entry)
      for (const id of entry.factIds) {
        const key = `${entry.space}\0${id}`
        const previous = owners.get(key)
        if (previous === undefined) owners.set(key, entry)
        else {
          conflicting.add(previous)
          conflicting.add(entry)
        }
      }
    }
    const eligible = entries.filter((entry) => !conflicting.has(entry))
    return {
      bytes: serializeMigrationCatalog(this.#config.domain, this.#config.target, eligible),
      adopted: eligible.length,
      conflicting: conflicting.size,
    }
  }

  publish(bytes: string): void {
    if (!this.#matches(bytes)) publishPrivate(this.#config.stateDirectory, this.#catalogPath, bytes)
    this.#db.prepare("UPDATE run SET phase = 'published' WHERE id = 1").run()
  }

  rollback(bytes: string): boolean {
    const found = this.#matches(bytes)
    if (found) unlinkSync(this.#catalogPath)
    this.#db.prepare("UPDATE run SET phase = 'rolledBack' WHERE id = 1").run()
    return found
  }

  #matches(expected: string): boolean {
    const actual = existingBytes(this.#catalogPath)
    if (actual === undefined) return false
    if (actual.toString('utf8') !== expected)
      throw new MigrationError('Refusing to change a catalog not owned by this run')
    return true
  }
}
